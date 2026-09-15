/**
 * P1-01 包边界与冒烟 — 目录结构、依赖方向、存储边界不得被绕过。
 *
 * 这些断言是「结构即契约」的守卫：packages/life-task 只能经 @xcrossify/core 的公开
 * 桶文件使用 core，不得横向依赖其它业务包，不得碰数据库客户端或 apps。
 * 与 depcruise 规则互为纵深（规则看依赖图，这里看源码文本，规则漏配也能拦住）。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import * as lifeTask from '../src/index.js';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_ROOT = join(PACKAGE_ROOT, 'src');

/** P1-01 冻结的目录集合（不多不少）。 */
const EXPECTED_FOLDERS = [
  'action-card',
  'constraints',
  'context',
  'evidence',
  'first-72-hours',
  'resident-essentials',
  'scenarios',
  'task',
  'validators',
];

/** 明令不建的通用平台目录（AGENTS.md §4 无框架陷阱）。 */
const FORBIDDEN_FOLDER_NAMES = [
  'engine',
  'harness',
  'evaluation',
  'workflow',
  'rules',
  'replay',
  'connectors',
  'marketplace',
];

const FORBIDDEN_BARE_SPECIFIERS = ['@prisma/client', 'pg', 'ioredis', 'prisma'];

/** 其它业务包 —— 横向依赖一律禁止（core 之外）。 */
const OTHER_BUSINESS_PACKAGES = [
  '@xcrossify/service',
  '@xcrossify/assistant',
  '@xcrossify/desk-monitor',
  '@xcrossify/lexicon',
  '@xcrossify/field-collect',
  '@xcrossify/publish',
  '@xcrossify/translate',
  '@xcrossify/crawler-client',
  '@xcrossify/translation-client',
  '@xcrossify/city-location-client',
];

const ALLOWED_BARE_SPECIFIERS = ['@xcrossify/core'];

function listFiles(dir: string, predicate: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listFiles(full, predicate));
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const pattern = /(?:^|[^\w.])(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/gm;
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1];
    if (specifier !== undefined) specifiers.push(specifier);
  }
  return specifiers;
}

const sourceFiles = listFiles(SRC_ROOT, (path) => path.endsWith('.ts'));

describe('P1-01 目录结构', () => {
  it('初始目录集合与任务包一致，且没有多余目录', () => {
    const folders = readdirSync(SRC_ROOT).filter((entry) => statSync(join(SRC_ROOT, entry)).isDirectory());
    expect(folders.sort()).toEqual([...EXPECTED_FOLDERS].sort());
  });

  it('没有通用引擎/平台类目录', () => {
    const folders = readdirSync(SRC_ROOT).filter((entry) => statSync(join(SRC_ROOT, entry)).isDirectory());
    for (const folder of folders) {
      expect(FORBIDDEN_FOLDER_NAMES).not.toContain(folder);
    }
  });

  it('源码文件都被扫描到（防止断言空转）', () => {
    expect(sourceFiles.length).toBeGreaterThanOrEqual(EXPECTED_FOLDERS.length);
    expect(sourceFiles.some((path) => path.endsWith(join('task', 'state.ts')))).toBe(true);
  });
});

describe('P1-01 依赖方向', () => {
  it('不导入数据库客户端 / Prisma / 其它业务包 / apps', () => {
    const violations: string[] = [];
    for (const file of sourceFiles) {
      const source = readFileSync(file, 'utf8');
      for (const specifier of importSpecifiers(source)) {
        const where = `${relative(PACKAGE_ROOT, file)} → ${specifier}`;
        if (specifier.startsWith('.')) continue;
        if (FORBIDDEN_BARE_SPECIFIERS.includes(specifier)) {
          violations.push(`禁止访问存储层：${where}`);
          continue;
        }
        if (OTHER_BUSINESS_PACKAGES.includes(specifier)) {
          violations.push(`禁止横向依赖业务包：${where}`);
          continue;
        }
        if (specifier.startsWith('apps/') || specifier.includes('/apps/')) {
          violations.push(`禁止依赖 apps：${where}`);
          continue;
        }
        if (specifier.startsWith('@xcrossify/core/')) {
          violations.push(`禁止深导入 core 内部实现：${where}`);
          continue;
        }
        if (!ALLOWED_BARE_SPECIFIERS.includes(specifier)) {
          violations.push(`未登记的裸依赖：${where}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('唯一的跨包依赖是 @xcrossify/core', () => {
    const bare = new Set<string>();
    for (const file of sourceFiles) {
      for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (!specifier.startsWith('.')) bare.add(specifier);
      }
    }
    expect([...bare]).toEqual(['@xcrossify/core']);
  });
});

describe('P1-01 冒烟：P1 契约可从包根导出', () => {
  it('任务 / 上下文 / 卡片 / 证据 / 校验原语的关键导出都在', () => {
    const required = [
      'TASK_STEP_STATES',
      'transitionStepState',
      'applyPackStepTransition',
      'summarizeTaskPack',
      'parseUserContext',
      'toUserContextDto',
      'ACTION_KINDS',
      'createActionCard',
      'assessEvidenceFreshness',
      'checkEvidenceRequirements',
      'evaluateConstraints',
      'defineValidator',
      'defineDecisionTable',
      'scanProhibitedFields',
    ] as const;
    for (const name of required) {
      expect(lifeTask[name], `缺少导出：${name}`).toBeDefined();
    }
    expect(lifeTask.ACTION_KINDS).toHaveLength(8);
    expect(lifeTask.TASK_STEP_STATES).toEqual(['TODO', 'IN_PROGRESS', 'DONE', 'BLOCKED']);
  });

  it('包内不存在通用引擎式导出（无 RuleEngine/Workflow/Plugin 等）', () => {
    const suspicious = Object.keys(lifeTask).filter((name) =>
      /Engine|Workflow|RuleSet|Plugin|Pipeline|Marketplace|Harness/i.test(name),
    );
    expect(suspicious).toEqual([]);
  });
});
