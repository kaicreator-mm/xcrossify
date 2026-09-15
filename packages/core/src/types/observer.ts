/**
 * T-103 Observer 角色注册表。
 *
 * v0.3 遗留问题：`verifiedByRole` 需要 observer 角色信息，
 * 而 `ObserverId` 是不透明字符串 —— 这里补上数据来源。
 *
 * 未注册的 observerId 一律返回 UNKNOWN 而非抛错：
 * 查询路径不得因注册表缺数据而失败（铁律 8 的可用性延伸）。
 */

import type { ObserverId } from './branded.js';

export type ObserverRole = 'STAFF' | 'MERCHANT_CLAIMED' | 'DESK' | 'UNKNOWN';

export interface ObserverProfile {
  readonly id: ObserverId;
  readonly role: ObserverRole;
  readonly displayName: string;
  readonly active: boolean;
}

export interface ObserverRegistry {
  get(id: ObserverId): Promise<ObserverProfile | null>;
  /** 未注册返回 UNKNOWN，不抛错。 */
  roleOf(id: ObserverId): Promise<ObserverRole>;
}

/** 内存实现：单进程内生效；持久化是组合根的职责，接口保持稳定。 */
export class MemoryObserverRegistry implements ObserverRegistry {
  private readonly profiles = new Map<ObserverId, ObserverProfile>();

  register(profile: ObserverProfile): void {
    this.profiles.set(profile.id, profile);
  }

  async get(id: ObserverId): Promise<ObserverProfile | null> {
    return this.profiles.get(id) ?? null;
  }

  async roleOf(id: ObserverId): Promise<ObserverRole> {
    return this.profiles.get(id)?.role ?? 'UNKNOWN';
  }
}
