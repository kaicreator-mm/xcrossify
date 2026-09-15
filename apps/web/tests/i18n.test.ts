/**
 * P4-03 Bilingual Web Shell — i18n 契约测试（Tests first，对齐 L3 P4-03）。
 *
 * 覆盖：
 *   - locale 注册表：zh-CN / en，默认 zh-CN；未支持 locale 精确拒绝；
 *   - 字典完整性：两语言扁平 key 集合一致、无空文案、无漏译；
 *   - 语言中性任务/动作 key（对齐 PRD §10 状态与 §11 ActionCard 动作原语）
 *     在两语言字典中均有文案映射。
 *
 * 注意：静态 UI 文案只来自本地字典（L3 Pattern G），绝不调用 YISHU/翻译服务；
 * 该约束由 tests/static-ui-localization.test.ts 以源码扫描方式另行守护。
 */
import { describe, expect, it } from 'vitest';
import {
  ACTION_KEYS,
  DEFAULT_LOCALE,
  DESTINATION_RESOLUTION_KEYS,
  FIRST72_STEP_KEYS,
  HOME_ENTRY_KEYS,
  HOME_ENTRY_TO_STEP,
  LOCALES,
  PACK_TITLE_KEYS,
  TASK_STATUS_KEYS,
  en,
  flattenDictionary,
  getDictionary,
  isLocale,
  localePath,
  resolveLocale,
  zhCN,
} from '../app/i18n';

const flatZh = flattenDictionary(zhCN);
const flatEn = flattenDictionary(en);

describe('P4-03 locale 注册与路由', () => {
  it('支持且仅支持 zh-CN 与 en，默认 locale 为 zh-CN', () => {
    expect([...LOCALES].sort()).toEqual(['en', 'zh-CN']);
    expect(DEFAULT_LOCALE).toBe('zh-CN');
  });

  it('isLocale/resolveLocale 精确匹配，拒绝未支持与近似拼写', () => {
    for (const ok of LOCALES) {
      expect(isLocale(ok)).toBe(true);
      expect(resolveLocale(ok)).toBe(ok);
    }
    for (const bad of ['', 'zh', 'en-US', 'ZH-CN', 'zh-cn', 'fr', 'zh-CN/', ' zh-CN']) {
      expect(isLocale(bad), bad).toBe(false);
      expect(resolveLocale(bad), bad).toBeUndefined();
    }
    expect(isLocale(42)).toBe(false);
    expect(isLocale(null)).toBe(false);
    expect(isLocale(undefined)).toBe(false);
  });

  it('localePath 构造 locale 前缀路由', () => {
    expect(localePath('zh-CN')).toBe('/zh-CN');
    expect(localePath('zh-CN', '/')).toBe('/zh-CN');
    expect(localePath('en')).toBe('/en');
    expect(localePath('en', '/task')).toBe('/en/task');
    expect(localePath('en', 'task')).toBe('/en/task');
  });
});

describe('P4-03 字典完整性：两语言 key 集合一致、无缺失', () => {
  it('zh-CN 与 en 的扁平 key 集合完全一致', () => {
    expect(Object.keys(flatEn).sort()).toEqual(Object.keys(flatZh).sort());
  });

  it('所有叶子文案均非空且无首尾空白', () => {
    for (const [name, flat] of [
      ['zh-CN', flatZh],
      ['en', flatEn],
    ] as const) {
      for (const [key, value] of Object.entries(flat)) {
        expect(value.trim(), `${name} 空文案: ${key}`).not.toBe('');
        expect(value, `${name} 首尾空白: ${key}`).toBe(value.trim());
      }
    }
  });

  it('每个 key 的两语言取值互不相同（防漏译/防占位回显）', () => {
    for (const key of Object.keys(flatZh)) {
      expect(flatEn[key], `en 缺失: ${key}`).toBeDefined();
      expect(flatZh[key], `两语言相同（疑似漏译）: ${key}`).not.toBe(flatEn[key]);
    }
  });
});

