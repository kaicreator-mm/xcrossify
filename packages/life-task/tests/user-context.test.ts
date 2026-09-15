/**
 * P1-02 UserContext — 先测拒绝（语言、日期、隐私红线字段），再测正向解析与 DTO 往返。
 */

import { describe, expect, it } from 'vitest';

import {
  isSupportedLanguage,
  parseUserContext,
  parseUserContextDto,
  scanProhibitedFields,
  toUserContextDto,
  userContextCanPay,
  userContextIsConnected,
  userContextIsLocalizable,
  type UserContext,
} from '../src/index.js';

function validInput(): Record<string, unknown> {
  return {
    preferredLanguage: 'zh-CN',
    nationality: 'MM',
    arrivalDate: '2026-09-01',
    locations: {
      current: { provider: 'city-location', id: 'clp:airport-yangon', label: '仰光机场' },
      home: null,
      office: null,
    },
    sim: { state: 'NOT_READY' },
    payment: { state: 'IN_PROGRESS', availableMethods: ['CASH'] },
  };
}

describe('P1-02 语言与日期校验', () => {
  it('不接受未支持的语言标签', () => {
    const result = parseUserContext({ ...validInput(), preferredLanguage: 'ja' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join()).toContain('preferredLanguage');
    expect(isSupportedLanguage('en')).toBe(true);
    expect(isSupportedLanguage('en-US')).toBe(false);
  });

  it('非法日历日期被拒绝（2026-02-30 不能被静默回卷成 3 月 2 日）', () => {
    for (const arrivalDate of ['2026-02-30', '2026-13-01', 'not-a-date', '2026-09-01T25:00:00Z', 42]) {
      const result = parseUserContext({ ...validInput(), arrivalDate });
      expect(result.ok, `arrivalDate=${String(arrivalDate)} 应被拒绝`).toBe(false);
    }
  });

  it('国籍必须是 ISO 3166-1 alpha-2 大写', () => {
    expect(parseUserContext({ ...validInput(), nationality: 'mm' }).ok).toBe(false);
    expect(parseUserContext({ ...validInput(), nationality: 'MMM' }).ok).toBe(false);
    expect(parseUserContext({ ...validInput(), nationality: null }).ok).toBe(true);
    expect(parseUserContext({ ...validInput(), nationality: 'CN' }).ok).toBe(true);
  });

  it('日期接受 Date 与 ISO 字符串两种形态', () => {
    const asDate = parseUserContext({ ...validInput(), arrivalDate: new Date('2026-09-01T00:00:00.000Z') });
    const asString = parseUserContext(validInput());
    expect(asDate.ok && asString.ok).toBe(true);
    if (asDate.ok && asString.ok) {
      expect(asDate.value.arrivalDate?.toISOString()).toBe(asString.value.arrivalDate?.toISOString());
    }
  });
});

describe('P1-02 隐私红线字段', () => {
  it('顶层敏感字段被拒绝（不是静默剥除）', () => {
    for (const field of ['password', 'otp', 'passportNumber', 'cardNumber', 'apiKey', '验证码']) {
      const result = parseUserContext({ ...validInput(), [field]: 'x' });
      expect(result.ok, `${field} 应被拒绝`).toBe(false);
      if (!result.ok) expect(result.issues.join()).toContain(field);
    }
  });

  it('嵌套与数组内的敏感字段也被拒绝，且带路径', () => {
    const nested = {
      ...validInput(),
      payment: { state: 'READY', availableMethods: ['CASH'], cvv: '123' },
    };
    const nestedResult = parseUserContext(nested);
    expect(nestedResult.ok).toBe(false);
    if (!nestedResult.ok) expect(nestedResult.issues.join()).toContain('payment.cvv');

    const inArray = {
      ...validInput(),
      locations: { current: { provider: 'p', id: 'i', passportScan: 'base64' } },
    };
    const arrayResult = parseUserContext(inArray);
    expect(arrayResult.ok).toBe(false);

    const deepArray = {
      ...validInput(),
      contacts: [{ name: '房东', otpSecret: 'zzz' }],
    };
    const deepResult = parseUserContext(deepArray);
    expect(deepResult.ok).toBe(false);
    if (!deepResult.ok) expect(deepResult.issues.join()).toContain('contacts[0].otpSecret');
  });

  it('短词按精确匹配，不会误伤 shipping 这类普通字段', () => {
    const hits = scanProhibitedFields({ shipping: 'x', pin: '1234', pinnacle: 'y' });
    expect(hits.map((hit) => hit.field)).toEqual(['pin']);
  });

  it('超出扫描深度上限时 fail-closed 拒绝', () => {
    let deep: Record<string, unknown> = { note: 'leaf' };
    for (let i = 0; i < 20; i += 1) deep = { nested: deep };
    const result = parseUserContext({ ...validInput(), extra: deep });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join()).toContain('上限');
  });

  it('未声明的普通字段被剥除，不进域模型', () => {
    const result = parseUserContext({ ...validInput(), nickname: '阿明', referrer: 'wechat' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.keys(result.value)).toEqual([
        'preferredLanguage',
        'nationality',
        'arrivalDate',
        'locations',
        'sim',
        'payment',
      ]);
    }
  });
});

