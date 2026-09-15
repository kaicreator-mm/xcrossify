import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  IllegalProcessingTransitionError,
  MemoryProcessingLedger,
  UnknownProcessingRecordError,
  canTransitionProcessing,
  isTerminalProcessingState,
  processingKeyOf,
  type ProcessingLedger,
  type ProcessingRecord,
} from '../src/index.js';
import { unsafeCardId, unsafeSnapshotId } from '../src/types/unsafe-brand.js';

/**
 * P0-01 — ProcessingLedger 契约测试套件。
 * 内存实现与生产实现（Prisma）都必须通过同一套断言
 * （与 store-contract.test.ts 同构：Prisma 侧由
 * prisma-processing-ledger.contract.test.ts 门控复用）。
 *
 * 契约核心：
 *   - 只有 STORED / SKIPPED 是终态成功；FAILED_TERMINAL 终态失败；
 *   - 非终态（RECEIVED / PROCESSING / FAILED_RETRYABLE）永远可以被恢复/重试；
 *   - 幂等键命中同一记录，重复 receive 不改写任何结论。
 *
 * 测试隔离（P0-03）：台账只有幂等键、没有 delete，真库上固定 fixture key 会让
 * 上一个用例的终态结论泄漏进下一个用例（终态短路 + attempts 累加）。
 * 每个用例用一段独立键前缀，跨用例、跨运行都不共享行；调用方可经
 * keyPrefix 传入本次运行的标记，便于跑完按前缀清理。
 */

const SNAP = unsafeSnapshotId('a'.repeat(64));
const CARD = unsafeCardId('b'.repeat(64));

export interface ProcessingLedgerSuiteOptions {
  /** 本次运行的键前缀（用于按前缀清理测试台账行）。 */
  readonly keyPrefix?: string;
}

