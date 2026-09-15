/**
 * 写冲突的有界重试（P0-03）—— L3 Pattern F 的落点。
 *
 * 只重试「安全的、瞬时的、幂等的」写冲突：
 *   - P2034 事务因写冲突/死锁失败（Postgres 40001 / 40P01 的 Prisma 映射）；
 *   - 唯一约束冲突（P2002）：单语句写路径自己就地重读胜出方，不在这里兜底；
 *     交互事务内冲突会中止整个事务（Postgres 25P02），只能整事务重放，
 *     由调用方用 retryUniqueViolation 显式开启（见 PrismaStore.supersede）。
 * 校验类 / 语义类错误（缺 evidence、自环、已被取代……）一律立即抛出：
 * 重试不会让它们变成成功，只会把确定性错误变成延迟很久的确定性错误。
 *
 * 有界：默认最多 5 次尝试，指数退避 + 抖动（避免同步重试再次撞车）。
 * 不用 resilience 框架 —— 争用只在极少数写路径上，本地小包装更可控。
 */

import { WriteConflictExhaustedError } from './store.js';

/** 默认最多尝试次数（含首次）。 */
export const MAX_WRITE_ATTEMPTS = 5;

/** 退避基数（毫秒）。第 n 次重试等待 base * 2^(n-1)，上限见 MAX_BACKOFF_MS。 */
export const WRITE_RETRY_BASE_DELAY_MS = 5;

const MAX_BACKOFF_MS = 80;

export interface WriteRetryOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  /**
   * 是否把唯一约束冲突也当作可重试冲突（默认否）。
   *
   * 单语句写路径（putCard / ensureSubject）自己就地重读胜出方，不需要在这里兜底；
   * 但**交互事务内**的唯一约束冲突会中止整个事务（Postgres 25P02：后续语句一律
   * 被拒），本地重读不可行 —— 只能整事务重放，因此 supersede 打开这个开关。
   */
  readonly retryUniqueViolation?: boolean;
}

/** Prisma 已知错误码：事务因写冲突或死锁失败。 */
const WRITE_CONFLICT_CODE = 'P2034';

/** 唯一约束冲突：Prisma 的 P2002 / Postgres 的 23505。 */
const UNIQUE_VIOLATION_CODES = ['P2002', '23505'];

/** 外键约束失败：Prisma 的 P2003 / Postgres 的 23503。 */
const FOREIGN_KEY_VIOLATION_CODES = ['P2003', '23503'];

/** Postgres 序列化失败/死锁的错误码与文案 —— 未经 Prisma 包装时也会出现。 */
const WRITE_CONFLICT_SQLSTATE = ['40001', '40P01'];
const WRITE_CONFLICT_HINTS = [
  'could not serialize access',
  'deadlock detected',
  'write conflict',
];

/** 错误对象上的 code 字段（可能是 Prisma 错误码或 Postgres SQLSTATE）。 */
function errorCode(err: unknown): string | null {
  if (err === null || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/**
 * 是否为唯一约束冲突（并发创建同一内容时另一个写已经胜出）。
 * 逐字段读取错误对象（不用 cast 当校验）：错误可能来自 Prisma 或 pg 驱动。
 */
export function isUniqueViolation(err: unknown): boolean {
  const code = errorCode(err);
  return code !== null && UNIQUE_VIOLATION_CODES.includes(code);
}

/**
 * 是否为外键约束失败（引用了不存在的行）。
 * 观测追加依赖外键判「内容是否存在」—— 不用先 count 再 insert：那之间有窗口，
 * 并发写入会让 check-then-insert 误判。让数据库的约束做唯一裁判。
 */
export function isForeignKeyViolation(err: unknown): boolean {
  const code = errorCode(err);
  return code !== null && FOREIGN_KEY_VIOLATION_CODES.includes(code);
}

/**
 * 是否为可重试的写冲突。
 * 逐字段读取错误对象（不用 cast 当校验）：错误可能来自 Prisma、pg 驱动或裸 Error。
 */
export function isWriteConflict(err: unknown): boolean {
  const code = errorCode(err);
  if (code !== null) {
    if (code === WRITE_CONFLICT_CODE) return true;
    if (WRITE_CONFLICT_SQLSTATE.includes(code)) return true;
  }
  if (err !== null && typeof err === 'object') {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string') {
      const lower = message.toLowerCase();
      return WRITE_CONFLICT_HINTS.some((hint) => lower.includes(hint));
    }
  }
  return false;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 第 attempt 次失败后的等待时长：指数退避 + 抖动，封顶 MAX_BACKOFF_MS。 */
function backoffMs(attempt: number, baseDelayMs: number): number {
  const exp = Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_BACKOFF_MS);
  return exp + Math.floor(Math.random() * baseDelayMs);
}

/**
 * 执行写操作，遇到可重试的写冲突时有界重试。
 *
 * op 必须幂等（或至少可安全重放）：重试会再执行一次；调用方负责让
 * 唯一约束/条件更新把重复执行收敛到同一结果。
 * 重试耗尽抛 WriteConflictExhaustedError（错误类型收口在 store.ts）。
 */
export async function withWriteRetry<T>(
  op: (attempt: number) => Promise<T>,
  opts: WriteRetryOptions = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? MAX_WRITE_ATTEMPTS;
  const baseDelayMs = opts.baseDelayMs ?? WRITE_RETRY_BASE_DELAY_MS;
  const retryUniqueViolation = opts.retryUniqueViolation ?? false;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await op(attempt);
    } catch (err) {
      const retryable = isWriteConflict(err) || (retryUniqueViolation && isUniqueViolation(err));
      if (!retryable) throw err;
      if (attempt >= maxAttempts) throw new WriteConflictExhaustedError(attempt, err);
      await sleep(backoffMs(attempt, baseDelayMs));
    }
  }
}

/** 幂等创建类操作的收敛循环上限（唯一约束冲突后重读胜出方）。 */
export const MAX_CREATE_RACE_ATTEMPTS = 5;