describe('P1-02 正向解析与就绪度', () => {
  it('最小上下文解析成功且确定性（两次结果一致）', () => {
    const first = parseUserContext(validInput());
    const second = parseUserContext(validInput());
    expect(first.ok).toBe(true);
    expect(first).toEqual(second);
    if (first.ok) {
      expect(first.value.preferredLanguage).toBe('zh-CN');
      expect(first.value.locations.current?.id).toBe('clp:airport-yangon');
      expect(first.value.locations.home).toBeNull();
      expect(first.value.sim.state).toBe('NOT_READY');
      expect(first.value.payment.availableMethods).toEqual(['CASH']);
    }
  });

  it('非对象输入不抛异常，只返回 issue', () => {
    for (const input of [null, undefined, 'x', 42, [], { preferredLanguage: 'en' }]) {
      const result = parseUserContext(input);
      expect(result.ok).toBe(false);
    }
  });

  it('就绪度判定：READY 才算具备，且支付不等于允许代付', () => {
    const ready = parseUserContext({
      ...validInput(),
      sim: { state: 'READY', providerLabel: 'MMTel' },
      payment: { state: 'READY', availableMethods: ['MOBILE_WALLET'] },
    });
    expect(ready.ok).toBe(true);
    if (ready.ok) {
      const context: UserContext = ready.value;
      expect(userContextIsConnected(context)).toBe(true);
      expect(userContextCanPay(context)).toBe(true);
      expect(userContextIsLocalizable(context)).toBe(true);
    }

    const notReady = parseUserContext(validInput());
    expect(notReady.ok).toBe(true);
    if (notReady.ok) {
      expect(userContextIsConnected(notReady.value)).toBe(false);
      expect(userContextCanPay(notReady.value)).toBe(false);
    }

    const readyNoMethod = parseUserContext({
      ...validInput(),
      payment: { state: 'READY', availableMethods: [] },
    });
    expect(readyNoMethod.ok).toBe(true);
    if (readyNoMethod.ok) expect(userContextCanPay(readyNoMethod.value)).toBe(false);
  });
});

describe('P1-02 持久化 DTO', () => {
  it('DTO 往返保持语义（JSON 序列化后再解析）', () => {
    const parsed = parseUserContext(validInput());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const dto = toUserContextDto(parsed.value);
    expect(dto.arrivalDate).toBe('2026-09-01T00:00:00.000Z');
    const roundTrip = parseUserContextDto(JSON.parse(JSON.stringify(dto)));
    expect(roundTrip.ok).toBe(true);
    if (roundTrip.ok) expect(roundTrip.value).toEqual(parsed.value);
  });

  it('空值在 DTO 里显式为 null，回读仍为 null', () => {
    const parsed = parseUserContext({
      preferredLanguage: 'en',
      nationality: null,
      arrivalDate: null,
      locations: { current: null, home: null, office: null },
      sim: { state: 'UNKNOWN' },
      payment: { state: 'UNKNOWN', availableMethods: [] },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const dto = toUserContextDto(parsed.value);
    expect(dto.nationality).toBeNull();
    expect(dto.arrivalDate).toBeNull();
    const roundTrip = parseUserContextDto(JSON.parse(JSON.stringify(dto)));
    expect(roundTrip.ok).toBe(true);
    if (roundTrip.ok) expect(roundTrip.value).toEqual(parsed.value);
  });

  it('脏 DTO 在存储边界被拒绝', () => {
    const dto = toUserContextDto(
      (() => {
        const parsed = parseUserContext(validInput());
        if (!parsed.ok) throw new Error('fixture 必须合法');
        return parsed.value;
      })(),
    );
    expect(parseUserContextDto({ ...dto, preferredLanguage: 'ja' }).ok).toBe(false);
    expect(parseUserContextDto({ ...dto, payment: { state: 'READY', availableMethods: ['GOLD'] } }).ok).toBe(false);
    expect(parseUserContextDto({ ...dto, password: 'p' }).ok).toBe(false);
    expect(parseUserContextDto(null).ok).toBe(false);
  });
});
