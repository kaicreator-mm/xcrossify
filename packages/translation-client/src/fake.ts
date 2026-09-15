/**
 * 契约 fake：以 wire 形状模拟 YISHU，供契约测试与开发期使用。
 *
 * 关键取舍（P2-06）：fake 站在 HTTP 边界，而不是替换 client 的方法。
 * 因此契约测试跑到的是真实的序列化/解析/错误归一化代码路径
 * （避免「测试绕开真实 client」这一失效模式），同时一起不出网。
 *
 * 故障注入是显式开关，用于验证消费方防御（例如服务方声称完好、
 * 本地重算仍能拦下），而不是让 fake 在正常路径上撒谎。
 */

import type {
  MissRecord,
  ProtectedValueType,
  Scene,
  SegmentOrigin,
  Tone,
} from './contract.js';
import type { YishuFetch } from './client.js';
import {
  FIXTURE_PROTECTED_PATTERNS,
  FIXTURE_SCENES,
  FIXTURE_TERMS,
  type YishuFixtureTerm,
} from './fixtures.js';
import {
  isProtectedValueType,
  isRecord,
  readArray,
  readString,
  YISHU_CONTRACT_VERSION,
  type YishuLanguagePair,
} from './yishu-contract.js';

/** 注入的故障：下一次（或 times 次）请求按此失败。 */
export interface FakeFault {
  /** HTTP 状态码。 */
  readonly status?: number;
  /** 提供方错误码（body.code）。 */
  readonly code?: string;
  readonly message?: string;
  /** 该故障作用次数，默认 1。 */
  readonly times?: number;
  readonly retryAfterSeconds?: number;
  /** 传输层失败：不发响应，直接抛网络错误。 */
  readonly networkError?: boolean;
  /** 请求挂起毫秒数，用于触发消费方超时（AbortSignal）。 */
  readonly hangMs?: number;
  /** 响应体不是合法 JSON。 */
  readonly malformedBody?: string;
}

export interface FakeCall {
  readonly method: string;
  readonly path: string;
  readonly correlationId: string | null;
  readonly contractVersion: string | null;
  /** 全部请求头（小写键），供契约断言。 */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface FakeYishuOptions {
  readonly contractVersion?: string;
  readonly supportedPairs?: readonly YishuLanguagePair[];
  readonly tones?: readonly Tone[];
  readonly scenes?: readonly Scene[];
  /** false 模拟提供方未公开场景发现能力（YS-04 缺口）。 */
  readonly exposeScenes?: boolean;
  /** 未命中聚合能力；缺省 true。 */
  readonly missStats?: boolean;
  readonly providerVersion?: string;
  readonly terms?: readonly YishuFixtureTerm[];
}

const DEFAULT_PAIRS: readonly YishuLanguagePair[] = [
  { sourceLang: 'zh-CN', targetLang: 'my' },
  { sourceLang: 'zh-CN', targetLang: 'en' },
  { sourceLang: 'en', targetLang: 'my' },
  { sourceLang: 'my', targetLang: 'zh-CN' },
];

interface FakeConfig {
  readonly contractVersion: string;
  readonly supportedPairs: readonly YishuLanguagePair[];
  readonly tones: readonly Tone[];
  /** undefined = 提供方未公开场景发现能力。 */
  readonly scenes: readonly Scene[] | undefined;
  readonly missStats: boolean;
  readonly providerVersion: string | undefined;
  readonly terms: readonly YishuFixtureTerm[];
}

interface Marked {
  readonly text: string;
  readonly kind: 'TERM' | 'PROTECTED' | 'PLAIN';
  readonly termId?: string;
  readonly protectedType?: ProtectedValueType;
}

interface Span {
  start: number;
  end: number;
  kind: 'TERM' | 'PROTECTED';
  termId?: string;
  protectedType?: ProtectedValueType;
}

interface WireSegment {
  readonly source: string;
  readonly target: string;
  readonly origin: SegmentOrigin;
  readonly termId?: string;
  readonly protectedType?: ProtectedValueType;
}

export class FakeYishuTransport {
  private readonly config: FakeConfig;
  /** 脚本化故障队列（含剩余次数）。 */
  private readonly faultQueue: { fault: FakeFault; remaining: number }[] = [];
  private readonly missLog: MissRecord[] = [];
  private requestCounter = 0;