describe('P4-03 语言中性任务/动作 key 的文案映射', () => {
  it('8 个 ActionCard 动作 key 均有映射，且同一语言内不重名', () => {
    expect([...ACTION_KEYS].sort()).toEqual(
      ['CALL', 'COPY', 'MARK_COMPLETE', 'NEED_HELP', 'OPEN_MAP', 'OPEN_URL', 'SAVE', 'TRANSLATE'].sort(),
    );
    for (const dict of [zhCN, en]) {
      const labels = ACTION_KEYS.map((key) => dict.actions[key]);
      for (const label of labels) expect(label.trim()).not.toBe('');
      expect(new Set(labels).size, '动作文案在同名映射内必须唯一').toBe(ACTION_KEYS.length);
    }
  });

  it('4 个任务状态 key 均有映射，且同一语言内不重名', () => {
    expect([...TASK_STATUS_KEYS].sort()).toEqual(['BLOCKED', 'DONE', 'IN_PROGRESS', 'TODO'].sort());
    for (const dict of [zhCN, en]) {
      const labels = TASK_STATUS_KEYS.map((key) => dict.task.status[key]);
      for (const label of labels) expect(label.trim()).not.toBe('');
      expect(new Set(labels).size, '状态文案在同名映射内必须唯一').toBe(TASK_STATUS_KEYS.length);
    }
  });

  it('getDictionary 按 locale 返回对应字典', () => {
    expect(getDictionary('zh-CN')).toBe(zhCN);
    expect(getDictionary('en')).toBe(en);
  });
});

describe('P4-04 首页接线新增的 language-neutral key 组均有两语言映射', () => {
  it('First72 五步 key 与 @xcrossify/life-task FIRST72_STEP_IDS 同名同序', () => {
    expect([...FIRST72_STEP_KEYS]).toEqual([
      'GET_CONNECTED',
      'GET_TO_DESTINATION',
      'MONEY',
      'COMMUNICATE',
      'CURRENT_SITUATION',
    ]);
  });

  it('5 个步骤 key 均有映射，且同一语言内不重名', () => {
    for (const dict of [zhCN, en]) {
      const labels = FIRST72_STEP_KEYS.map((key) => dict.task.steps[key]);
      for (const label of labels) expect(label.trim()).not.toBe('');
      expect(new Set(labels).size, '步骤文案在同名映射内必须唯一').toBe(FIRST72_STEP_KEYS.length);
    }
  });

  it('5 个常见任务入口 key 均有映射，且同一语言内不重名', () => {
    expect([...HOME_ENTRY_KEYS].sort()).toEqual(
      [
        'GO_SOMEWHERE',
        'IMPORTANT_UPDATES',
        'MONEY',
        'NEW_ARRIVAL',
        'TRANSLATE_COMMUNICATE',
      ].sort(),
    );
    for (const dict of [zhCN, en]) {
      const labels = HOME_ENTRY_KEYS.map((key) => dict.home.entries[key]);
      for (const label of labels) expect(label.trim()).not.toBe('');
      expect(new Set(labels).size, '入口文案在同名映射内必须唯一').toBe(HOME_ENTRY_KEYS.length);
    }
  });

  it('5 个目的地解析 key 均有映射，且同一语言内不重名', () => {
    expect([...DESTINATION_RESOLUTION_KEYS].sort()).toEqual(
      ['AMBIGUOUS', 'EXACT_ONE', 'NO_MATCH', 'PROVIDER_UNAVAILABLE', 'STALE'].sort(),
    );
    for (const dict of [zhCN, en]) {
      const labels = DESTINATION_RESOLUTION_KEYS.map((key) => dict.task.destinationResolution[key]);
      for (const label of labels) expect(label.trim()).not.toBe('');
      expect(new Set(labels).size, '解析文案在同名映射内必须唯一').toBe(DESTINATION_RESOLUTION_KEYS.length);
    }
  });

  it('任务包标题 key（first72.pack.title）均有映射', () => {
    expect([...PACK_TITLE_KEYS]).toEqual(['first72.pack.title']);
    expect(zhCN.task.packTitle['first72.pack.title'].trim()).not.toBe('');
    expect(en.task.packTitle['first72.pack.title'].trim()).not.toBe('');
  });

  it('常见任务入口到 First72 步骤的锚点映射覆盖全部入口', () => {
    for (const entry of HOME_ENTRY_KEYS) {
      expect(FIRST72_STEP_KEYS).toContain(HOME_ENTRY_TO_STEP[entry]);
    }
  });
});
