/**
 * P1-04 Action Card — 穷举动作原语、非法载荷、证据/新鲜度/警告元数据与序列化往返。
 * 时间由常量 NOW 控制，不依赖真实时钟（L3 P1-08 Failure handling）。
 */

import { describe, expect, it } from 'vitest';

import {
  ACTION_KINDS,
  ACTION_WARNING_MESSAGE_KEYS,
  ACTION_WARNING_SEVERITIES,
  actionCardKind,
  assessActionCardFreshness,
  createActionCard,
  isActionCardUsableAsCurrent,
  parseActionCardDraft,
  parseActionPayload,
  requiresExternalExecution,
  type ActionCard,
  type ActionPayload,
  type EvidenceRef,
} from '../src/index.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysFromNow: number): Date {
  return new Date(NOW.getTime() + daysFromNow * DAY_MS);
}

function evidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-1',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.com/places/1',
    observedAt: at(-1),
    expiresAt: null,
    ...overrides,
  };
}

function cardInput(action: ActionPayload, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'card-1',
    taskPackId: 'first-72-hours',
    stepId: 'GET_TO_DESTINATION',
    labelKey: 'action.open_map.destination',
    action,
    evidence: [],
    requiresEvidence: false,
    createdAt: '2026-09-12T00:00:00.000Z',
    ...overrides,
  };
}

/** 每个原语一个合法样例 —— 穷举覆盖（ACTION_KINDS 全量）。 */
const VALID_PAYLOADS: Readonly<Record<string, ActionPayload>> = {
  COPY: { kind: 'COPY', text: '123 Cong Hoa, Q. Tan Binh' },
  TRANSLATE: { kind: 'TRANSLATE', sourceText: '去机场多少钱', targetLanguage: 'en' },
  OPEN_URL: { kind: 'OPEN_URL', url: 'https://example.com/guide' },
  OPEN_MAP: {
    kind: 'OPEN_MAP',
    location: { provider: 'city-location', id: 'clp:airport-yangon' },
  },
  CALL: { kind: 'CALL', phoneNumber: '+95 9 123 456 789', label: '房东' },
  SAVE: { kind: 'SAVE', target: { kind: 'CONTACT', label: '房东', phoneNumber: '+959123456' } },
  MARK_COMPLETE: { kind: 'MARK_COMPLETE', stepId: 'MONEY' },
  NEED_HELP: { kind: 'NEED_HELP', summary: '房东只讲缅语，需要电话协助' },
};

describe('P1-04 动作原语穷举', () => {
  it('ACTION_KINDS 与样例一一对应（遗漏即失败）', () => {
    expect(Object.keys(VALID_PAYLOADS).sort()).toEqual([...ACTION_KINDS].sort());
  });

  it('每个原语的载荷都能通过运行时校验并创建卡片', () => {
    for (const kind of ACTION_KINDS) {
      const payload = VALID_PAYLOADS[kind];
      expect(payload, `缺少 ${kind} 样例`).toBeDefined();
      if (!payload) continue;
      expect(parseActionPayload(payload).ok, `${kind} 载荷应合法`).toBe(true);
      const created = createActionCard(cardInput(payload), NOW);
      expect(created.ok, `${kind} 卡片应可创建`).toBe(true);
      if (created.ok) {
        expect(created.value.action.kind).toBe(kind);
        expect(actionCardKind(created.value)).toBe(kind);
        expect(created.value.labelKey).toBe('action.open_map.destination');
      }
    }
  });

  it('SAVE 支持地点与联系人两种目标', () => {
    const place = createActionCard(
      cardInput({
        kind: 'SAVE',
        target: { kind: 'PLACE', location: { provider: 'city-location', id: 'clp:1' } },
      }),
      NOW,
    );
    expect(place.ok).toBe(true);
    expect(
      parseActionPayload({ kind: 'SAVE', target: { kind: 'CONTACT', label: '房东' } }).ok,
    ).toBe(false);
  });
});

