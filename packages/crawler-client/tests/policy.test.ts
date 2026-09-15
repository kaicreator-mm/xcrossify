import { describe, expect, it } from 'vitest';
import {
  TierViolationError,
  assertPublishable,
  canPublishFromTier,
  requiredSourceCount,
} from '../src/index.js';

/**
 * 源站分层发布规则 —— 本项目保留的领域策略（P2-03 只保留 tier/证据策略）。
 * 交叉印证门槛是发布闸门的地基：这里放水，B/C 类「两源交叉」就是纸面约束。
 */
describe('源站分层发布规则', () => {
  it('D 类永不可发布', () => {
    expect(canPublishFromTier('D')).toBe(false);
    expect(() => assertPublishable('D', 99)).toThrow(TierViolationError);
  });

  it('A 类可单源发布', () => {
    expect(requiredSourceCount('A')).toBe(1);
    expect(() => assertPublishable('A', 1)).not.toThrow();
  });

  it('B / C 类需两源交叉', () => {
    expect(() => assertPublishable('B', 1)).toThrow(TierViolationError);
    expect(() => assertPublishable('B', 2)).not.toThrow();
    expect(() => assertPublishable('C', 1)).toThrow(TierViolationError);
  });

  it('违例错误带出层级与实际来源数，便于运营定位', () => {
    try {
      assertPublishable('B', 1);
      throw new Error('应当抛出 TierViolationError');
    } catch (err) {
      expect(err).toBeInstanceOf(TierViolationError);
      expect((err as TierViolationError).tier).toBe('B');
      expect((err as TierViolationError).have).toBe(1);
    }
  });
});
