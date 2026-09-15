/**
 * 开发期 fake 服务 —— 组合在契约 fake 之上的 YISHU 消费面。
 *
 * 生产组合必须走 createYishuClient（真实提供方地址），
 * 生产分支禁止回退本类（apps/api 生产模式在构造 Mock 之前 fail-fast）。
 * 名字保留 MockTranslationService 兼容既有消费方；新代码用 FakeYishuService。
 */

import { YishuClient } from './client.js';
import { FakeYishuTransport, type FakeCall, type FakeFault, type FakeYishuOptions } from './fake.js';

/** 不出网的占位基址：fake 只按路径路由。 */
const FAKE_BASE_URL = 'http://yishu.fake.invalid';

export class FakeYishuService extends YishuClient {
  /** 契约 fake 传输：故障注入与请求记录都在这里。 */
  readonly fake: FakeYishuTransport;

  constructor(options: FakeYishuOptions = {}) {
    const fake = new FakeYishuTransport(options);
    super({
      baseUrl: FAKE_BASE_URL,
      fetchImpl: fake.fetch,
      // 本进程内 fake：退避等待按毫秒级，避免测试被真实退避拖慢。
      retryBaseDelayMs: 1,
      maxRetryDelayMs: 1,
    });
    this.fake = fake;
  }

  /** 故障注入：服务方自报「数字完好」而实际不一致。 */
  get reportNumbersIntact(): boolean {
    return this.fake.reportNumbersIntact;
  }

  set reportNumbersIntact(value: boolean) {
    this.fake.reportNumbersIntact = value;
  }

  /** 故障注入：输出改写受保护实体。 */
  get tamperProtectedValues(): boolean {
    return this.fake.tamperProtectedValues;
  }

  set tamperProtectedValues(value: boolean) {
    this.fake.tamperProtectedValues = value;
  }

  /** 注入下一次请求的失败形状（状态码/错误码/超时/网络错误）。 */
  scriptFault(fault: FakeFault): void {
    this.fake.scriptFault(fault);
  }

  /** 已收到的请求，供契约断言。 */
  get calls(): readonly FakeCall[] {
    return this.fake.calls;
  }
}

/** @deprecated 名称兼容保留；新代码请用 FakeYishuService。 */
export class MockTranslationService extends FakeYishuService {}

export { FakeYishuTransport, type FakeCall, type FakeFault, type FakeYishuOptions };
