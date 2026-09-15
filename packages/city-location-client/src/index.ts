/**
 * @xcrossify/city-location-client — City Location Platform 消费方适配器（TASK_PACK P2-01）。
 *
 * 对外导出面：
 *   - `HttpCityLocationClient`：真实 HTTP 消费方（运行时 schema 校验 + 九类归一化失败
 *     + 超时 + 有界重试 + correlation id + 能力握手）；
 *   - `FakeCityLocationService`：测试 fake，与客户端同语义，供上层与 API 集成测试；
 *   - 契约类型、请求 schema/parse 函数、能力与新鲜度策略。
 *
 * 位置主数据/POI/行政区划/别名全部属于外部 City Location Platform，
 * 本包不做本地副本、不归一化、不推算。
 */

export * from './contract.js';
export * from './errors.js';
export * from './requests.js';
export * from './client.js';
export * from './fake.js';
