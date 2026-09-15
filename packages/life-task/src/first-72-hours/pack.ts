/**
 * First72 任务包与计划推导（P3-01，HIGH）。
 *
 * 两件事：
 *   1. createFirst72TaskPack —— 五步任务包的确定性装配（全 TODO，顺序 1..5）；
 *   2. deriveFirst72Plan —— 用 UserContext 推导「这个用户打开任务包时看到什么」：
 *      每步的就绪度、哪些动作卡已经不需要做（前提已满足）、初始卡片（占位或已填充）。
 *
 * 为什么初始状态恒为 TODO（不给任何步骤预设 IN_PROGRESS/DONE）：
 *   - DONE 需要证据与用户的显式确认，上下文里没有证据，预设 DONE 就是编造进度；
 *   - IN_PROGRESS 表示「用户已经在做」，仅凭上下文推断会伪造用户行为。
 *   上下文的作用是「标记与排序」（哪些动作不需要做、这一步是否已具备条件），
 *   绝不改变步骤状态、也不阻断任务包（L3 P3-01 Failure handling：
 *   隐藏的可选步骤阻断整包 / 循环依赖都是必须避免的失败模式）。
 */

import { parseUserContext, type UserContext } from '../context/user-context.js';
import { summarizeTaskPack, parseTaskPack, type TaskPack } from '../task/pack.js';
import { createTaskStep, type TaskStep } from '../task/step.js';
import type { TaskStepState } from '../task/state.js';
import { type ParseResult, parseFail } from '../validators/schema.js';
import {
  FIRST72_PACK_ID,
  FIRST72_PACK_TITLE_KEY,
  FIRST72_PACK_VERSION,
  FIRST72_STEP_IDS,
  first72StepOrder,
  first72StepTitleKey,
  type First72PrerequisiteId,
  type First72PrerequisiteState,
  type First72StepId,
  type First72StepReadiness,
} from './ids.js';
import {
  deriveFirst72Prerequisites,
  first72StepReadiness,
  first72PrerequisiteState,
  type First72PrerequisiteReport,
} from './prerequisites.js';
import { first72StepDefinition } from './definition.js';
import {
  first72StepInitialCards,
  type First72ActionCardTemplate,
  type First72BoundActionCard,
} from './action-cards.js';

/** 定义期错误（编程错误，不是输入错误）：必须被测试或启动期断言立刻暴露。 */
export class First72DefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'First72DefinitionError';
  }
}

// ---------------------------------------------------------------------------
// 任务包装配
// ---------------------------------------------------------------------------

/** 五步任务包：顺序 1..5，全部 TODO，无阻塞理由。 */
export function createFirst72TaskPack(): TaskPack {
  const steps: TaskStep[] = FIRST72_STEP_IDS.map((stepId) => {
    const step = createTaskStep({
      id: stepId,
      packId: FIRST72_PACK_ID,
      order: first72StepOrder(stepId),
      titleKey: first72StepTitleKey(stepId),
    });
    if (!step.ok) {
      throw new First72DefinitionError(`First72 步骤 ${stepId} 定义不合法：${step.issues.join('；')}`);
    }
    return step.value;
  });
  const parsed = parseTaskPack({
    id: FIRST72_PACK_ID,
    version: FIRST72_PACK_VERSION,
    titleKey: FIRST72_PACK_TITLE_KEY,
    steps,
  });
  if (!parsed.ok) {
    throw new First72DefinitionError(`First72 任务包定义不合法：${parsed.issues.join('；')}`);
  }
  return parsed.value;
}

/** 边界入口（持久化 / HTTP 读回）：结构校验 + 包 ID 必须是 First72 + 五步齐备。 */
export function parseFirst72TaskPack(input: unknown): ParseResult<TaskPack> {
  const parsed = parseTaskPack(input);
  if (!parsed.ok) return parsed;
  if (parsed.value.id !== FIRST72_PACK_ID) {
    return parseFail(`任务包 ID 必须是 ${FIRST72_PACK_ID}，实际为 ${parsed.value.id}`);
  }
  const stepIds = parsed.value.steps.map((step) => step.id);
  const expected = [...FIRST72_STEP_IDS].sort();
  if (stepIds.length !== expected.length || [...stepIds].sort().some((id, index) => id !== expected[index])) {
    return parseFail(
      `First72 任务包必须恰好包含五步（${FIRST72_STEP_IDS.join(' → ')}），实际为 [${stepIds.join(', ')}]`,
    );
  }
  return parsed;
}

function packStepOrThrow(pack: TaskPack, stepId: First72StepId): TaskStep {
  const step = pack.steps.find((candidate) => candidate.id === stepId);
  if (step === undefined) {
    throw new First72DefinitionError(`任务包 ${pack.id} 缺少步骤 ${stepId}`);
  }
  return step;
}

