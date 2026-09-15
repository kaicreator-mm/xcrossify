/**
 * 契约测试脚手架：把真实客户端接到 fixture transport 上（不触网、不退避等待）。
 */

import { HttpCityLocationClient, type CityLocationClientConfig } from '../src/index.js';
import { createFixtureTransport, type FixtureRoute, type FixtureTransport } from './fixtures/clp-contract-v1.js';

export interface Harness {
  readonly client: HttpCityLocationClient;
  readonly transport: FixtureTransport;
}

export function harness(
  routes: readonly FixtureRoute[],
  config: Partial<CityLocationClientConfig> = {},
): Harness {
  const transport = createFixtureTransport(routes);
  let seq = 0;
  const client = new HttpCityLocationClient({
    baseUrl: 'https://clp.example.test',
    fetch: transport.fetch,
    // 测试不真等退避：延迟通过 retryDelayMs 单测与 sleep spy 验证。
    sleep: async () => {},
    correlationIdFactory: () => `corr-${(seq += 1)}`,
    ...config,
  });
  return { client, transport };
}