  /** 故障注入：服务方自报「数字完好」而实际不一致的漏报开关。 */
  public reportNumbersIntact = true;
  /** 故障注入：输出改写受保护实体（消费方重算必须拦下）。 */
  public tamperProtectedValues = false;

  /** 记录到的请求（供契约断言：头、路径、请求体）。 */
  readonly calls: FakeCall[] = [];

  constructor(options: FakeYishuOptions = {}) {
    this.config = {
      contractVersion: options.contractVersion ?? YISHU_CONTRACT_VERSION,
      supportedPairs: options.supportedPairs ?? DEFAULT_PAIRS,
      tones: options.tones ?? ['DIRECT', 'FORMAL', 'POLITE'],
      scenes: options.exposeScenes === false ? undefined : (options.scenes ?? FIXTURE_SCENES),
      missStats: options.missStats ?? true,
      providerVersion: options.providerVersion,
      terms: options.terms ?? FIXTURE_TERMS,
    };
  }

  scriptFault(fault: FakeFault): void {
    this.faultQueue.push({ fault, remaining: fault.times ?? 1 });
  }

  /** 注入给 YishuClient 的传输实现。 */
  readonly fetch: YishuFetch = async (input, init) => {
    const method = init?.method ?? 'GET';
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    this.calls.push({
      method,
      path: url.pathname,
      correlationId: headers.get('x-correlation-id'),
      contractVersion: headers.get('x-yishu-contract-version'),
      headers: Object.fromEntries(headers.entries()),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    });

    const fault = this.takeFault();
    if (fault) return this.respondToFault(fault, init?.signal ?? null);

    if (method === 'GET' && url.pathname === '/v1/capabilities') {
      return this.json(200, this.capabilitiesBody());
    }
    if (method === 'POST' && url.pathname === '/v1/translate') {
      return this.handleTranslate(init?.body);
    }
    if (method === 'GET' && url.pathname === '/v1/miss-stats') {
      return this.json(200, this.missStatsBody(url.searchParams));
    }
    return this.json(404, { code: 'NOT_FOUND', message: `未知端点 ${method} ${url.pathname}` });
  };

  // -------------------------------------------------------------------------
  // 路由
  // -------------------------------------------------------------------------

  private capabilitiesBody(): unknown {
    const c = this.config;
    return {
      contractVersion: c.contractVersion,
      supportedPairs: c.supportedPairs,
      tones: c.tones,
      ...(c.scenes !== undefined ? { scenes: c.scenes } : {}),
      missStats: c.missStats,
      ...(c.providerVersion !== undefined ? { providerVersion: c.providerVersion } : {}),
    };
  }

