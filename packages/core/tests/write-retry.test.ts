import { describe, expect, it } from 'vitest';
import { Prisma } from '../src/store/generated/prisma/client.js';
import {
  MAX_WRITE_ATTEMPTS,
  isUniqueViolation,
  isWriteConflict,
  withWriteRetry,
} from '../src/store/retry.js';
import { WriteConflictExhaustedError } from '../src/index.js';

/**
 * P0-03 — 写冲突有界重试的策略测试。
 *
 * 这些用例锁定「重试什么、重试几次、什么时候放弃」：
 *   - 只重试瞬时写冲突（P2034 / SQLSTATE 40001 / 40P01 / 死锁与序列化失败文案）；
 *   - 唯一约束冲突默认不在这里兜底（单语句路径就地重读胜出方），
 *     事务路径显式开启（事务内冲突会中止整个事务，只能整事务重放）；
 *   - 校验/语义类错误立即抛出，不重试；
 *   - 次数有界，耗尽抛 WriteConflictExhaustedError。
 *
 * 真实数据库上的并发冲突由 store-contract.test.ts 的并发用例覆盖
 * （那里的主键撞车是真发生的，不是构造出来的）。
 */

/** Prisma 侧的真实错误对象：用生成的客户端构造，避免手搓 shape 与运行时不符。 */
function prismaError(code: string, message = 'transaction failed'): Error {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: '7.9.1',
    meta: {},
  });
}

describe('P0-03 写冲突重试策略', () => {
  it('可重试：P2034，以及未经 Prisma 包装的序列化失败 / 死锁', () => {
    expect(isWriteConflict(prismaError('P2034'))).toBe(true);
    expect(isWriteConflict({ code: '40001' })).toBe(true);
    expect(isWriteConflict({ code: '40P01' })).toBe(true);
    expect(isWriteConflict(new Error('could not serialize access due to concurrent update'))).toBe(
      true,
    );
    expect(isWriteConflict(new Error('deadlock detected'))).toBe(true);
  });

  it('不可重试：语义/校验类错误与非错误值', () => {
    expect(isWriteConflict(new Error('PRICE 类型必须携带 evidence'))).toBe(false);
    expect(isWriteConflict(null)).toBe(false);
    expect(isWriteConflict('boom')).toBe(false);
    // P2002 是并发创建的收敛信号：属唯一约束，不是写冲突
    expect(isWriteConflict(prismaError('P2002'))).toBe(false);
    expect(isUniqueViolation(prismaError('P2002'))).toBe(true);
    expect(isUniqueViolation({ code: '23505' })).toBe(true);
    expect(isUniqueViolation(prismaError('P2034'))).toBe(false);
  });

  it('瞬时冲突后成功：第 3 次尝试拿到结果', async () => {
    let calls = 0;
    const outcome = await withWriteRetry(async () => {
      calls += 1;
      if (calls < 3) throw prismaError('P2034', 'write conflict');
      return `ok-${calls}`;
    });
    expect(outcome).toBe('ok-3');
    expect(calls).toBe(3);
  });

  it('语义错误不重试：只调用一次就把错误抛给调用方', async () => {
    let calls = 0;
    const boom = new Error('铁律 10 违反：卡片引用了不存在的 Subject');
    await expect(
      withWriteRetry(async () => {
        calls += 1;
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(calls).toBe(1);
  });

  it('重试有界：持续冲突时尝试 MAX_WRITE_ATTEMPTS 次后抛 WriteConflictExhaustedError', async () => {
    let calls = 0;
    const conflict = prismaError('P2034', 'write conflict');
    await expect(
      withWriteRetry(async () => {
        calls += 1;
        throw conflict;
      }),
    ).rejects.toThrow(WriteConflictExhaustedError);
    expect(calls).toBe(MAX_WRITE_ATTEMPTS);
  });

  it('唯一约束默认不重试；显式开启后重试（事务内冲突只能整事务重放）', async () => {
    let calls = 0;
    const duplicate = prismaError('P2002', 'unique constraint failed');
    await expect(
      withWriteRetry(async () => {
        calls += 1;
        throw duplicate;
      }),
    ).rejects.toBe(duplicate);
    expect(calls).toBe(1);

    let retried = 0;
    const ok = await withWriteRetry(
      async () => {
        retried += 1;
        if (retried < 2) throw duplicate;
        return 'ok';
      },
      { retryUniqueViolation: true },
    );
    expect(ok).toBe('ok');
    expect(retried).toBe(2);
  });
});
