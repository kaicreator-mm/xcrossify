/**
 * @xcrossify/translation-client —— YISHU 消费方适配器（ACL）。
 *
 * 对外导出面分四层：
 *   - 消费方契约（contract.ts）：内部稳定类型，packages/translate / lexicon / apps/api 消费；
 *   - 消费方正确性资产：integrity.ts（铁律 6 独立重算）、deliverability.ts（交付闸门）；
 *   - 提供方边界：yishu-contract.ts（wire 契约）、client.ts（HTTP 适配器）、errors.ts（九类失败归一化）；
 *   - 测试/开发期 fake：fixtures.ts、fake.ts、mock.ts（生产组合禁止回退）。
 */

export * from './contract.js';
export * from './integrity.js';
export * from './deliverability.js';
export * from './errors.js';
export * from './yishu-contract.js';
export * from './yishu-parse.js';
export * from './client.js';
export * from './fixtures.js';
export * from './fake.js';
export * from './mock.js';
