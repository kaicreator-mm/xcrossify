/**
 * P4-04 — Web 服务端任务 API 消费层（apps/api 的唯一调用面）。
 *
 * 边界与失败语义（对齐 AGENTS.md §7 / 铁律 6）：
 *   - base URL 经环境变量 API_BASE_URL 注入；缺失/空白 → 不发起请求，
 *     调用方渲染「服务不可用」占位（确定性降级，不崩溃、不编造数据）；
 *   - 每次请求带超时（AbortSignal.timeout）；网络失败 / 非 JSON / 非任务域
 *     DTO 形状 → unavailable；404 是确定性业务语义（无任务包 / 无上下文），
 *     与「服务不可用」区分 —— 空状态渲染空态文案，绝不推断填充；
 *   - Web 不直连存储（铁律 7）：只经本模块的函数访问任务数据；
 *   - 响应只消费任务域 DTO（dto.ts 守卫），provider 字段即使出现也被丢弃。
 *
 * 仅供服务端组件 / Route Handler 使用；浏览器代码不得 import（base URL
 * 不下发到客户端）。
 */

import {
  isContextEnvelopeDto,
  isStepAssembleDto,
  isTaskPackSummaryDto,
  isUserContextDto,
  type StepAssembleDto,
  type TaskPackSummaryDto,
  type UserContextDto,
} from './dto';

/** 请求超时（毫秒）：任务 API 是本地服务面，超时按降级处理而非无限等待。 */
const REQUEST_TIMEOUT_MS = 5000;

/** 读取注入的 API 基址；缺失/空白返回 null（调用方确定性降级）。 */
export function readApiBaseUrl(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const raw = env['API_BASE_URL'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// 结果联合：ok / 确定性空态 / 不可用（含形状不符）三态，无隐式回退
// ---------------------------------------------------------------------------

export type TaskPackFetchResult =
  | { readonly kind: 'ok'; readonly summary: TaskPackSummaryDto }
  | { readonly kind: 'no-pack' }
  | { readonly kind: 'unavailable' };

export type ContextFetchResult =
  | { readonly kind: 'ok'; readonly context: UserContextDto }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unavailable' };

export type PackCreateResult =
  | { readonly kind: 'ok'; readonly summary: TaskPackSummaryDto; readonly changed: boolean }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'unavailable' };

export type StepAssembleResult =
  | { readonly kind: 'ok'; readonly body: StepAssembleDto }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'unavailable' };

interface RawResponse {
  readonly status: number;
  readonly body: unknown;
}

async function fetchJson(url: string, init: RequestInit | undefined): Promise<RawResponse | null> {
  try {
    // 不传 cache 选项：页面 force-dynamic 下 Next 的 fetch 默认 no-store；
    // Node/undici 的 RequestInit 也没有该字段，语义由调用方（服务端组件）保证。
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 任务域端点（P4-01/P4-02 冻结契约的只读 + 幂等消费）
// ---------------------------------------------------------------------------

/** 当前任务包视图：GET /api/task/packs/:userId（无包 404 → no-pack，不推断）。 */
export async function fetchCurrentTaskPack(baseUrl: string, userId: string): Promise<TaskPackFetchResult> {
  const raw = await fetchJson(`${baseUrl}/api/task/packs/${encodeURIComponent(userId)}`, undefined);
  if (raw === null) return { kind: 'unavailable' };
  if (raw.status === 404) return { kind: 'no-pack' };
  if (raw.status < 200 || raw.status >= 300) return { kind: 'unavailable' };
  return isTaskPackSummaryDto(raw.body) ? { kind: 'ok', summary: raw.body } : { kind: 'unavailable' };
}

/** 用户上下文：GET /api/task/context?userId=（不存在 404 → missing）。 */
export async function fetchUserContext(baseUrl: string, userId: string): Promise<ContextFetchResult> {
  const raw = await fetchJson(
    `${baseUrl}/api/task/context?userId=${encodeURIComponent(userId)}`,
    undefined,
  );
  if (raw === null) return { kind: 'unavailable' };
  if (raw.status === 404) return { kind: 'missing' };
  if (raw.status < 200 || raw.status >= 300) return { kind: 'unavailable' };
  return isContextEnvelopeDto(raw.body) ? { kind: 'ok', context: raw.body.context } : { kind: 'unavailable' };
}

/**
 * 建包（任务开始唯一边界入口的幂等消费）：POST /api/task/packs。
 * body 为 { userId, context }，context 原样透传既有 DTO（不在此编造字段）。
 * 4xx（INVALID_INPUT / DUPLICATE_ID 等）→ rejected；幂等重放 changed=false。
 */
export async function createTaskPack(
  baseUrl: string,
  userId: string,
  context: UserContextDto,
): Promise<PackCreateResult> {
  const raw = await fetchJson(`${baseUrl}/api/task/packs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId, context }),
  });
  if (raw === null) return { kind: 'unavailable' };
  if (raw.status === 400 || raw.status === 409) return { kind: 'rejected' };
  if (raw.status < 200 || raw.status >= 300) return { kind: 'unavailable' };
  if (!isTaskPackSummaryDto(raw.body)) return { kind: 'unavailable' };
  return { kind: 'ok', summary: raw.body, changed: raw.body.changed === true };
}

/**
 * 目的地步骤装配（P4-02）：POST .../steps/GET_TO_DESTINATION/assemble。
 * 只传任务级参数（packId + destinationQuery）；响应为任务域投影。
 * 4xx（INVALID_INPUT / STEP_NOT_FOUND 等）→ rejected；provider 失败（5xx）→ unavailable。
 */
export async function assembleDestinationStep(
  baseUrl: string,
  userId: string,
  packId: string,
  destinationQuery: string,
): Promise<StepAssembleResult> {
  const raw = await fetchJson(
    `${baseUrl}/api/task/packs/${encodeURIComponent(userId)}/steps/GET_TO_DESTINATION/assemble`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ packId, destinationQuery }),
    },
  );
  if (raw === null) return { kind: 'unavailable' };
  if (raw.status === 400 || raw.status === 404) return { kind: 'rejected' };
  if (raw.status < 200 || raw.status >= 300) return { kind: 'unavailable' };
  return isStepAssembleDto(raw.body) ? { kind: 'ok', body: raw.body } : { kind: 'unavailable' };
}
