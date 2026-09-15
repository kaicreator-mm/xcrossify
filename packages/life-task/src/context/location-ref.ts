/**
 * 地点引用（LocationRef）—— 平台不持有地名主数据。
 *
 * AGENTS.md §5：canonical location/POI/address 归 City Location Platform。
 * 本平台的 LocationRef 只是「外部权威 ID + 展示标签」的引用，
 * 不含坐标、行政区划或任何本地归一化结果（P1-06 也只落 LocationRef 字符串）。
 * 权威判定一律回到提供方（P2-01 消费适配器）。
 */

import { type Infer, sObject, sOptional, sString } from '../validators/schema.js';

export const LOCATION_REF_SCHEMA = sObject({
  /** 权威提供方标识（如 'city-location'）。 */
  provider: sString({ maxLength: 64 }),
  /** 提供方内的稳定 ID —— 本平台唯一可依赖的地点身份。 */
  id: sString({ maxLength: 256 }),
  /** 展示用标签（用户语言下的地址文本），非权威，不作为匹配依据。 */
  label: sOptional(sString({ maxLength: 256 })),
});

export type LocationRef = Infer<typeof LOCATION_REF_SCHEMA>;
