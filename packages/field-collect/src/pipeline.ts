/**
 * 采集编排 — 串起整条链路的确定性骨架：
 *
 *   语音字节
 *     -> VoiceIntake      存档 + 转写（铁律 11）
 *     -> ReportedDowngrader 依据转写文本定 provenance 上限（铁律 2）
 *     -> CardProposer     LLM 抽候选卡（Propose 层，铁律 1）
 *     -> 逐张卡片：SubjectResolver 归位（铁律 10）
 *                  RangeGuard      价格离群（人工确认闸门）
 *                  Store.putCard   入库（core 强制的全部不变量）
 *
 * 本层只做编排与调用顺序，不实现任何判定逻辑本身。
 * 判定全部在 core 或各 Guard 中，本层没有第二个「过期判定」式的变体。
 */

import type {
  FactCard,
  FactCardDraft,
  PricePayload,
  SnapshotId,
  Store,
  Subject,
  SubjectDraft,
  SubjectId,
  ProductAnalytics,
} from '@xcrossify/core';
import { NullProductAnalytics } from '@xcrossify/core';
import type { CardProposer } from './proposer.js';
import { RangeGuard, type RangeGuardVerdict } from './range-guard.js';
import { ReportedDowngrader, type DowngradeResult } from './reported-downgrader.js';
import { SubjectResolver } from './subject-resolver.js';
import { VoiceIntake, type IntakeResult } from './voice-intake.js';

// ---------------------------------------------------------------------------
// 结果类型
// ---------------------------------------------------------------------------

/** 候选卡经全链校验后的处置。 */
export type CardOutcome =
  | {
      readonly status: 'STORED';
      readonly card: FactCard;
      readonly subjectIsNew: boolean;
      readonly range: RangeGuardVerdict | null;
    }
  | {
      /**
       * 挂起：价格超出历史带宽。卡片已入库（带原 provenance），
       * 但必须经人工确认后才允许进入对外发布链路 —— 是否发布是
       * publish 模块的事，本模块只保证「超带」这个事实不丢。
       */
      readonly status: 'PENDING_HUMAN_CONFIRM';
      readonly card: FactCard;
      readonly subjectIsNew: boolean;
      readonly range: RangeGuardVerdict;
    };

export interface CollectReport {
  readonly intake: IntakeResult;
  readonly provenanceGate: DowngradeResult;
  readonly outcomes: readonly CardOutcome[];
  /** 新建的未核验 Subject（isNew=true 的那些），供人工归并队列消费。 */
  readonly newSubjects: readonly Subject[];
}

export interface CollectInput {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  /** 采集端标识（设备 / 员工工号）。 */
  readonly origin: string;
  readonly capturedAt?: Date;
  readonly meta?: Record<string, string>;
}

/**
 * Proposer 草稿里可能引用尚不存在的 Subject（LLM 只认识名字）。
 * 调用方负责把每张草稿映射到一个 SubjectDraft 供解析；
 * 已经在草稿里带 subjectId 的卡片会先查库确认存在（铁律 10
 * 在 store 层还有一道强校验，这里是给归并队列提供更早的信号）。
 */
export interface SubjectHintProvider {
  /** 为一张候选草稿给出 Subject 解析依据。 */
  subjectDraftFor(draft: FactCardDraft): SubjectDraft;
}

// ---------------------------------------------------------------------------
// 编排器
// ---------------------------------------------------------------------------

export class FieldCollectPipeline {
  private readonly intake: VoiceIntake;
  private readonly resolver: SubjectResolver;
  private readonly downgrader: ReportedDowngrader;
  private readonly rangeGuard: RangeGuard;

  constructor(
    private readonly deps: {
      readonly store: Store;
      readonly archive: ConstructorParameters<typeof VoiceIntake>[0];
      readonly transcriber: ConstructorParameters<typeof VoiceIntake>[1];
      readonly proposer: CardProposer;
      readonly subjectHints: SubjectHintProvider;
      readonly analytics?: ProductAnalytics;
      readonly bandRatio?: number;
    },
  ) {
    this.intake = new VoiceIntake(deps.archive, deps.transcriber);
    this.resolver = new SubjectResolver(deps.store);
    this.downgrader = new ReportedDowngrader();
    this.rangeGuard = new RangeGuard(deps.bandRatio);
  }

