/**
 * T-104 容错匹配 —— 铁律 7 的可测化：
 * 精确匹配（归一化后字节级一致），禁止向量检索与近似回退。
 * 验收清单：
 *   Bo Gyoke、bogyoke、Bo-Gyoke 归一化为同一键；
 *   无命中返回空数组，不返回「最接近的」结果；
 *   匹配结果携带 matchedVia，可审计命中路径；
 *   同一查询连续 100 次结果字节级一致。
 */

import { describe, expect, it } from 'vitest';
import { MemoryStore, matchSubjects, normalizeKey } from '../src/index.js';
import type { Subject } from '../src/types/subject.js';

async function makeSubjects(): Promise<Subject[]> {
  const store = new MemoryStore();
  const market = await store.ensureSubject({
    kind: 'MARKET',
    canonical: 'Bogyoke Market',
    aliases: ['Bo Gyoke', 'General Aung San Market'],
    attrs: { kind: 'MARKET' },
  });
  const merchant = await store.ensureSubject({
    kind: 'MERCHANT',
    canonical: 'merchant:bogyoke-tea-01',
    aliases: ['缅甸茶铺'],
    attrs: {
      kind: 'MERCHANT',
      township: 'kyauktada',
      categories: ['tea'],
      anchors: [
        { refSubjectId: market.id, relation: 'OPPOSITE', confidence: 'HIGH' },
      ],
    },
  });
  return [market, merchant];
}

describe('T-104 normalizeKey — 归一化', () => {
  it('Bo Gyoke、bogyoke、Bo-Gyoke 归一化为同一键', () => {
    expect(normalizeKey('Bo Gyoke')).toBe(normalizeKey('bogyoke'));
    expect(normalizeKey('Bo-Gyoke')).toBe(normalizeKey('bogyoke'));
    expect(normalizeKey('  BO   GYOKE ')).toBe(normalizeKey('bo-gyoke'));
  });

  it('确定性：同输入同输出（纯函数）', () => {
    for (const s of ['Tea Shop 27', 'မဟာ', '']) {
      expect(normalizeKey(s)).toBe(normalizeKey(s));
    }
  });

  it('不猜测更深的变体归并（gyoke ≠ gyote，仅去大小写/空格/连字符）', () => {
    expect(normalizeKey('bogyoke')).not.toBe(normalizeKey('bogyote'));
  });
});

describe('T-104 matchSubjects — 精确匹配', () => {
  it('归一化后的 canonical 命中，matchedVia=CANONICAL', async () => {
    const subjects = await makeSubjects();
    const r = matchSubjects('bogyoke MARKET', subjects);
    expect(r).toHaveLength(1);
    expect(r[0]!.matchedVia).toBe('CANONICAL');
    expect(r[0]!.matchedTerm).toBe('Bogyoke Market');
  });

  it('转写变体经归一化命中别名（Bo Gyoke → 别名 Bo Gyoke）', async () => {
    const subjects = await makeSubjects();
    const r = matchSubjects('bo-gyoke', subjects);
    expect(r).toHaveLength(1);
    expect(r[0]!.matchedVia).toBe('ALIAS');
    expect(r[0]!.matchedTerm).toBe('Bo Gyoke');
  });

  it('别名命中携带 matchedVia=ALIAS 与原词，命中路径可审计', async () => {
    const subjects = await makeSubjects();
    const r = matchSubjects('general-aung san market', subjects);
    expect(r).toHaveLength(1);
    expect(r[0]!.matchedVia).toBe('ALIAS');
    expect(r[0]!.matchedTerm).toBe('General Aung San Market');
  });

  it('无命中返回空数组，绝不返回「最接近的」结果（铁律 7/8）', async () => {
    const subjects = await makeSubjects();
    // 与真实名称仅一字母之差也不得猜测命中
    expect(matchSubjects('bogyote', subjects)).toEqual([]);
    expect(matchSubjects('完全不相关的查询', subjects)).toEqual([]);
    expect(matchSubjects('', subjects)).toEqual([]);
    expect(matchSubjects('  - ', subjects)).toEqual([]);
  });

  it('中文别名同样精确匹配', async () => {
    const subjects = await makeSubjects();
    const r = matchSubjects('缅甸茶铺', subjects);
    expect(r).toHaveLength(1);
    expect(r[0]!.subjectId).toBe(subjects[1]!.id);
  });

  it('同一查询连续 100 次结果字节级一致', async () => {
    const subjects = await makeSubjects();
    const first = JSON.stringify(matchSubjects('Bo Gyoke', subjects));
    for (let i = 0; i < 100; i += 1) {
      expect(JSON.stringify(matchSubjects('Bo Gyoke', subjects))).toBe(first);
    }
  });
});
