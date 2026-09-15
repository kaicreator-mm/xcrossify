/**
 * 各 HTTP 边界的运行时 schema（L3 v0.2.0 Pattern A / P0-05）。
 *
 * schema 是唯一事实来源：路由处理器里的数据一律经 `ctx.req.valid(...)`
 * 取得，其类型由 Infer 从 schema 推导，不再维护平行的 interface，
 * 也不再出现 `ctx.req.json<T>()` 断言式"校验"。
 */

import type { AnalyticsEvent, CardId, PublishDraft, SubjectId } from '@xcrossify/core';
import {
  CORRECTION_STATUS_SCHEMA,
  HELP_REQUEST_STATUS_SCHEMA,
  REMINDER_STATUS_SCHEMA,
  USER_ID_SCHEMA,
} from '@xcrossify/life-task';
import {
  sArray,
  sBranded,
  sEnum,
  sIsoDate,
  sObject,
  sOptional,
  sRaw,
  sString,
  type Infer,
} from './http-schema.js';

// ---------------------------------------------------------------------------
// 基础词表
// ---------------------------------------------------------------------------

export const SubjectIdSchema = sBranded<SubjectId>(sString({ minLength: 1 }));
export const CardIdSchema = sBranded<CardId>(sString({ minLength: 1 }));

/** 翻译语言枚举。 */
export const LangSchema = sEnum(['zh', 'my', 'en'] as const);
export type Lang = Infer<typeof LangSchema>;

/** 埋点类型枚举 —— 与 AnalyticsEvent['kind'] 对齐。 */
export const TelemetryKindSchema = sEnum<AnalyticsEvent['kind']>([
  'QUERY',
  'TRANSLATION',
  'NO_RECORD',
  'CONTENT_VIEW',
]);
export type TelemetryKind = Infer<typeof TelemetryKindSchema>;

/** 发布渠道枚举 —— 与 PublishDraft['channel'] 对齐。 */
export const PublishChannelSchema = sEnum<PublishDraft['channel']>(['WECHAT_MP', 'WEB']);

// ---------------------------------------------------------------------------
// GET /api/subjects/:id/current
// ---------------------------------------------------------------------------

export const SubjectParamSchema = sObject({ id: SubjectIdSchema });
export type SubjectParam = Infer<typeof SubjectParamSchema>;

// ---------------------------------------------------------------------------
// GET /api/subjects/:id/series
// ---------------------------------------------------------------------------

export const SeriesQuerySchema = sObject({
  from: sOptional(sIsoDate()),
  to: sOptional(sIsoDate()),
});
export type SeriesQuery = Infer<typeof SeriesQuerySchema>;

// ---------------------------------------------------------------------------
// POST /api/translate（字段集与 TranslateRequest 对齐）
// ---------------------------------------------------------------------------

export const TranslateBodySchema = sObject({
  text: sString({ minLength: 1 }),
  sceneId: sString({ minLength: 1 }),
  sourceLang: LangSchema,
  targetLang: LangSchema,
  clientRef: sString({ minLength: 1 }),
});
export type TranslateBody = Infer<typeof TranslateBodySchema>;

// ---------------------------------------------------------------------------
// POST /api/publish/gate（结构与 PublishDraft 对齐）
// ---------------------------------------------------------------------------

export const NumericSlotSchema = sObject({
  key: sString({ minLength: 1 }),
  rendered: sString({ minLength: 1 }),
  cardId: CardIdSchema,
  fieldPath: sString({ minLength: 1 }),
});

export const PublishDraftSchema = sObject({
  channel: PublishChannelSchema,
  title: sString({ minLength: 0 }),
  body: sString({ minLength: 0 }),
  slots: sArray(NumericSlotSchema),
  citedCards: sArray(CardIdSchema),
});
export type PublishDraftInput = Infer<typeof PublishDraftSchema>;

// ---------------------------------------------------------------------------
// GET /api/telemetry/:kind
// ---------------------------------------------------------------------------

export const TelemetryKindParamSchema = sObject({ kind: TelemetryKindSchema });
export type TelemetryKindParam = Infer<typeof TelemetryKindParamSchema>;

// ---------------------------------------------------------------------------
// 任务域（P4-01）—— 键与过滤枚举直接复用 @xcrossify/life-task 冻结的 schema
// （唯一事实来源，不在这里出第二份词表）；存储性内容一律 sRaw 原样透传给
// 仓储入口校验（隐私红线 → 形状 → 不变量，见 port.ts —— HTTP 边界不提前
// 剥除未声明字段，否则 password/otp 会被静默吞掉，上游以为存下了）。
// ---------------------------------------------------------------------------

/** 用户标识 —— 与仓储 USER_ID_SCHEMA 同一契约：不含空白与自由文本的稳定键。 */
export const TaskUserIdSchema = USER_ID_SCHEMA;
export type TaskUserId = Infer<typeof TaskUserIdSchema>;

/** 包 / 步骤 / 记录 ID（路径参数与 envelope 键）。 */
export const TaskRecordIdSchema = sString({ minLength: 1, maxLength: 128 });
export type TaskRecordId = Infer<typeof TaskRecordIdSchema>;