// ---------------------------------------------------------------------------
// 计划推导
// ---------------------------------------------------------------------------

export interface First72PrerequisiteAssessment {
  readonly id: First72PrerequisiteId;
  readonly state: First72PrerequisiteState;
}

export interface First72StepPlan {
  readonly stepId: First72StepId;
  readonly order: number;
  readonly titleKey: string;
  readonly state: TaskStepState;
  /** 该步声明的前提及其当前状态（顺序即声明顺序）。 */
  readonly prerequisites: readonly First72PrerequisiteAssessment[];
  readonly readiness: First72StepReadiness;
  /** 初始动作卡（未填充槽位的仍是 PLACEHOLDER，占位永远不能当当前建议）。 */
  readonly cards: readonly First72BoundActionCard[];
  /** 一开始应展示的动作卡 ID。 */
  readonly offeredActionIds: readonly string[];
  /** 前提已满足、不再需要用户动作的卡片 ID（标记用，不改变步骤状态）。 */
  readonly satisfiedByContextActionIds: readonly string[];
}

export interface First72Plan {
  readonly pack: TaskPack;
  readonly prerequisites: First72PrerequisiteReport;
  readonly steps: readonly First72StepPlan[];
  /** 续做锚点：第一个非 DONE 的步骤（来自 summarizeTaskPack）。 */
  readonly currentStepId: string | null;
  readonly isComplete: boolean;
}

function buildStepPlan(
  stepId: First72StepId,
  pack: TaskPack,
  report: First72PrerequisiteReport,
  now: Date,
): First72StepPlan {
  const definition = first72StepDefinition(stepId);
  const step = packStepOrThrow(pack, stepId);
  const prerequisites: readonly First72PrerequisiteAssessment[] = definition.prerequisites.map((id) => ({
    id,
    state: first72PrerequisiteState(report, id),
  }));
  // 卡片的 satisfiedWhen 对照「全量前提报告」而不是本步声明子集：
  // 声明子集只驱动就绪度聚合（如 GET_CONNECTED 是入口步、不声明前提），
  // 而卡片的 satisfiedWhen 是上下文标记（GET_CONNECTED 的「去办卡」看 SIM_READY）。
  const satisfiedIds = new Set<First72PrerequisiteId>(report.satisfied);

  const built = first72StepInitialCards(stepId, { taskPackId: pack.id, now });
  if (!built.ok) {
    throw new First72DefinitionError(`步骤 ${stepId} 的初始动作卡不合法：${built.issues.join('；')}`);
  }
  const pairs = definition.cardTemplates.flatMap((template: First72ActionCardTemplate, index: number) => {
    const card = built.value[index];
    return card === undefined ? [] : [{ template, card }];
  });
  if (pairs.length !== definition.cardTemplates.length) {
    throw new First72DefinitionError(`步骤 ${stepId} 的动作卡装配数量与模板不一致`);
  }

  const isSatisfiedByContext = (template: First72ActionCardTemplate): boolean =>
    template.satisfiedWhen !== null && satisfiedIds.has(template.satisfiedWhen);

  return {
    stepId,
    order: definition.order,
    titleKey: definition.titleKey,
    state: step.state,
    prerequisites,
    readiness: first72StepReadiness(prerequisites.map((assessment) => assessment.state)),
    cards: built.value,
    offeredActionIds: pairs.filter((pair) => !isSatisfiedByContext(pair.template)).map((pair) => pair.template.id),
    satisfiedByContextActionIds: pairs
      .filter((pair) => isSatisfiedByContext(pair.template))
      .map((pair) => pair.template.id),
  };
}

/** 纯推导：同一 context + 同一 now 结果稳定。 */
export function deriveFirst72Plan(context: UserContext, options: { readonly now: Date }): First72Plan {
  const pack = createFirst72TaskPack();
  const prerequisites = deriveFirst72Prerequisites(context, options.now);
  const steps = FIRST72_STEP_IDS.map((stepId) => buildStepPlan(stepId, pack, prerequisites, options.now));
  const progress = summarizeTaskPack(pack);
  return {
    pack,
    prerequisites,
    steps,
    currentStepId: progress.currentStepId,
    isComplete: progress.isComplete,
  };
}

/**
 * 边界入口（任务开始 / 续做）：先按唯一入口解析上下文（隐私红线拒绝 + 类型校验），
 * 再做纯推导。非法输入确定性拒绝，不抛异常。
 */
export function createFirst72Plan(input: unknown, options: { readonly now: Date }): ParseResult<First72Plan> {
  const context = parseUserContext(input);
  if (!context.ok) return { ok: false, issues: context.issues };
  return { ok: true, value: deriveFirst72Plan(context.value, options) };
}
