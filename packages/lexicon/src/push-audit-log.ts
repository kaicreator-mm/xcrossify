/**
 * 推送审计日志 —— append-only。
 *
 * 记录「何时由谁把哪个 termId 推送到公共服务」。只增不改：
 * 没有 update，没有 delete，没有 clear。这是审批 → 推送链路的
 * 唯一留痕，被篡改的审计比没有审计更糟，所以不提供任何修改入口。
 */

export interface PushAuditEntry {
  readonly termId: string;
  readonly pushedBy: string;
  readonly pushedAt: Date;
  /** 推送载荷摘要（如 zh→my 词条指纹），便于事后核对服务侧状态。 */
  readonly payloadDigest: string | null;
}

export interface PushAuditInput {
  readonly termId: string;
  readonly pushedBy: string;
  readonly payloadDigest?: string;
  readonly pushedAt?: Date;
}

export class PushAuditLog {
  private readonly entries: PushAuditEntry[] = [];

  /** 追加一条推送记录。时间默认当前，可注入（测试与回放用）。 */
  append(input: PushAuditInput): PushAuditEntry {
    const entry: PushAuditEntry = {
      termId: input.termId,
      pushedBy: input.pushedBy,
      pushedAt: input.pushedAt ?? new Date(),
      payloadDigest: input.payloadDigest ?? null,
    };
    this.entries.push(entry);
    return entry;
  }

  /**
   * 全量记录。返回快照数组，调用方拿到的副本被改动不会影响日志本身。
   * 生产实现的只读查询（分页/按 termId 过滤）在 apps/api 侧落库时扩展。
   */
  all(): readonly PushAuditEntry[] {
    return [...this.entries];
  }

  byTerm(termId: string): readonly PushAuditEntry[] {
    return this.entries.filter((e) => e.termId === termId);
  }
}