describe('P1-04 非法载荷确定性拒绝', () => {
  const invalid: ReadonlyArray<readonly [string, unknown]> = [
    ['未知原语', { kind: 'EMAIL', to: 'a@b.c' }],
    ['缺少 kind', { text: 'x' }],
    ['非对象载荷', 'COPY'],
    ['COPY 缺 text', { kind: 'COPY' }],
    ['COPY 空文本', { kind: 'COPY', text: '   ' }],
    ['TRANSLATE 目标语言不支持', { kind: 'TRANSLATE', sourceText: 'x', targetLanguage: 'ja' }],
    ['TRANSLATE 缺目标语言', { kind: 'TRANSLATE', sourceText: 'x' }],
    ['OPEN_URL javascript 协议', { kind: 'OPEN_URL', url: 'javascript:alert(1)' }],
    ['OPEN_URL data 协议', { kind: 'OPEN_URL', url: 'data:text/html;base64,PHNjcmlwdD4=' }],
    ['OPEN_URL 相对地址', { kind: 'OPEN_URL', url: '/guide' }],
    ['OPEN_URL 内嵌凭据', { kind: 'OPEN_URL', url: 'https://user:pass@example.com/x' }],
    ['OPEN_MAP 缺 location', { kind: 'OPEN_MAP' }],
    ['OPEN_MAP 位置缺权威 id', { kind: 'OPEN_MAP', location: { provider: 'city-location' } }],
    ['CALL 含字母', { kind: 'CALL', phoneNumber: 'call-me' }],
    ['CALL 过短', { kind: 'CALL', phoneNumber: '12345' }],
    ['SAVE 目标未知类型', { kind: 'SAVE', target: { kind: 'DOCUMENT', label: 'x' } }],
    ['MARK_COMPLETE 缺 stepId', { kind: 'MARK_COMPLETE' }],
    ['NEED_HELP 空说明', { kind: 'NEED_HELP', summary: '  ' }],
  ];

  it.each(invalid)('%s → 拒绝且带 issue', (_label, payload) => {
    const result = parseActionPayload(payload);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
  });

  it('未知原语的 issue 列出全部合法值（不抛异常）', () => {
    const result = parseActionPayload({ kind: 'EMAIL' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]).toContain('必须是');
  });

  it('卡片级输入垃圾值不抛异常', () => {
    for (const input of [null, undefined, 'x', 42, [], {}, { action: { kind: 'COPY', text: 'x' } }]) {
      expect(() => parseActionCardDraft(input)).not.toThrow();
      expect(parseActionCardDraft(input).ok).toBe(false);
    }
  });

  it('卡片输入里的隐私红线字段被拒绝', () => {
    const result = parseActionCardDraft(cardInput(VALID_PAYLOADS.COPY!, { password: 'x' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join()).toContain('password');
  });
});

describe('P1-04 证据 / 新鲜度 / 警告元数据', () => {
  it('陈旧证据产生 EVIDENCE_STALE 警告，且不得当作当前建议', () => {
    const created = createActionCard(
      cardInput(VALID_PAYLOADS.OPEN_MAP!, {
        evidence: [evidence({ observedAt: at(-40), expiresAt: at(-10) })],
      }),
      NOW,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const card: ActionCard = created.value;
    const stale = card.warnings.find((item) => item.code === 'EVIDENCE_STALE');
    expect(stale).toBeDefined();
    expect(stale?.severity).toBe(ACTION_WARNING_SEVERITIES.EVIDENCE_STALE);
    expect(stale?.messageKey).toBe(ACTION_WARNING_MESSAGE_KEYS.EVIDENCE_STALE);
    expect(stale?.detail).toBe('ev-1');
    expect(assessActionCardFreshness(card, NOW).status).toBe('STALE');
    expect(isActionCardUsableAsCurrent(card, NOW)).toBe(false);
  });

  it('观测时刻未知的证据判 UNKNOWN（不得假装新鲜）', () => {
    const created = createActionCard(
      cardInput(VALID_PAYLOADS.OPEN_MAP!, { evidence: [evidence({ observedAt: null })] }),
      NOW,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.warnings.map((item) => item.code)).toContain('EVIDENCE_UNKNOWN_FRESHNESS');
    expect(assessActionCardFreshness(created.value, NOW).status).toBe('UNKNOWN');
    expect(isActionCardUsableAsCurrent(created.value, NOW)).toBe(false);
  });

  it('requiresEvidence 但无证据 → CRITICAL 警告且不可用', () => {
    const created = createActionCard(cardInput(VALID_PAYLOADS.OPEN_MAP!, { requiresEvidence: true }), NOW);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const missing = created.value.warnings.find((item) => item.code === 'EVIDENCE_MISSING');
    expect(missing?.severity).toBe('CRITICAL');
    expect(isActionCardUsableAsCurrent(created.value, NOW)).toBe(false);
  });

  it('未声明过期时间的证据视为长期有效（EVERGREEN）且无警告', () => {
    const created = createActionCard(
      cardInput(VALID_PAYLOADS.OPEN_MAP!, { evidence: [evidence({ observedAt: at(-400) })] }),
      NOW,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.warnings).toEqual([]);
    expect(assessActionCardFreshness(created.value, NOW).status).toBe('EVERGREEN');
    expect(isActionCardUsableAsCurrent(created.value, NOW)).toBe(true);
  });

  it('未来观测时刻判 STALE（时钟漂移不得变成「刚核实」）', () => {
    const created = createActionCard(
      cardInput(VALID_PAYLOADS.OPEN_MAP!, { evidence: [evidence({ observedAt: at(3) })] }),
      NOW,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(assessActionCardFreshness(created.value, NOW).status).toBe('STALE');
  });

  it('明文 http 提示不安全；https 不提示；TRANSLATE 标注需外部执行', () => {
    const insecure = createActionCard(
      cardInput({ kind: 'OPEN_URL', url: 'http://example.com/guide' }),
      NOW,
    );
    expect(insecure.ok).toBe(true);
    if (insecure.ok) {
      expect(insecure.value.warnings.map((item) => item.code)).toEqual(['INSECURE_URL']);
    }

    const secure = createActionCard(cardInput(VALID_PAYLOADS.OPEN_URL!), NOW);
    expect(secure.ok).toBe(true);
    if (secure.ok) expect(secure.value.warnings).toEqual([]);

    const translate = createActionCard(cardInput(VALID_PAYLOADS.TRANSLATE!), NOW);
    expect(translate.ok).toBe(true);
    if (translate.ok) {
      expect(translate.value.warnings.map((item) => item.code)).toEqual(['EXTERNAL_EXECUTION_REQUIRED']);
      expect(translate.value.warnings[0]?.severity).toBe('INFO');
    }
    expect(requiresExternalExecution('TRANSLATE')).toBe(true);
    expect(requiresExternalExecution('COPY')).toBe(false);
  });

  it('多条证据时汇总取最差，并列出陈旧/未知证据 ID', () => {
    const created = createActionCard(
      cardInput(VALID_PAYLOADS.OPEN_MAP!, {
        evidence: [
          evidence({ evidenceId: 'ev-fresh', observedAt: at(-1), expiresAt: at(5) }),
          evidence({ evidenceId: 'ev-stale', observedAt: at(-1), expiresAt: at(-1) }),
          evidence({ evidenceId: 'ev-unknown', observedAt: null }),
        ],
      }),
      NOW,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const summary = assessActionCardFreshness(created.value, NOW);
    expect(summary.status).toBe('STALE');
    expect(summary.staleEvidenceIds).toEqual(['ev-stale']);
    expect(summary.unknownEvidenceIds).toEqual(['ev-unknown']);
    expect(summary.asOf).toEqual(NOW);
  });

  it('同一输入与同一 now 得到逐字段一致的卡片', () => {
    const input = cardInput(VALID_PAYLOADS.CALL!, { evidence: [evidence()] });
    expect(createActionCard(input, NOW)).toEqual(createActionCard(input, NOW));
  });
});

describe('P1-04 序列化往返', () => {
  it('卡片 JSON 化后可经 parseActionCardDraft 无损回读', () => {
    for (const kind of ACTION_KINDS) {
      const payload = VALID_PAYLOADS[kind];
      if (!payload) continue;
      const created = createActionCard(
        cardInput(payload, { evidence: [evidence({ observedAt: null })] }),
        NOW,
      );
      expect(created.ok).toBe(true);
      if (!created.ok) continue;
      const { warnings, ...draft } = created.value;
      expect(warnings.length).toBeGreaterThan(0);
      const roundTrip = parseActionCardDraft(JSON.parse(JSON.stringify(draft)));
      expect(roundTrip.ok, `${kind} 往返应成功`).toBe(true);
      if (roundTrip.ok) expect(roundTrip.value).toEqual(draft);
    }
  });

  it('卡片本身只有语言中性字段（无译文）', () => {
    const created = createActionCard(cardInput(VALID_PAYLOADS.OPEN_MAP! ), NOW);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const keys = Object.keys(created.value);
    expect(keys).toContain('labelKey');
    expect(keys).not.toContain('label');
    expect(keys).not.toContain('title');
    for (const warning of created.value.warnings) {
      expect(warning.messageKey).toMatch(/^action\.warning\./);
    }
  });
});