export function runProcessingLedgerContractSuite(
  makeLedger: () => ProcessingLedger,
  opts: ProcessingLedgerSuiteOptions = {},
): void {
  const prefix = opts.keyPrefix ?? '';
  /** 每个用例一段新前缀：同一真库里用例之间不共享幂等键。 */
  const keyOf = (sourceId: string, rawHash: string): string =>
    processingKeyOf(`${prefix}${randomUUID().slice(0, 8)}:${sourceId}`, rawHash);

  function intent(key: string) {
    return { key, sourceId: 'src-1', rawHash: 'hash-1' };
  }

  describe('ProcessingLedger 契约（P0-01）', () => {
    it('receive 创建 RECEIVED 记录；重复 receive 幂等，不改写状态与计数', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');

      const first = await ledger.receive(intent(key));
      expect(first.state).toBe('RECEIVED');
      expect(first.attempts).toBe(0);
      expect(first.snapshotId).toBeNull();
      expect(first.cardId).toBeNull();

      // 重复到达（同 key）：意图登记幂等
      const again = await ledger.receive(intent(key));
      expect(again.state).toBe('RECEIVED');
      expect(again.attempts).toBe(0);
      expect(again.createdAt.getTime()).toBe(first.createdAt.getTime());
    });

    it('begin 认领：RECEIVED -> PROCESSING，attempts=1，回填 snapshotId', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));

      const claimed = await ledger.begin(key, { snapshotId: SNAP });
      expect(claimed).not.toBeNull();
      expect(claimed!.state).toBe('PROCESSING');
      expect(claimed!.attempts).toBe(1);
      expect(claimed!.snapshotId).toBe(SNAP);
    });

    it('崩溃恢复：begin 命中崩溃遗留的 PROCESSING 记录，attempts 递增', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));
      await ledger.begin(key, { snapshotId: SNAP });
      // 进程在此「崩溃」：记录停留在 PROCESSING，没有任何完成/失败登记

      const recovered = await ledger.begin(key, { snapshotId: SNAP });
      expect(recovered).not.toBeNull();
      expect(recovered!.state).toBe('PROCESSING');
      expect(recovered!.attempts).toBe(2);
    });

    it('completeStored -> STORED（终态成功），回填 cardId；此后 begin 返回 null', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));
      await ledger.begin(key, { snapshotId: SNAP });

      const done = await ledger.completeStored(key, CARD);
      expect(done.state).toBe('STORED');
      expect(done.cardId).toBe(CARD);
      expect(isTerminalProcessingState(done.state)).toBe(true);

      // 终态短路：重复到达不得再认领
      expect(await ledger.begin(key, { snapshotId: SNAP })).toBeNull();
    });

    it('completeSkipped -> SKIPPED（终态成功），回填原因；此后 begin 返回 null', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));
      await ledger.begin(key, { snapshotId: SNAP });

      const done = await ledger.completeSkipped(key, 'TIER_NOT_ALLOWED');
      expect(done.state).toBe('SKIPPED');
      expect(done.skipReason).toBe('TIER_NOT_ALLOWED');
      expect(await ledger.begin(key, { snapshotId: SNAP })).toBeNull();
    });

    it('failRetryable -> FAILED_RETRYABLE，保留失败信息；可重试认领', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));
      await ledger.begin(key, { snapshotId: SNAP });

      const failed = await ledger.failRetryable(key, {
        code: 'EXTRACTION_ERROR',
        message: 'LLM 调用超时',
      });
      expect(failed.state).toBe('FAILED_RETRYABLE');
      expect(failed.failure).toEqual({ code: 'EXTRACTION_ERROR', message: 'LLM 调用超时' });
      expect(isTerminalProcessingState(failed.state)).toBe(false);

      // 重试：FAILED_RETRYABLE -> PROCESSING
      const retried = await ledger.begin(key, { snapshotId: SNAP });
      expect(retried).not.toBeNull();
      expect(retried!.state).toBe('PROCESSING');
      expect(retried!.attempts).toBe(2);
    });

    it('RECEIVED 阶段的失败（如存档失败）可记 FAILED_RETRYABLE', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));

      const failed = await ledger.failRetryable(key, {
        code: 'ARCHIVE_ERROR',
        message: '数据库连接中断',
      });
      expect(failed.state).toBe('FAILED_RETRYABLE');
      // 随后可被重试认领
      expect(await ledger.begin(key, { snapshotId: SNAP })).not.toBeNull();
    });

    it('failTerminal -> FAILED_TERMINAL（终态失败）；begin 永不再放行', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));
      await ledger.begin(key, { snapshotId: SNAP });

      const failed = await ledger.failTerminal(key, {
        code: 'CARD_CONFLICT',
        message: '相同内容不同附件',
      });
      expect(failed.state).toBe('FAILED_TERMINAL');
      expect(isTerminalProcessingState(failed.state)).toBe(true);
      expect(await ledger.begin(key, { snapshotId: SNAP })).toBeNull();
    });

    it('重试成功路径完整走通：RECEIVED→PROCESSING→FAILED_RETRYABLE→PROCESSING→STORED', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));
      await ledger.begin(key, { snapshotId: SNAP });
      await ledger.failRetryable(key, { code: 'STORE_ERROR', message: '写入超时' });
      await ledger.begin(key, { snapshotId: SNAP });
      const done = await ledger.completeStored(key, CARD);

      expect(done.state).toBe('STORED');
      expect(done.attempts).toBe(2);
      expect(done.cardId).toBe(CARD);
    });

    it('非法迁移被拒绝：终态记录不得再 complete/fail（结论不可原地改写）', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));
      await ledger.begin(key, { snapshotId: SNAP });
      await ledger.completeStored(key, CARD);

      await expect(ledger.completeStored(key, CARD)).rejects.toThrow(
        IllegalProcessingTransitionError,
      );
      await expect(ledger.completeSkipped(key, 'NO_DATE')).rejects.toThrow(
        IllegalProcessingTransitionError,
      );
      await expect(
        ledger.failRetryable(key, { code: 'X', message: 'x' }),
      ).rejects.toThrow(IllegalProcessingTransitionError);
    });

    it('未 receive 的记录不得 begin/complete/fail', async () => {
      const ledger = makeLedger();
      const key = keyOf('ghost', 'none');
      await expect(ledger.begin(key, { snapshotId: SNAP })).rejects.toThrow(
        UnknownProcessingRecordError,
      );
      await expect(ledger.completeStored(key, CARD)).rejects.toThrow(
        UnknownProcessingRecordError,
      );
      await expect(
        ledger.failRetryable(key, { code: 'X', message: 'x' }),
      ).rejects.toThrow(UnknownProcessingRecordError);
    });

    it('receive 不得改写已有结论（终态记录的 receive 是纯查询）', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));
      await ledger.begin(key, { snapshotId: SNAP });
      await ledger.completeStored(key, CARD);

      const again = await ledger.receive(intent(key));
      expect(again.state).toBe('STORED');
      expect(again.cardId).toBe(CARD);
      expect(again.attempts).toBe(1);
    });

    it('并发结论只有一个落地：后到者被拒，先落地的终态不被覆盖（P0-03）', async () => {
      const ledger = makeLedger();
      const key = keyOf('src-1', 'hash-1');
      await ledger.receive(intent(key));
      await ledger.begin(key, { snapshotId: SNAP });

      const settled = await Promise.allSettled([
        ledger.completeStored(key, CARD),
        ledger.failTerminal(key, { code: 'CARD_CONFLICT', message: '并发落结论' }),
      ]);
      const won = settled.filter((r) => r.status === 'fulfilled');
      const lost = settled.filter((r) => r.status === 'rejected');
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      // 后到者不是「静默覆盖」：它拿到的是确定性迁移错误
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        IllegalProcessingTransitionError,
      );

      const final = await ledger.get(key);
      expect(final!.state).toBe(won[0]!.value.state);
      expect(final!.state).toBe('STORED');
      // 终态封死：结论不可原地改写
      expect(await ledger.begin(key, { snapshotId: SNAP })).toBeNull();
    });
  });
}

