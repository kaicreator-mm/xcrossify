/**
 * AnchorInjector — 固定引流锚点。
 *
 * 每篇推文末尾挂固定锚点，把读者引到对应 Subject 的永久页面。
 * 锚点 URL 只能来自 PermalinkRouter，不得手工拼路径 ——
 * permalink 是 SEO 资产，拼错一个字符就是死链。
 */

import type { Subject } from '@xcrossify/core';
import type { PermalinkRouter } from './permalink.js';

/** 引流锚点定义：展示文案 + 目标 Subject。 */
export interface Anchor {
  readonly label: string;
  readonly subject: Pick<Subject, 'kind' | 'canonical'>;
}

export class AnchorInjector {
  constructor(private readonly router: PermalinkRouter) {}

  /** 单个锚点渲染成「文案 → URL」形式。 */
  render(anchor: Anchor): string {
    return `${anchor.label} → ${this.router.toUrl(anchor.subject)}`;
  }

  /**
   * 把锚点注入正文末尾（在闸门通过之后调用；锚点不含数字，
   * 不影响铁律 4 的残余扫描）。
   */
  inject(body: string, anchors: readonly Anchor[]): string {
    if (anchors.length === 0) return body;
    const lines = anchors.map((a) => this.render(a));
    return `${body}\n\n${lines.join('\n')}`;
  }
}
