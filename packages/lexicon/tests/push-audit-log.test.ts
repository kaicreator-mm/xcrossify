import { describe, expect, it } from 'vitest';
import { PushAuditLog } from '../src/index.js';

describe('推送审计日志', () => {
  it('append 记录 termId / pushedBy / 时间，默认取当前时间', () => {
    const log = new PushAuditLog();
    const e = log.append({ termId: 'T0001', pushedBy: 'staff-a', payloadDigest: 'sha:abc' });
    expect(e.termId).toBe('T0001');
    expect(e.pushedBy).toBe('staff-a');
    expect(e.pushedAt).toBeInstanceOf(Date);
    expect(e.payloadDigest).toBe('sha:abc');
    expect(log.all()).toHaveLength(1);
  });

  it('只增：重复推送同一 termId 是两条记录，不合并不覆盖', () => {
    const log = new PushAuditLog();
    log.append({ termId: 'T0001', pushedBy: 'staff-a', pushedAt: new Date('2026-08-01') });
    log.append({ termId: 'T0001', pushedBy: 'staff-b', pushedAt: new Date('2026-08-09') });
    expect(log.all()).toHaveLength(2);
    expect(log.byTerm('T0001')).toHaveLength(2);
    expect(log.byTerm('T9999')).toHaveLength(0);
  });

  it('接口面不含任何修改入口（无 update / delete / clear）', () => {
    const log = new PushAuditLog() as unknown as Record<string, unknown>;
    for (const key of ['update', 'delete', 'remove', 'clear', 'set']) {
      expect(log[key]).toBeUndefined();
    }
  });

  it('all() 返回快照：调用方改副本不影响日志', () => {
    const log = new PushAuditLog();
    log.append({ termId: 'T0001', pushedBy: 'staff-a' });
    const snapshot = log.all() as unknown[];
    snapshot.length = 0; // 调用方清空自己的副本
    expect(log.all()).toHaveLength(1);
  });
});