// 迁移表自身的不变量（纯函数，不经存储）
describe('ProcessingState 迁移表', () => {
  it('六个状态齐备，终态无出边，可重试失败永远有回到 PROCESSING 的边', () => {
    expect(canTransitionProcessing('RECEIVED', 'PROCESSING')).toBe(true);
    expect(canTransitionProcessing('PROCESSING', 'STORED')).toBe(true);
    expect(canTransitionProcessing('PROCESSING', 'SKIPPED')).toBe(true);
    expect(canTransitionProcessing('PROCESSING', 'FAILED_RETRYABLE')).toBe(true);
    expect(canTransitionProcessing('PROCESSING', 'FAILED_TERMINAL')).toBe(true);
    expect(canTransitionProcessing('FAILED_RETRYABLE', 'PROCESSING')).toBe(true);
    // 终态封闭
    expect(canTransitionProcessing('STORED', 'PROCESSING')).toBe(false);
    expect(canTransitionProcessing('SKIPPED', 'PROCESSING')).toBe(false);
    expect(canTransitionProcessing('FAILED_TERMINAL', 'PROCESSING')).toBe(false);
    // 失败不可伪装成成功
    expect(canTransitionProcessing('FAILED_RETRYABLE', 'STORED')).toBe(false);
    expect(canTransitionProcessing('FAILED_RETRYABLE', 'SKIPPED')).toBe(false);
  });

  it('processingKeyOf 是幂等键的唯一生成处：同输入同键', () => {
    expect(processingKeyOf('a', 'h')).toBe('a|h');
    expect(processingKeyOf('a', 'h')).toBe(processingKeyOf('a', 'h'));
    expect(processingKeyOf('a', 'h')).not.toBe(processingKeyOf('a', 'h2'));
    expect(processingKeyOf('a', 'h')).not.toBe(processingKeyOf('b', 'h'));
  });
});

runProcessingLedgerContractSuite(() => new MemoryProcessingLedger());

// 类型锚点：套件签名以 ProcessingLedger 接口为准
void ((r: ProcessingRecord) => r);
