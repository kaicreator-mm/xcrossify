/**
 * 消费方契约夹具（consumer-owned fixture，随契约版本号一同冻结）。
 *
 * 这些数据描述「提供方在契约版本 YISHU_CONTRACT_VERSION 下会回什么」，
 * 只用于契约测试与开发期 fake —— 它们不是本项目拥有的翻译主数据：
 *   - 生效场景主库、术语主库在 YISHU；
 *   - 生产组合只能经 createYishuClient 指向真实提供方（apps/api 生产分支
 *     拒绝回退 Mock）。
 *
 * 夹具刻意保留占位符流水线语义（术语命中、受保护实体原样透传、数字保真），
 * 让下游在开发期就撞上真实约束，而不是等到接真服务才发现。
 */

import type { ProtectedValueType, Scene } from './contract.js';

export interface YishuFixtureTerm {
  readonly id: string;
  readonly zh: string;
  readonly my: string;
  readonly en: string;
  readonly tags: readonly string[];
}

/** 极小的示例术语集（夹具，非主库）。 */
export const FIXTURE_TERMS: readonly YishuFixtureTerm[] = [
  { id: 'T0001', zh: '黑芝麻', my: 'နှမ်းနက်', en: 'black sesame', tags: ['category.agri'] },
  { id: 'T0002', zh: '提单', my: 'ကုန်တင်စာရွက်', en: 'bill of lading', tags: ['business.trade'] },
  { id: 'T0003', zh: '交货期', my: 'ပေးပို့ချိန်', en: 'delivery time', tags: ['business.trade'] },
  { id: 'T0004', zh: '报价', my: 'ဈေးနှုန်း', en: 'quotation', tags: ['business.trade'] },
  { id: 'T0005', zh: '海关', my: 'အကောက်ခွန်', en: 'customs', tags: ['policy.gov'] },
];

export const FIXTURE_PROTECTED_PATTERNS: readonly {
  type: ProtectedValueType;
  re: RegExp;
}[] = [
  { type: 'DATE', re: /\d{4}-\d{2}-\d{2}/g },
  { type: 'PERCENTAGE', re: /\d+(?:\.\d+)?%/g },
  { type: 'CURRENCY', re: /\d[\d,]*\s?(?:MMK|CNY|USD|THB|缅币|元|美元)/g },
  { type: 'UNIT', re: /\d+(?:\.\d+)?\s?(?:viss|kg|ton|吨|公斤|包|箱)/g },
  { type: 'NUMBER', re: /\d[\d,.]*/g },
];

/** 夹具场景描述符（对应 YS-04 能力发现端点里的 scenes）。 */
export const FIXTURE_SCENES: readonly Scene[] = [
  {
    id: 'market-inquiry',
    nameZh: '市场问价',
    domain: 'MARKET_INQUIRY',
    termScope: ['category.agri', 'business.trade', 'unit'],
    patternScope: ['inquiry'],
    defaultTone: 'POLITE',
    honorificLevel: 'PEER',
    protectedTypes: ['NUMBER', 'UNIT', 'CURRENCY'],
    riskLevel: 'LOW',
    forbiddenTopics: [],
    status: 'ACTIVE',
    version: 1,
  },
  {
    id: 'contract-review',
    nameZh: '合同条款',
    domain: 'CONTRACT',
    termScope: ['business.trade', 'policy.gov', 'legal'],
    patternScope: ['contract'],
    defaultTone: 'FORMAL',
    honorificLevel: 'PEER',
    protectedTypes: ['NUMBER', 'CURRENCY', 'DATE', 'PERCENTAGE', 'STANDARD_CODE'],
    riskLevel: 'HIGH',
    forbiddenTopics: [],
    status: 'ACTIVE',
    version: 1,
  },
  {
    id: 'daily-emergency',
    nameZh: '紧急求助',
    domain: 'EMERGENCY',
    termScope: ['daily.emergency'],
    patternScope: ['emergency'],
    defaultTone: 'DIRECT',
    honorificLevel: 'PEER',
    protectedTypes: ['CONTACT', 'NUMBER'],
    riskLevel: 'MEDIUM',
    forbiddenTopics: [],
    status: 'ACTIVE',
    version: 1,
  },
];
