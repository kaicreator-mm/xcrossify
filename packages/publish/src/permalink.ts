/**
 * PermalinkRouter — 每个 Subject 一个永久 URL（SEO 资产）。
 *
 * URL 与 Subject 的绑定关系永不更改：推文里的引流锚点、搜索引擎收录的
 * 页面，靠的就是这个稳定性。canonical 一经确定不再更改（见 core Subject），
 * 所以 permalink 可以直接用 kind + canonical 作为路径。
 */

import type { Subject, SubjectKind } from '@xcrossify/core';

const PREFIX = '/p/';

/**
 * canonical 键里的分隔符在 URL 路径段里会引起歧义（':' 合法但可读性差，
 * '/' 会直接改变路径结构），先整体 encodeURIComponent，再把 ':' 换成 '~'。
 * '~' 是 RFC 3986 非保留字且 encodeURIComponent 不会转义它，
 * 而 canonical 里一旦出现字面 '~' 会被转义成 %7E —— 替换单向无损。
 */
function encodeCanonical(canonical: string): string {
  return encodeURIComponent(canonical).replaceAll('%3A', '~');
}

function decodeCanonical(segment: string): string {
  return decodeURIComponent(segment.replaceAll('~', '%3A'));
}

export class PermalinkRouter {
  /** Subject → 永久链接路径。 */
  toUrl(subject: Pick<Subject, 'kind' | 'canonical'>): string {
    return `${PREFIX}${subject.kind.toLowerCase()}/${encodeCanonical(subject.canonical)}`;
  }

  /**
   * 路径 → Subject 定位信息。格式不符返回 null（调用方按 404 处理，
   * 不得自行猜测或模糊匹配 —— 与铁律 7/8 同一精神）。
   */
  fromUrl(path: string): { readonly kind: SubjectKind; readonly canonical: string } | null {
    if (!path.startsWith(PREFIX)) return null;
    const rest = path.slice(PREFIX.length);
    const slash = rest.indexOf('/');
    if (slash <= 0 || slash === rest.length - 1) return null;
    const kind = rest.slice(0, slash).toUpperCase() as SubjectKind;
    const canonical = decodeCanonical(rest.slice(slash + 1));
    if (!canonical) return null;
    return { kind, canonical };
  }
}
