/**
 * 观察者 ID 构造点。
 *
 * core 刻意不向外部包导出 unsafe* 品牌构造函数（见 core/src/index.ts 注释），
 * 但 FactCardDraft.observerId 必须有来源 —— 观察者身份由外部员工账号系统给出，
 * 本函数是 field-collect 内唯一的 ObserverId 构造点。集中在一处便于审计；
 * 它只做格式校验，不代表任何「已认证」语义，认证发生在 apps 接入层。
 */

import type { ObserverId } from '@xcrossify/core';

export function observerIdOf(raw: string): ObserverId {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error('observerId 不得为空 —— 每张卡片必须能回溯到具体采集人。');
  }
  return trimmed as ObserverId;
}
