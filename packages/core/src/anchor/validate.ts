/**
 * T-102 锚点关系 — 冲突检测与锚点质量。
 *
 * 坐标解决「我在哪」，锚点解决「我到了没有」。
 *
 * 铁律 1：冲突检测是**质检报告，不是写入闸门** —— 返回冲突，不抛错。
 * 坐标错和锚点错都可能，系统判断不了是哪一个，只能标出来交给人。
 */

import type { SubjectId } from '../types/branded.js';
import {
  haversineMeters,
  type Coord,
} from '../derived/coordinate.js';
import type { AnchorRelation, Subject } from '../types/subject.js';

/** 各关系的合理距离上限（米）。超出即坐标或锚点至少一方有误。 */
export const RELATION_MAX_DISTANCE: Readonly<Record<AnchorRelation, number>> = {
  NEXT_TO: 50,
  OPPOSITE: 60,
  SAME_BUILDING: 30,
  BEHIND: 80,
  CORNER_OF: 100,
};

export interface AnchorConflict {
  readonly subjectId: SubjectId;
  readonly refSubjectId: SubjectId;
  readonly declaredRelation: AnchorRelation;
  readonly actualDistanceMeters: number;
  readonly expectedMaxMeters: number;
}

/** 写入校验错误（ensureSubject）：锚点指向不存在的 Subject（铁律 10 关联）。 */
export class UnknownAnchorTargetError extends Error {
  constructor(readonly refSubjectId: SubjectId) {
    super(`锚点指向不存在的 Subject：${refSubjectId}`);
    this.name = 'UnknownAnchorTargetError';
  }
}

/** 写入校验错误（ensureSubject）：锚点自引用。 */
export class SelfAnchorError extends Error {
  constructor(readonly subjectId: SubjectId) {
    super(`锚点不得自引用：${subjectId}`);
    this.name = 'SelfAnchorError';
  }
}

/** 从 Subject 的 attrs 中取锚点列表（非 MERCHANT 或无锚点返回空数组）。 */
export function anchorsOf(subject: Subject): readonly { refSubjectId: SubjectId; relation: AnchorRelation }[] {
  if (subject.attrs.kind !== 'MERCHANT') return [];
  return subject.attrs.anchors ?? [];
}

/**
 * 检测锚点与坐标的矛盾。坐标来自 T-108 的 effective。
 *
 * 这是质检报告不是写入闸门 —— 返回冲突，不抛错。
 * 任一方坐标缺失（effective 为 null）时静默跳过该锚点：
 * 缺数据不构成冲突（铁律 8：查不到不下结论）。
 */
export function detectAnchorConflicts(
  subjects: readonly Subject[],
  coords: ReadonlyMap<SubjectId, Coord>,
): readonly AnchorConflict[] {
  const out: AnchorConflict[] = [];
  for (const subject of subjects) {
    const ownCoord = coords.get(subject.id);
    if (!ownCoord) continue;
    for (const anchor of anchorsOf(subject)) {
      const refCoord = coords.get(anchor.refSubjectId);
      if (!refCoord) continue; // 对方无坐标：跳过，不猜
      const distance = haversineMeters(ownCoord, refCoord);
      const max = RELATION_MAX_DISTANCE[anchor.relation];
      if (distance > max) {
        out.push({
          subjectId: subject.id,
          refSubjectId: anchor.refSubjectId,
          declaredRelation: anchor.relation,
          actualDistanceMeters: distance,
          expectedMaxMeters: max,
        });
      }
    }
  }
  return out;
}

export interface AnchorQuality {
  readonly citedBy: number;
  readonly conflictCount: number;
  /** 引用多、冲突少则高。不为负。 */
  readonly score: number;
}

/**
 * 锚点质量：被多少条 Subject 引用、卷入多少冲突。
 *
 * conflictCount 统计该 Subject 作为任一方（引用方或被引用方）卷入的冲突 ——
 * 系统判断不了坐标错在哪一方，双方都降权，交给人复核。
 * 零引用返回 score 0，不抛错。
 */
export function computeAnchorQuality(
  subjectId: SubjectId,
  allSubjects: readonly Subject[],
  conflicts: readonly AnchorConflict[],
): AnchorQuality {
  let citedBy = 0;
  for (const subject of allSubjects) {
    for (const anchor of anchorsOf(subject)) {
      if (anchor.refSubjectId === subjectId) citedBy += 1;
    }
  }
  const conflictCount = conflicts.filter(
    (c) => c.subjectId === subjectId || c.refSubjectId === subjectId,
  ).length;
  return { citedBy, conflictCount, score: Math.max(0, citedBy - conflictCount) };
}