  private get analytics(): ProductAnalytics {
    return this.deps.analytics ?? new NullProductAnalytics();
  }

  async run(input: CollectInput): Promise<CollectReport> {
    // 1. 存档 + 转写（原始语音永存，铁律 11）
    const intake = await this.intake.ingest({
      bytes: input.bytes,
      contentType: input.contentType,
      origin: input.origin,
      ...(input.capturedAt !== undefined ? { capturedAt: input.capturedAt } : {}),
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
    });

    // 2. provenance 上限判定（确定性，先于 LLM 结果生效）
    const gate = this.downgrader.assess(intake.transcriptZh);

    // 3. Propose 层：LLM 抽候选卡
    const drafts = await this.deps.proposer.propose({
      transcriptZh: intake.transcriptZh,
      audioSnapshotId: intake.snapshotId,
    });

    // 4. 逐张校验入库
    const outcomes: CardOutcome[] = [];
    const newSubjects: Subject[] = [];

    for (const draft of drafts) {
      // 草稿 provenance 不得超过转写文本允许的上限（铁律 2）：
      // 转述文本里的「亲眼所见」用词不算数，判定只看确定性词表。
      const provenance = gate.provenance;

      // Subject 归位：草稿引用的名字 -> 既有 Subject 或新建未核验
      const hint = this.deps.subjectHints.subjectDraftFor(draft);
      const resolution = await this.resolver.resolve(hint);
      if (resolution.isNew) newSubjects.push(resolution.subject);

      // 证据：语音存档 ID 强制挂到每张卡上（PRICE/SUPPLIER 必须带
      // evidence 是 store 层强校验，这里保证链路天然满足）。
      const withEvidence: FactCardDraft = {
        ...draft,
        subjectId: resolution.subject.id,
        provenance,
        evidence: ensureAudioEvidence(draft, intake.snapshotId),
      };

      // 价格离群：PRICE 卡走 RangeGuard，历史来自同 Subject 序列
      let range: RangeGuardVerdict | null = null;
      if (withEvidence.payload.type === 'PRICE') {
        const history = await priceHistory(this.deps.store, resolution.subject.id);
        range = this.rangeGuard.check(
          (withEvidence.payload.data as PricePayload).amount,
          history,
        );
      }

      const card = await this.deps.store.putCard(withEvidence);

      if (range && range.needsHumanConfirm) {
        outcomes.push({
          status: 'PENDING_HUMAN_CONFIRM',
          card,
          subjectIsNew: resolution.isNew,
          range,
        });
      } else {
        outcomes.push({
          status: 'STORED',
          card,
          subjectIsNew: resolution.isNew,
          range,
        });
      }
    }

    // 埋点：零产出也是信号 —— 员工录了音但没抽出任何卡，
    // 说明转写或抽取链路有洞，这个事件过了就没了。
    if (drafts.length === 0) {
      // P0-07：转写原文不进分析事件 —— 原始语音/转写永存于 Archive（铁律 11），
      // 分析通道只记编码化信号。
      this.analytics.record({
        kind: 'NO_RECORD',
        subjectId: null,
        reason: 'FIELD_COLLECT_NO_CARDS_PROPOSED',
        followUp: null,
      });
    }

    return { intake, provenanceGate: gate, outcomes, newSubjects };
  }
}

/** 确保草稿 evidence 含语音存档引用；已有则不重复追加。 */
function ensureAudioEvidence(
  draft: FactCardDraft,
  snapshotId: SnapshotId,
): FactCardDraft['evidence'] {
  const existing = draft.evidence ?? [];
  const hasAudio = existing.some((e) => e.kind === 'AUDIO' && e.snapshotId === snapshotId);
  if (hasAudio) return existing;
  return [...existing, { kind: 'AUDIO', snapshotId, caption: '口述录音原文' }];
}

/** 同 Subject 的 PRICE 历史数值序列（含被取代卡 —— 离群带要全量历史）。 */
async function priceHistory(store: Store, subjectId: SubjectId): Promise<readonly number[]> {
  const cards = await store.series({ subjectId, includeSuperseded: true });
  return cards
    .filter((c) => c.payload.type === 'PRICE')
    .map((c) => (c.payload.data as PricePayload).amount);
}
