/**
 * CardProposer — Propose 层契约（铁律 1）。
 *
 * LLM 唯一允许出现的位置：把中文转写文本变成候选卡片草稿。
 * 本模块不含任何真实模型调用，实现由调用方注入。
 *
 * 注意类型设计：草稿里的 provenance 字段只能是 TrustedProvenance
 * （core 的类型层强制），LLM 无法写死字符串 'OBSERVED' ——
 * 它必须经 observeFresh() / deriveProvenance() 产生品牌值，
 * 而是否允许 observeFresh() 由 ReportedDowngrader 在管线中
 * 依据转写文本的确定性判定结果决定。
 */

import type { FactCardDraft, SnapshotId } from '@xcrossify/core';

export interface CardProposer {
  propose(input: {
    /** 中文转写文本（已存档语音的中间产物）。 */
    readonly transcriptZh: string;
    /** 原始语音存档 ID，供草稿 evidence 引用。 */
    readonly audioSnapshotId: SnapshotId;
  }): Promise<readonly FactCardDraft[]>;
}
