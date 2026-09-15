import { describe, expect, it } from 'vitest';
import { MockTranslationService } from '@xcrossify/translation-client';
import { DuplicateSceneError, SceneEditor, UnknownSceneError } from '../src/index.js';

function makeEditor(): SceneEditor {
  return new SceneEditor();
}

describe('场景编辑器（authoring 草稿）', () => {
  it('新建草稿 version=1，每次更新自增', () => {
    const ed = makeEditor();
    const s = ed.create({
      nameZh: '边贸报关',
      domain: 'LOGISTICS',
      termScope: ['business.trade'],
      patternScope: ['customs'],
      defaultTone: 'FORMAL',
      honorificLevel: 'OFFICIAL',
      protectedTypes: ['NUMBER', 'DATE'],
      riskLevel: 'MEDIUM',
      forbiddenTopics: [],
      status: 'DRAFT',
    });
    expect(s.version).toBe(1);

    const v2 = ed.update(s.id, { riskLevel: 'HIGH' });
    expect(v2.version).toBe(2);
    expect(v2.riskLevel).toBe('HIGH');
    // 未触碰的字段保持
    expect(v2.nameZh).toBe('边贸报关');

    const v3 = ed.update(s.id, { nameZh: '边贸报关（修订）' });
    expect(v3.version).toBe(3);
  });

  it('id 不可经 update 改写', () => {
    const ed = makeEditor();
    const s = ed.create({
      nameZh: 'x',
      domain: 'DAILY',
      termScope: [],
      patternScope: [],
      defaultTone: 'DIRECT',
      honorificLevel: 'PEER',
      protectedTypes: [],
      riskLevel: 'LOW',
      forbiddenTopics: [],
      status: 'DRAFT',
    });
    const next = ed.update(s.id, { id: 'hijack' } as never);
    expect(next.id).toBe(s.id);
  });

  it('remove 删除草稿；未知 id 抛错', () => {
    const ed = makeEditor();
    const s = ed.create({
      nameZh: 'x',
      domain: 'DAILY',
      termScope: [],
      patternScope: [],
      defaultTone: 'DIRECT',
      honorificLevel: 'PEER',
      protectedTypes: [],
      riskLevel: 'LOW',
      forbiddenTopics: [],
      status: 'DRAFT',
    });
    ed.remove(s.id);
    expect(ed.getDraft(s.id)).toBeUndefined();
    expect(() => ed.remove(s.id)).toThrow(UnknownSceneError);
    expect(() => ed.update('nope', {})).toThrow(UnknownSceneError);
  });

  it('register 拒绝重复 id', () => {
    const ed = makeEditor();
    const s = ed.create({
      nameZh: 'x',
      domain: 'DAILY',
      termScope: [],
      patternScope: [],
      defaultTone: 'DIRECT',
      honorificLevel: 'PEER',
      protectedTypes: [],
      riskLevel: 'LOW',
      forbiddenTopics: [],
      status: 'DRAFT',
    });
    expect(() => ed.register(s)).toThrow(DuplicateSceneError);
  });

  it('生效场景永远穿透公共服务，与本地草稿无关', async () => {
    const ed = makeEditor();
    // 本地造一个与公共服务同 id 但内容不同的草稿
    ed.register({
      id: 'market-inquiry',
      nameZh: '本地草稿版（不应生效）',
      domain: 'MARKET_INQUIRY',
      termScope: [],
      patternScope: [],
      defaultTone: 'DIRECT',
      honorificLevel: 'PEER',
      protectedTypes: [],
      riskLevel: 'LOW',
      forbiddenTopics: [],
      status: 'DRAFT',
      version: 7,
    });

    const svc = new MockTranslationService();
    const effective = await ed.getEffectiveScene(svc, 'market-inquiry');
    // 拿到的是公共服务里的生效版本，不是本地草稿
    expect(effective?.nameZh).toBe('市场问价');
    expect(effective?.version).toBe(1);
  });
});