// GET / PUT /api/task/context?userId=

export const TaskContextQuerySchema = sObject({ userId: TaskUserIdSchema });
export type TaskContextQuery = Infer<typeof TaskContextQuerySchema>;

// POST /api/task/packs —— body：{ userId, context: UserContextDto（sRaw 原样） }

export const TaskPackCreateSchema = sObject({
  userId: TaskUserIdSchema,
  context: sRaw(),
});
export type TaskPackCreate = Infer<typeof TaskPackCreateSchema>;

// GET /api/task/packs/:userId

export const TaskUserParamSchema = sObject({ userId: TaskUserIdSchema });
export type TaskUserParam = Infer<typeof TaskUserParamSchema>;

// POST /api/task/packs/:userId/steps/:stepId/transition
// state / blockedReason 原样透传：转移拒绝码（UNKNOWN_STATE 等）由 task/state
// 转移表判定（P1-03 冻结词汇），边界不预校验枚举（否则 UNKNOWN_STATE 不可达）。

export const TaskStepParamSchema = sObject({ userId: TaskUserIdSchema, stepId: TaskRecordIdSchema });
export type TaskStepParam = Infer<typeof TaskStepParamSchema>;

export const TaskStepTransitionBodySchema = sObject({
  packId: TaskRecordIdSchema,
  state: sRaw(),
  blockedReason: sOptional(sRaw()),
});
export type TaskStepTransitionBody = Infer<typeof TaskStepTransitionBodySchema>;

// PUT/GET /api/task/packs/:userId/steps/:stepId/evidence —— body：{ packId, evidence: 引用组（sRaw） }

export const TaskEvidenceBodySchema = sObject({
  packId: TaskRecordIdSchema,
  evidence: sRaw(),
});
export type TaskEvidenceBody = Infer<typeof TaskEvidenceBodySchema>;

export const TaskEvidenceQuerySchema = sObject({ packId: TaskRecordIdSchema });
export type TaskEvidenceQuery = Infer<typeof TaskEvidenceQuerySchema>;

// POST /api/task/packs/:userId/steps/:stepId/assemble（P4-02）
// body：{ packId, destinationQuery?, communicate? } —— 只收任务级参数：
//   - destinationQuery 是用户的目的地检索词（GET_TO_DESTINATION 步骤必填，
//     组装层确定性校验；provider 专有参数不出现在端点契约里）；
//   - communicate 是话术意图体（scenario/phrase/counterpartLanguage/protectedValues…，
//     sRaw 原样透传给 P3-05 输入边界 —— 场景键等 provider 侧主数据由组装层经
//     能力发现只读取得，不从 Web 接收）。

export const TaskStepAssembleBodySchema = sObject({
  packId: TaskRecordIdSchema,
  destinationQuery: sOptional(sString({ minLength: 1, maxLength: 512 })),
  communicate: sOptional(sRaw()),
});
export type TaskStepAssembleBody = Infer<typeof TaskStepAssembleBodySchema>;

// POST/GET /api/task/packs/:userId/corrections + POST .../corrections/:correctionId/resolve

export const TaskCorrectionListQuerySchema = sObject({ status: sOptional(CORRECTION_STATUS_SCHEMA) });
export type TaskCorrectionListQuery = Infer<typeof TaskCorrectionListQuerySchema>;

export const TaskCorrectionParamSchema = sObject({
  userId: TaskUserIdSchema,
  correctionId: TaskRecordIdSchema,
});
export type TaskCorrectionParam = Infer<typeof TaskCorrectionParamSchema>;

export const TaskCorrectionResolveBodySchema = sObject({
  resolution: sEnum(['CONFIRMED', 'DISMISSED'] as const),
});
export type TaskCorrectionResolveBody = Infer<typeof TaskCorrectionResolveBodySchema>;

// POST/GET /api/task/help-requests —— 创建 body：{ userId, ...HelpRequestInput（sRaw 透传） }

export const TaskHelpRequestCreateSchema = sObject({
  userId: TaskUserIdSchema,
  id: sOptional(sRaw()),
  packId: sOptional(sRaw()),
  stepId: sOptional(sRaw()),
  summary: sRaw(),
  location: sOptional(sRaw()),
  preferredLanguage: sOptional(sRaw()),
});
export type TaskHelpRequestCreate = Infer<typeof TaskHelpRequestCreateSchema>;

export const TaskHelpRequestListQuerySchema = sObject({ status: sOptional(HELP_REQUEST_STATUS_SCHEMA) });
export type TaskHelpRequestListQuery = Infer<typeof TaskHelpRequestListQuerySchema>;

// 保存地点 / 联系人 / 提醒 —— 记录输入体整体 sRaw（校验权威在 records.ts 的 parse*Input）

export const TaskRecordParamSchema = sObject({ userId: TaskUserIdSchema, recordId: TaskRecordIdSchema });
export type TaskRecordParam = Infer<typeof TaskRecordParamSchema>;

export const TaskReminderListQuerySchema = sObject({
  status: sOptional(REMINDER_STATUS_SCHEMA),
  dueBefore: sOptional(sIsoDate()),
});
export type TaskReminderListQuery = Infer<typeof TaskReminderListQuerySchema>;