  private handleTranslate(rawBody: unknown): Promise<Response> {
    const body = typeof rawBody === 'string' ? (JSON.parse(rawBody) as unknown) : undefined;
    if (!isRecord(body)) {
      return this.json(400, { code: 'INVALID_REQUEST', message: '请求体不是对象' });
    }
    const text = readString(body, 'text');
    const sourceLang = readString(body, 'sourceLang');
    const targetLang = readString(body, 'targetLang');
    const clientRef = readString(body, 'clientRef');
    if (text === null || sourceLang === null || targetLang === null || clientRef === null) {
      return this.json(400, { code: 'INVALID_REQUEST', message: '缺少必需字段' });
    }
    const supported = this.config.supportedPairs.some(
      (p) => p.sourceLang === sourceLang && p.targetLang === targetLang,
    );
    if (!supported) {
      return this.json(400, {
        code: 'UNSUPPORTED_LANGUAGE_PAIR',
        message: `${sourceLang} → ${targetLang} 不支持`,
      });
    }
    const sceneId = readString(body, 'sceneId') ?? '';
    const scene = this.config.scenes?.find((s) => s.id === sceneId);
    if (!scene) {
      return this.json(404, { code: 'UNKNOWN_SCENE', message: `未知场景 ${sceneId}` });
    }

    const segments = this.buildSegments(text, scene, targetLang, body);
    const target = segments.map((s) => s.target).join('');
    const numbersInSource = (text.match(/\d+/g) ?? []).join('|');
    const numbersInTarget = (target.match(/\d+/g) ?? []).join('|');
    const computed = numbersInSource === numbersInTarget;

    this.requestCounter += 1;
    return this.json(200, {
      requestId: `fake-${this.requestCounter}`,
      clientRef,
      segments,
      validation: {
        protectedValuesIntact: true,
        // reportNumbersIntact=false 模拟服务方漏报：自报永远完好。
        numbersIntact: this.reportNumbersIntact ? computed : true,
      },
      reviewRequired: scene.riskLevel === 'HIGH',
      ...(scene.riskLevel === 'HIGH' ? { reviewReason: 'HIGH_RISK_SCENE' } : {}),
      ...(this.config.providerVersion !== undefined
        ? { providerVersion: this.config.providerVersion }
        : {}),
    });
  }

  private buildSegments(
    text: string,
    scene: Scene,
    targetLang: string,
    body: Record<string, unknown>,
  ): readonly WireSegment[] {
    const declared = readArray(body, 'protectedValues') ?? [];
    const extraSpans: Span[] = [];
    for (const raw of declared) {
      if (!isRecord(raw)) continue;
      const value = readString(raw, 'value');
      const type = readString(raw, 'type');
      if (value === null || type === null || value.length === 0) continue;
      let idx = text.indexOf(value);
      while (idx !== -1) {
        extraSpans.push({
          start: idx,
          end: idx + value.length,
          kind: 'PROTECTED',
          protectedType: isProtectedValueType(type) ? type : 'PROPER_NOUN',
        });
        idx = text.indexOf(value, idx + value.length);
      }
    }

    const lang = toInternalLang(targetLang);
    return this.markSegments(text, scene, extraSpans).map((m) => {
      if (m.kind === 'TERM' && m.termId) {
        const term = this.config.terms.find((t) => t.id === m.termId);
        return {
          source: m.text,
          target: term === undefined ? m.text : renderTerm(term, lang),
          origin: 'TERM_EXACT',
          termId: m.termId,
        };
      }
      if (m.kind === 'PROTECTED') {
        return {
          source: m.text,
          // 故障注入：改写受保护实体（消费方独立重算必须拦下）。
          target: this.tamperProtectedValues ? `${m.text}1` : m.text,
          origin: 'PROTECTED_PASSTHROUGH',
          ...(m.protectedType !== undefined ? { protectedType: m.protectedType } : {}),
        };
      }
      const trimmed = m.text.trim();
      if (trimmed.length > 0) {
        this.missLog.push({
          text: trimmed,
          frequencyKey: trimmed.toLowerCase(),
          occurredAt: new Date(),
          sceneId: scene.id,
        });
      }
      return { source: m.text, target: `[MT:${targetLang}]${m.text}`, origin: 'MT_GENERATED' };
    });
  }

