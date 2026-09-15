import { describe, expect, it } from 'vitest';
import { validateExcerpts, sanitizeExtraction, type ExtractionResult } from '../src/index.js';

/**
 * ExcerptValidator —— 确定性校验（铁律 1/8）。
 * 判定代码必须是确定性的：LLM 只在 Propose 层，片段能否定位由子串匹配裁决。
 */

const RAW =
  '央行公告：自 2026-08-01 起，USD/MMK 官方汇率调整为 2100。' +
  '此前为 2000。本公告编号 FX-2026-07。';

function extraction(fields: ExtractionResult['fields']): ExtractionResult {
  return { cardType: 'RATE', fields, independentSourceCount: 1 };
}

describe('validateExcerpts — 原文片段定位', () => {
  it('全部字段的片段都能在原文定位时通过', () => {
    const r = extraction({
      rate: { value: 2100, sourceExcerpt: '官方汇率调整为 2100' },
      issuedAt: { value: '2026-08-01', sourceExcerpt: '自 2026-08-01 起' },
      note: { value: null, sourceExcerpt: null }, // null 字段不要求片段
    });
    const v = validateExcerpts(r, RAW);
    expect(v.ok).toBe(true);
    expect(v.offending).toEqual([]);
  });

  it('非空字段的片段无法在原文定位时判定失败并点名（铁律 8 的闸门）', () => {
    const r = extraction({
      rate: { value: 2100, sourceExcerpt: '官方汇率调整为 2100' },
      // 幻觉字段：数值在原文里根本不存在
      issuedAt: { value: '2026-09-01', sourceExcerpt: '自 2026-09-01 起' },
    });
    const v = validateExcerpts(r, RAW);
    expect(v.ok).toBe(false);
    expect(v.offending).toEqual(['issuedAt']);
  });

  it('非空字段片段为 null/空串同样判定失败（不得用空片段蒙混）', () => {
    const r = extraction({
      rate: { value: 2100, sourceExcerpt: null },
    });
    expect(validateExcerpts(r, RAW).ok).toBe(false);
    const r2 = extraction({
      rate: { value: 2100, sourceExcerpt: '' },
    });
    expect(validateExcerpts(r2, RAW).ok).toBe(false);
  });

  it('sanitizeExtraction：无法定位的字段置 null，可信字段原样保留', () => {
    const r = extraction({
      rate: { value: 2100, sourceExcerpt: '官方汇率调整为 2100' },
      issuedAt: { value: '2026-09-01', sourceExcerpt: '自 2026-09-01 起' },
    });
    const clean = sanitizeExtraction(r, RAW);
    expect(clean.fields['rate']?.value).toBe(2100);
    expect(clean.fields['issuedAt']).toEqual({ value: null, sourceExcerpt: null });
  });
});
