/**
 * P4-03 — 静态 UI 本地化不得调用 YISHU/翻译服务的护栏测试。
 *
 * 依据 L3 Pattern G（Domain stores language-neutral keys; zh-CN and en
 * dictionaries provide static UI labels; YISHU is used for user/domain
 * translation, not static product UI）与铁律 10（外部能力保持外部）。
 *
 * 这里以源码扫描方式守护：apps/web/app/ 内任何源文件都不得出现
 * YISHU 引用或翻译消费包 import。领域内容的用户翻译仍走 apps/api 编排，
 * 由 packages/translation-client 契约测试另行覆盖。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');

function listSourceFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(full);
    return /\.(ts|tsx|mjs|js)$/.test(entry.name) ? [full] : [];
  });
}

/**
 * 去掉块注释与整行注释后再扫描：护栏针对代码（import/调用），
 * 不限制在文档注释里讨论服务边界。
 */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

describe('P4-03 静态 UI 本地化独立于翻译服务', () => {
  const sources = listSourceFiles(APP_DIR);

  it('app/ 内存在可扫描的源文件（护栏自身有效性）', () => {
    expect(sources.length).toBeGreaterThan(0);
  });

  it('任何源文件都不引用 YISHU 或翻译消费包', () => {
    for (const file of sources) {
      const code = stripComments(readFileSync(file, 'utf8'));
      expect(code, `${file} 引用了 YISHU（静态 UI 本地化禁止）`).not.toMatch(/yishu/i);
      expect(code, `${file} import 翻译消费包`).not.toMatch(/@mm\/(translation-client|translate)\b/);
      expect(code, `${file} 相对引用 packages/translation-client`).not.toMatch(/packages\/translation-client/);
    }
  });
});