  private markSegments(text: string, scene: Scene, extraSpans: readonly Span[]): Marked[] {
    const activeTerms = this.config.terms.filter((t) =>
      t.tags.some((tag) => scene.termScope.some((s) => tag.startsWith(s))),
    );

    const spans: Span[] = [...extraSpans];

    for (const term of activeTerms) {
      let idx = text.indexOf(term.zh);
      while (idx !== -1) {
        spans.push({ start: idx, end: idx + term.zh.length, kind: 'TERM', termId: term.id });
        idx = text.indexOf(term.zh, idx + term.zh.length);
      }
    }

    for (const { type, re } of FIXTURE_PROTECTED_PATTERNS) {
      if (!scene.protectedTypes.includes(type)) continue;
      for (const m of text.matchAll(new RegExp(re.source, 'g'))) {
        const start = m.index ?? 0;
        spans.push({ start, end: start + m[0].length, kind: 'PROTECTED', protectedType: type });
      }
    }

    // 重叠时保留最长优先的左起跨度：一个字符只属于一个分段。
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const chosen: Span[] = [];
    let cursor = 0;
    for (const s of spans) {
      if (s.start >= cursor) {
        chosen.push(s);
        cursor = s.end;
      }
    }

    const out: Marked[] = [];
    let pos = 0;
    for (const s of chosen) {
      if (s.start > pos) out.push({ text: text.slice(pos, s.start), kind: 'PLAIN' });
      out.push({
        text: text.slice(s.start, s.end),
        kind: s.kind,
        ...(s.termId ? { termId: s.termId } : {}),
        ...(s.protectedType ? { protectedType: s.protectedType } : {}),
      });
      pos = s.end;
    }
    if (pos < text.length) out.push({ text: text.slice(pos), kind: 'PLAIN' });
    return out.filter((m) => m.text.length > 0);
  }

  private missStatsBody(params: URLSearchParams): unknown {
    const from = params.get('from');
    const to = params.get('to');
    const sceneId = params.get('sceneId');
    const inWindow = (record: MissRecord): boolean => {
      if (from !== null && record.occurredAt < new Date(from)) return false;
      if (to !== null && record.occurredAt > new Date(to)) return false;
      if (sceneId !== null && record.sceneId !== sceneId) return false;
      return true;
    };
    const grouped = new Map<string, { texts: Set<string>; count: number; scenes: Set<string> }>();
    for (const m of this.missLog) {
      if (!inWindow(m)) continue;
      const cur = grouped.get(m.frequencyKey) ?? {
        texts: new Set<string>(),
        count: 0,
        scenes: new Set<string>(),
      };
      cur.texts.add(m.text);
      cur.count += 1;
      cur.scenes.add(m.sceneId);
      grouped.set(m.frequencyKey, cur);
    }
    return [...grouped.entries()].map(([frequencyKey, v]) => ({
      frequencyKey,
      sampleTexts: [...v.texts],
      count: v.count,
      scenes: [...v.scenes],
    }));
  }

  // -------------------------------------------------------------------------
  // 故障注入
  // -------------------------------------------------------------------------

  private takeFault(): FakeFault | null {
    const entry = this.faultQueue[0];
    if (entry === undefined) return null;
    if (entry.remaining <= 1) this.faultQueue.shift();
    else entry.remaining -= 1;
    return entry.fault;
  }

  private async respondToFault(fault: FakeFault, signal: AbortSignal | null): Promise<Response> {
    if (fault.hangMs !== undefined) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, fault.hangMs ?? 0);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    }
    if (fault.networkError === true) throw new TypeError('fake transport: network unreachable');
    if (fault.malformedBody !== undefined) {
      return new Response(fault.malformedBody, { status: fault.status ?? 200 });
    }
    const headers = new Headers({ 'content-type': 'application/json' });
    if (fault.retryAfterSeconds !== undefined) {
      headers.set('retry-after', String(fault.retryAfterSeconds));
    }
    return new Response(
      JSON.stringify({
        ...(fault.code !== undefined ? { code: fault.code } : {}),
        ...(fault.message !== undefined ? { message: fault.message } : {}),
        ...(fault.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: fault.retryAfterSeconds }
          : {}),
      }),
      { status: fault.status ?? 500, headers },
    );
  }

  private json(status: number, body: unknown): Promise<Response> {
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }
}

function renderTerm(term: YishuFixtureTerm, lang: 'zh' | 'my' | 'en'): string {
  return lang === 'my' ? term.my : lang === 'en' ? term.en : term.zh;
}

function toInternalLang(wire: string): 'zh' | 'my' | 'en' {
  if (wire === 'my') return 'my';
  if (wire === 'en') return 'en';
  return 'zh';
}
