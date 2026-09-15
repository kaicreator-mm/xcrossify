/**
 * 「不安全」的品牌构造函数 —— 仅供 core 包内部（store / archive）与测试使用。
 *
 * 本文件刻意不经 index.ts 桶文件导出：外部包经 @xcrossify/core 拿不到这些函数，
 * 深相对导入（../core/src/types/unsafe-brand）则由 dependency-cruiser 规则
 * no-core-internals 拦截。伪造品牌 ID 会绕过 putCard 的 Subject 存在性校验，
 * 所以这个逃生舱口的可见性必须收窄到最小。
 */

import type { CaptureId, CardId, ObserverId, SceneId, SnapshotId, SubjectId } from './branded.js';

export const unsafeSubjectId = (s: string): SubjectId => s as SubjectId;
export const unsafeCardId = (s: string): CardId => s as CardId;
export const unsafeObserverId = (s: string): ObserverId => s as ObserverId;
export const unsafeSnapshotId = (s: string): SnapshotId => s as SnapshotId;
export const unsafeCaptureId = (s: string): CaptureId => s as CaptureId;
export const unsafeSceneId = (s: string): SceneId => s as SceneId;
