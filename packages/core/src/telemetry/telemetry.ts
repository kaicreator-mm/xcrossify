/**
 * 埋点 —— P0-07 起拆成两条通道，本文件是总览与统一出口。
 *
 *   1. 去标识产品分析（analytics.ts · ProductAnalytics）
 *      聚合安全事件：没有用户原文、没有稳定客户端身份，事件之间
 *      无法串成个体轨迹。契约之外的键一律被白名单校验拒收。
 *
 *   2. 受限操作审计（audit.ts · OperationalAudit）
 *      原始文本与关联 ID 的唯一合法去处：每条事件显式 retentionDays
 *      （缺失即拒收、不得超过 sink 上限），读取必须出示
 *      AuditAccessGrant（角色 + 用途），越权抛 AuditAccessDenied。
 *
 * 以下日志不补记，过了就没了（各归其通道）：
 *   - 所有查询的命中/未命中与渠道            → 产品分析 QUERY
 *   - 未命中查询原文                         → MissLog（aggregate.ts，日粒度）
 *   - 翻译请求的场景 · 命中率 · 是否转人工    → 产品分析 TRANSLATION
 *   - 翻译原文 · clientRef                  → 操作审计 TRANSLATION_REQUEST
 *   - 所有「无记录」事件及用户后续动作        → 产品分析 NO_RECORD
 *   - 内容页访问                            → 产品分析 CONTENT_VIEW
 *   - 监测跳过的源站/URL/排障细节            → 操作审计 MONITOR_SKIP
 *
 * 各模块只做 record()，落库/转发由组合根（apps/api）注入的实现决定。
 * 敏感凭据（password/OTP/支付/护照/政务账号）在两条通道都没有字段位，
 * 结构性排除，不靠内容扫描。
 */

export * from './analytics.js';
export * from './audit.js';
