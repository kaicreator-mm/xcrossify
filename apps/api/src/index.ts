/**
 * apps/api — Hono 组合根。
 *
 * 这是唯一把各模块组装成可运行服务的地方（P0-06 / L3 Pattern）：
 *   - 显式环境模式 NODE_ENV = development | test | production；
 *   - MemoryStore / MemoryArchive 只在无 DATABASE_URL 的 test/dev 构造；
 *   - production 缺少必需配置（DATABASE_URL / 公共服务地址）一律启动失败
 *     （CompositionError，先于 serve 抛出，错误信息可操作）；
 *   - 真实消费方适配器（P2-02 YISHU / P2-03 CrawlKit）：公共服务 URL 在场即构造
 *     真实实现，绝不静默回退 Mock；认证经 TRANSLATION_AUTH_HEADER / CRAWLER_AUTH_HEADER
 *     可选注入（EXT-YISHU 认证方案未定稿前的最小契约）；
 *   - boot 阶段对真实适配器做能力握手（capabilities()，CK-05 / YS-05），失败拒绝
 *     启动并给出 EXT-* 提示；本地开发可显式跳过（SKIP_PROVIDER_CAPABILITY_CHECK），
 *     生产设置该开关视为配置错误；
 *   - test/dev 无外部 URL 时仍用 Mock*（既有语义）；test 模式一律 Mock
 *     （测试必须确定、不打外部网络）。
 *
 * P0-07 两条通道在组合根各有一处注入点：
 *   - analytics 是去标识产品分析（无原文/无客户端身份，白名单结构性排除）；
 *   - audit 是受限操作审计（原文/关联 ID 的唯一去处，显式保留期 + 授权读取）。
 *   审计与存储共用 DATABASE_URL 判定：配了库注入 PrismaAuditLog，test/dev 无库
 *   注入内存实现；组合根不提供「静默 Null 审计」这条路径。
 *
 * HTTP 边界校验（P0-05 / L3 Pattern A）：每个路由的 param/query/json 一律
 * 经运行时 schema（src/schemas.ts）校验后才进入业务代码；校验失败返回
 * 确定性的 400 VALIDATION_ERROR；畸形 JSON 由 onError 归一成同一形状。
 * 路由内不存在 `ctx.req.json<T>()`。
 *
 * 测试组合注入（P0-08）：导出 createApp(comp)，用例经 app.fetch 走全链路，
 * 不依赖模块级单例状态。
 *
 * 任务域端点（P4-01）：/api/task/* 是 @xcrossify/life-task 冻结契约（UserContext、
 * TaskPack/步骤状态转移表、TaskRepository 端口）的薄适配层 —— 校验权威在
 * 仓储入口（隐私红线扫描 → 形状 → 不变量），边界只扫红线 + 校验 envelope 键；
 * 仓储确定性拒绝码映射固定 HTTP 状态（见任务域段落注释）。
 *
 * 任务级步骤装配（P4-02）：POST /api/task/packs/:userId/steps/:stepId/assemble
 * 把「用户上下文 + 已存证据 + provider 适配器」装配成该步的任务域投影
 * （语言中性 key、LocationRef、警告 messageKey+severity、证据四态），Web 拿到
 * 即可渲染，无需再调 provider。装配逻辑在 src/task-assemble.ts（映射层）：
 *   - provider 适配器（CLP / YISHU / CrawlKit）经 Composition 注入，端点请求
 *     不出现 provider 专有参数（YISHU 场景经能力发现只读取得）；
 *   - provider 失败 → 归一化异常（provider-errors.ts 九类 → HTTP 确定性映射），
 *     provider 原始错误体不透传；响应经白名单投影，无 provider 泄漏字段；
 *   - 装配只读仓储、不产生状态转移；无跨远程调用的数据库事务。
 * City Location（EXT-CLP）注入位与 CLP 能力握手随本任务进入组合根：
 * 生产 CITY_LOCATION_SERVICE_URL 缺失即启动失败（绝不静默回退 fake）。
 */

import { Hono, type Context } from 'hono';
import { validator } from 'hono/validator';
import { HTTPException } from 'hono/http-exception';
import { serve } from '@hono/node-server';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  MemoryArchive,
  MemoryOperationalAudit,
  MemoryProductAnalytics,
  MemoryStore,
  PrismaClient,
  PrismaStore,
  QueryLayer,
  isNoRecord,
  runPublishGate,
  type Archive,
  type OperationalAudit,
  type Store,
} from '@xcrossify/core';
import {
  CrawlKitClient,
  HttpCrawlKitTransport,
  MockCrawlerService,
  type CrawlerService,
} from '@xcrossify/crawler-client';
import {
  createCityLocationClient,
  FakeCityLocationService,
  type CityLocationService,
} from '@xcrossify/city-location-client';
import {
  MockTranslationService,
  TranslationRejectedError,
  assertDeliverable,
  createYishuClient,
  verifyIntegrity,
  type TranslationService,
  type YishuClient,
} from '@xcrossify/translation-client';
import {
  InvalidTaskKeyError,
  MemoryTaskRepository,
  PrismaTaskRepository,
  createFirst72Plan,
  orderedSteps,
  prohibitedFieldIssues,
  scanProhibitedFields,
  summarizeTaskPack,
  toUserContextDto,
  type PackTransitionRejectionCode,
  type TaskPack,
  type TaskRepoRejectionCode,
  type TaskRepository,
} from '@xcrossify/life-task';
import { asProviderFailure, providerFailureResponse } from './provider-errors.js';
import { assembleFirst72Step, type SituationFeed } from './task-assemble.js';
import {
  PublishDraftSchema,
  SeriesQuerySchema,
  SubjectParamSchema,
  TaskContextQuerySchema,
  TaskCorrectionListQuerySchema,
  TaskCorrectionParamSchema,
  TaskCorrectionResolveBodySchema,
  TaskEvidenceBodySchema,
  TaskEvidenceQuerySchema,
  TaskHelpRequestCreateSchema,
  TaskHelpRequestListQuerySchema,
  TaskPackCreateSchema,
  TaskRecordParamSchema,
  TaskReminderListQuerySchema,
  TaskStepAssembleBodySchema,
  TaskStepParamSchema,
  TaskStepTransitionBodySchema,
  TaskUserParamSchema,
  TelemetryKindParamSchema,
  TranslateBodySchema,
} from './schemas.js';
import { sRaw, type Schema } from './http-schema.js';

// ---------------------------------------------------------------------------
// 环境模式与组合失败（P0-06）
// ---------------------------------------------------------------------------

export type CompositionMode = 'development' | 'test' | 'production';

/** 可注入的环境视图（测试传字面量，不碰 process.env）。 */
export type Env = Record<string, string | undefined>;

/** 组合失败：配置缺失/非法、生产模式无法满足依赖。信息必须可操作。 */
export class CompositionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompositionError';
  }
}

/** 显式环境模式。缺省 development；未知值是配置错误，立即失败。 */
function readMode(env: Env): CompositionMode {
  const raw = env['NODE_ENV'] ?? 'development';
  switch (raw) {
    case 'development':
      return 'development';
    case 'test':
      return 'test';
    case 'production':
      return 'production';
    default:
      throw new CompositionError(
        `NODE_ENV="${raw}" 不是受支持的模式。合法值：development | test | production。` +
          `请修正启动环境后重启（如 NODE_ENV=production pnpm --filter @xcrossify/api start）。`,
      );
  }
}

interface RequiredConfig {
  readonly name: string;
  readonly purpose: string;
  readonly ext: string;
}

/** 生产模式必需配置 —— 一次性列出全部缺失项，运维改一遍即可启动。 */
const PRODUCTION_REQUIRED: readonly RequiredConfig[] = [
  { name: 'DATABASE_URL', purpose: '持久化存储（Prisma/PostgreSQL）', ext: '内部基础设施' },
  { name: 'CRAWLER_SERVICE_URL', purpose: '爬虫公共服务地址（CrawlKit）', ext: 'EXT-CRAWLKIT' },
  { name: 'TRANSLATION_SERVICE_URL', purpose: '翻译公共服务地址（YISHU）', ext: 'EXT-YISHU' },
  { name: 'CITY_LOCATION_SERVICE_URL', purpose: '城市位置公共服务地址（City Location Platform）', ext: 'EXT-CLP' },
];

function assertProductionConfig(env: Env): void {
  const missing = PRODUCTION_REQUIRED.filter((c) => !env[c.name]);
  if (missing.length === 0) return;
  throw new CompositionError(
    [
      '生产模式缺少必需配置，拒绝启动（fail-fast，不静默降级）：',
      ...missing.map((c) => `  - ${c.name} — ${c.purpose}；外部系统：${c.ext}`),
      '请设置以上环境变量后重启。开发/测试模式可显式省略（NODE_ENV=development|test）。',
    ].join('\n'),
  );
}

// ---------------------------------------------------------------------------
// 提供方适配器注入（P2-02 / P2-03）：认证头注入与能力握手
// ---------------------------------------------------------------------------

/** HTTP 头名字 token（RFC 9110 tchar）—— 环境变量注入的头名守门校验。 */
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * 认证头注入 —— EXT-YISHU / EXT-CRAWLKIT 认证方案定稿前的最小契约：
 *   - 未设置 / 空串 → {}（认证可选，由部署侧决定，适配器不猜机制）；
 *   - "Header-Name: value" → 按指定头注入（按首个冒号分隔，值可含冒号）；
 *   - 裸值（无冒号）→ 作为 Authorization 头注入（Bearer token 等最常见形态）。
 * 非法头名 / 空值是配置错误：CompositionError，点名环境变量，不猜、不静默丢弃。
 */
export function parseAuthHeader(
  raw: string | undefined,
  envName: 'TRANSLATION_AUTH_HEADER' | 'CRAWLER_AUTH_HEADER',
): Readonly<Record<string, string>> {
  if (raw === undefined || raw.trim() === '') return {};
  const separator = raw.indexOf(':');
  if (separator === -1) return { authorization: raw.trim() };
  const name = raw.slice(0, separator).trim();
  const value = raw.slice(separator + 1).trim();
  if (!HEADER_NAME_PATTERN.test(name) || value === '') {
    throw new CompositionError(
      `环境变量 ${envName} 格式非法：应为 "Header-Name: value"（值可含冒号），` +
        '或省略冒号注入 Authorization 头；头名必须是合法 HTTP token 且值非空。',
    );
  }
  return { [name.toLowerCase()]: value };
}

/** 能力握手跳过开关：仅 test/dev 本地开发逃生门；生产设置即配置错误（见 compose）。 */
function isCapabilityCheckSkipped(env: Env): boolean {
  const raw = env['SKIP_PROVIDER_CAPABILITY_CHECK'];
  return raw === '1' || raw?.toLowerCase() === 'true';
}

/** CrawlKit 能力握手：capabilities() 内含契约版本/能力声明检查（CK-05）。 */
async function crawlKitHandshake(client: CrawlKitClient, endpoint: string): Promise<string | null> {
  const result = await client.capabilities();
  if (result.ok) return null;
  return (
    `CrawlKit 能力握手失败 [${result.error.code}]` +
    `（correlationId=${result.error.correlationId}）：${result.error.message}。` +
    `请确认 CRAWLER_SERVICE_URL=${endpoint} 指向契约兼容的 CrawlKit 实例（外部系统 EXT-CRAWLKIT）。`
  );
}

/** YISHU 能力握手：capabilities() 内含契约版本白名单检查（YS-05 / YS-06）。 */
async function yishuHandshake(client: YishuClient, endpoint: string): Promise<string | null> {
  try {
    await client.capabilities();
    return null;
  } catch (err: unknown) {
    const failure = asProviderFailure(err);
    const detail =
      failure !== null
        ? `[${failure.kind}]（correlationId=${failure.correlationId}）${failure.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    return (
      `YISHU 能力握手失败 ${detail}。` +
      `请确认 TRANSLATION_SERVICE_URL=${endpoint} 指向契约兼容的 YISHU 实例（外部系统 EXT-YISHU）。`
    );
  }
}

/** City Location 能力握手：handshake() 内含契约版本/状态/能力声明检查（CLP-06）。 */
async function cityLocationHandshake(
  client: CityLocationService,
  endpoint: string,
): Promise<string | null> {
  const result = await client.handshake();
  if (result.ok) return null;
  return (
    `City Location 能力握手失败 [${result.error.code}]` +
    `（correlationId=${result.error.correlationId}）：${result.error.message}。` +
    `请确认 CITY_LOCATION_SERVICE_URL=${endpoint} 指向契约兼容的 City Location 实例（外部系统 EXT-CLP）。`
  );
}

/** SITUATION_FEED_URLS（逗号分隔的抓取源 URL）→ CURRENT_SITUATION 的喂给源注入位。 */
export function parseSituationFeeds(raw: string | undefined): readonly SituationFeed[] {
  if (raw === undefined || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((url) => url.trim())
    .filter((url) => url.length > 0)
    .map((url) => ({ url }));
}

// ---------------------------------------------------------------------------
// 组合根：按模式选择实现
// ---------------------------------------------------------------------------

export interface Composition {
  readonly mode: CompositionMode;
  store: Store;
  archive: Archive;
  analytics: MemoryProductAnalytics;
  /**
   * P0-07 受限操作审计通道：与 store/archive 同一 DATABASE_URL 判定 ——
   * 配了库就是 PrismaAuditLog（受限原文/关联 ID 只落 operational_audit_events），
   * 否则 test/dev 用内存实现。组合根不构造 NullOperationalAudit：
   * 「没注入」只允许是测试显式选择，不允许是运行期默认。
   */
  audit: OperationalAudit;
  query: QueryLayer;
  crawler: CrawlerService;
  translation: TranslationService;
  /**
   * P4-02 City Location 注入位（EXT-CLP）—— 任务级步骤装配（/assemble）的
   * 地点解析依赖。生产由 CITY_LOCATION_SERVICE_URL 构造真实客户端（缺失即
   * 启动失败，绝不静默回退）；development 缺省用 FakeCityLocationService
   * （本地零配置可跑，与 CrawlKit/YISHU 的 dev Mock 语义一致）；test 一律 fake。
   */
  readonly cityLocation: CityLocationService;
  /**
   * P4-02 CURRENT_SITUATION 的已登记抓取源（SITUATION_FEED_URLS，逗号分隔）。
   * 是组合配置而非 Web 输入：装配层只按这里列出的源调用 CrawlKit；缺省为空
   * = 当前状况步骤以零条目状态装配（无证据不是错误，不编造抓取）。
   */
  readonly situationFeeds: readonly SituationFeed[];
  /**
   * P4-01 任务仓储注入位 —— 任务持久化的唯一调用面（@xcrossify/life-task TaskRepository）。
   * 与 store/archive/audit 同一 DATABASE_URL 判定：配了库接线 PrismaTaskRepository
   * （客户端由组合根构造注入，本包不建连接），test/dev 无库注入 MemoryTaskRepository
   * （真实端口实现，不是 Null/mock 壳）。测试经 Composition 覆盖注入替身；
   * 生产组合绝不出现内存实现（no silent mock 约定不变）。
   */
  tasks: TaskRepository;
  /**
   * 能力握手（P2-02 / P2-03）：boot 阶段 await 一次 —— 对每个真实适配器调用
   * capabilities()，校验契约版本与能力声明；任一失败抛 CompositionError
   * （含 EXT-* 与跳过开关提示）。Mock 组合为 no-op；test/dev 可显式跳过
   * （SKIP_PROVIDER_CAPABILITY_CHECK=1|true），生产禁止跳过。
   */
  readonly verifyProviderCapabilities: () => Promise<void>;
  /** 释放持久化资源（Prisma 连接）；内存实现为 no-op。测试收尾与停机用。 */
  readonly close: () => Promise<void>;
}

export function compose(env: Env = process.env): Composition {
  const mode = readMode(env);

  if (mode === 'production') {
    assertProductionConfig(env);
    if (isCapabilityCheckSkipped(env)) {
      // 跳过开关只是本地开发的逃生门；把它带进生产 = 配置错误，宁可拒绝启动。
      throw new CompositionError(
        '生产模式禁止设置 SKIP_PROVIDER_CAPABILITY_CHECK：提供方能力握手是生产启动的' +
          '强制门（EXT-CRAWLKIT / EXT-YISHU）。如需排查请在本机用 development 模式复现。',
      );
    }
  }

  const analytics = new MemoryProductAnalytics();

  let store: Store;
  let archive: Archive;
  let audit: OperationalAudit;
  let tasks: TaskRepository;
  let close: () => Promise<void> = async () => {};
  const databaseUrl = env['DATABASE_URL'];
  if (databaseUrl) {
    const prisma = new PrismaStore({ databaseUrl });
    store = prisma;
    archive = prisma.archive;
    audit = prisma.audit;
    // P4-01：任务仓储与 store 同库不同客户端 —— PrismaStore 不外借内部 client，
    // 组合根按既定接线约定（life-task task/index.ts）另构造一个客户端注入
    // PrismaTaskRepository；连接仍是惰性的，close 一并释放。
    const taskClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    tasks = new PrismaTaskRepository(taskClient);
    close = async () => {
      await prisma.disconnect();
      await taskClient.$disconnect();
    };
  } else {
    // 仅 test/dev：显式省略 DATABASE_URL 时使用内存实现。
    // 审计通道同样是「真实实现」（内存 sink），不是 NullOperationalAudit。
    store = new MemoryStore();
    archive = new MemoryArchive();
    audit = new MemoryOperationalAudit();
    tasks = new MemoryTaskRepository();
  }

  // -------------------------------------------------------------------------
  // 公共服务适配器（P2-02 / P2-03）：URL 在场即接真实实现，绝不静默回退 Mock。
  //   - production：URL 由 assertProductionConfig 保证在场；
  //   - development：URL 可选 —— 在场接真实适配器，缺省用 Mock（本地零配置可跑）；
  //   - test：一律 Mock —— 测试必须确定、绝不打外部网络（既有语义）。
  // -------------------------------------------------------------------------

  const crawlerEndpoint = mode === 'test' ? undefined : env['CRAWLER_SERVICE_URL'];
  const translationEndpoint = mode === 'test' ? undefined : env['TRANSLATION_SERVICE_URL'];
  const cityLocationEndpoint = mode === 'test' ? undefined : env['CITY_LOCATION_SERVICE_URL'];

  let crawler: CrawlerService;
  let translation: TranslationService;
  let cityLocation: CityLocationService;
  /** 每个真实适配器一个握手检查：返回 null = 通过，返回字符串 = 可操作的失败描述。 */
  const handshakes: Array<() => Promise<string | null>> = [];

  if (crawlerEndpoint !== undefined) {
    const client = new CrawlKitClient({
      transport: new HttpCrawlKitTransport({
        baseUrl: crawlerEndpoint,
        headers: parseAuthHeader(env['CRAWLER_AUTH_HEADER'], 'CRAWLER_AUTH_HEADER'),
      }),
    });
    crawler = client;
    handshakes.push(() => crawlKitHandshake(client, crawlerEndpoint));
  } else {
    crawler = new MockCrawlerService();
  }

  if (translationEndpoint !== undefined) {
    const client = createYishuClient({
      baseUrl: translationEndpoint,
      headers: parseAuthHeader(env['TRANSLATION_AUTH_HEADER'], 'TRANSLATION_AUTH_HEADER'),
    });
    translation = client;
    handshakes.push(() => yishuHandshake(client, translationEndpoint));
  } else {
    translation = new MockTranslationService();
  }

  if (cityLocationEndpoint !== undefined) {
    const client = createCityLocationClient({ baseUrl: cityLocationEndpoint });
    cityLocation = client;
    handshakes.push(() => cityLocationHandshake(client, cityLocationEndpoint));
  } else {
    // test 一律 fake；development 显式省略时用 fake（本地零配置可跑）。
    // 生产到场性由 PRODUCTION_REQUIRED 保证 —— 绝无生产静默回退 fake 的路径。
    cityLocation = new FakeCityLocationService();
  }

  const verifyProviderCapabilities =
    handshakes.length === 0 || isCapabilityCheckSkipped(env)
      ? async (): Promise<void> => {}
      : async (): Promise<void> => {
          const outcomes = await Promise.all(handshakes.map((check) => check()));
          const problems = outcomes.filter((p): p is string => p !== null);
          if (problems.length === 0) return;
          throw new CompositionError(
            [
              '提供方能力握手失败，拒绝启动（fail-fast，不静默降级）：',
              ...problems.map((p) => `  - ${p}`),
              '请确认提供方服务可用且契约版本兼容后重启；' +
                '本地开发可设 SKIP_PROVIDER_CAPABILITY_CHECK=1 跳过握手。',
            ].join('\n'),
          );
        };

  return {
    mode,
    store,
    archive,
    analytics,
    audit,
    query: new QueryLayer(store, undefined, analytics),
    crawler,
    translation,
    cityLocation,
    situationFeeds: parseSituationFeeds(env['SITUATION_FEED_URLS']),
    tasks,
    verifyProviderCapabilities,
    close,
  };
}

// ---------------------------------------------------------------------------
// app 工厂（P0-08）：组合完全注入，无模块级单例状态
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 边界校验中间件：schema（src/schemas.ts）是运行时与类型两层的事实来源。
// 校验失败 → 确定性 400；成功 → 解析后的值进入 ctx.req.valid(target)。
// ---------------------------------------------------------------------------

function boundary<T>(target: 'param' | 'query' | 'json', schema: Schema<T>) {
  return validator(target, (value, ctx) => {
    const result = schema.parse(value);
    if (!result.ok) {
      return ctx.json({ error: 'VALIDATION_ERROR', details: [...result.issues] }, 400);
    }
    return result.value;
  });
}

export function createApp(comp: Composition): Hono {
  const app = new Hono();

  // 全局错误出口（P0-05 failure handling / P0-08）：任何失败路径都有
  // 确定性的 JSON 形状，不泄漏堆栈；畸形 JSON 与 schema 失败同形。
  app.onError((err, ctx) => {
    if (err instanceof TranslationRejectedError) {
      // 上游译文未通过本项目侧独立重算：不编造兜底结果，拒绝交付。
      return ctx.json({ error: 'INTEGRITY_FAILURE', message: err.message }, 502);
    }
    // 提供方失败（YISHU / CrawlKit 真实适配器）：按 kind 映射确定性 HTTP 语义，
    // 响应体机器可读（error kind + correlationId），不含堆栈（provider-errors.ts）。
    const providerFailure = asProviderFailure(err);
    if (providerFailure !== null) return providerFailureResponse(ctx, providerFailure);
    if (err instanceof InvalidTaskKeyError) {
      // P4-01：键形状错误（自由文本当键用）是调用方编码错误 —— 确定性 400，
      // 不落 500（HTTP 边界的 param/query schema 已拦大部分，这里是纵深兜底）。
      return ctx.json({ error: 'INVALID_TASK_KEY', message: err.message }, 400);
    }
    if (err instanceof HTTPException) {
      // hono 4.13：HTTPException 暴露 status 字段（无 getStatus 方法）。
      const status = err.status;
      return ctx.json(
        status < 500
          ? { error: 'VALIDATION_ERROR', details: [err.message] }
          : { error: 'INTERNAL_ERROR', details: [err.message] },
        status,
      );
    }
    return ctx.json({ error: 'INTERNAL_ERROR' }, 500);
  });

  // -------------------------------------------------------------------------
  // 查询（铁律 8：查不到返回 NoRecord，不推断填充）
  // -------------------------------------------------------------------------

  app.get('/api/subjects/:id/current', boundary('param', SubjectParamSchema), async (ctx) => {
    const { id } = ctx.req.valid('param');
    const result = await comp.query.current(id);
    if (isNoRecord(result)) {
      return ctx.json(
        { kind: 'NO_RECORD', reason: result.reason, lastKnownObservedAt: result.lastKnownObservedAt },
        200,
      );
    }
    return ctx.json({
      kind: 'HIT',
      card: result.card,
      freshness: result.freshness,
      needsReviewBadge: result.needsReviewBadge,
    });
  });

  app.get(
    '/api/subjects/:id/series',
    boundary('param', SubjectParamSchema),
    boundary('query', SeriesQuerySchema),
    async (ctx) => {
      const { id } = ctx.req.valid('param');
      const range = ctx.req.valid('query');
      const result = await comp.query.series(id, { from: range.from, to: range.to });
      if (isNoRecord(result)) return ctx.json(result, 200);
      return ctx.json(result);
    },
  );

  // -------------------------------------------------------------------------
  // 翻译编排（铁律 6：交付前独立重算）
  // -------------------------------------------------------------------------

  app.post('/api/translate', boundary('json', TranslateBodySchema), async (ctx) => {
    const body = ctx.req.valid('json');
    const scene = await comp.translation.getScene(body.sceneId);
    if (!scene) return ctx.json({ error: `未知场景：${body.sceneId}` }, 400);

    const req = { ...body };
    const res = await comp.translation.translate(req);
    verifyIntegrity(req, res); // 铁律 6：服务方自报不算数，本项目侧重算
    const gate = assertDeliverable(res, scene);

    comp.analytics.record({
      kind: 'TRANSLATION',
      sceneId: body.sceneId,
      hitRate: res.coverage.hitRate,
      handedToHuman: !gate.deliverable,
    });

    if (!gate.deliverable) {
      return ctx.json({ deliverable: false, reason: gate.reason, reviewQueue: true }, 202);
    }
    return ctx.json({ deliverable: true, segments: res.segments, coverage: res.coverage });
  });

  // -------------------------------------------------------------------------
  // 发布闸门（铁律 4：数字必须来自卡片槽位）
  // -------------------------------------------------------------------------

  app.post('/api/publish/gate', boundary('json', PublishDraftSchema), async (ctx) => {
    const draft = ctx.req.valid('json');
    const result = runPublishGate(draft);
    if (!result.ok) return ctx.json({ ok: false, failures: result.failures }, 422);
    return ctx.json({ ok: true });
  });

  // -------------------------------------------------------------------------
  // 埋点查询（内部）
  // -------------------------------------------------------------------------

  app.get('/api/telemetry/:kind', boundary('param', TelemetryKindParamSchema), (ctx) => {
    const { kind } = ctx.req.valid('param');
    return ctx.json(comp.analytics.byKind(kind));
  });

  // -------------------------------------------------------------------------
  // 任务域（P4-01 Task/Context API）
  //
  // 端点是 @xcrossify/life-task 冻结契约的薄适配层：
  //   - 校验权威在仓储入口（port.ts 的 parse*：隐私红线键名扫描 → 形状 → 不变量，
  //     拒绝返回确定性结果码），HTTP 边界不做第二套内容校验、不提前剥除字段；
  //   - taskJsonBoundary 只做两件事：整个 body 先过隐私红线扫描（命中 → 400
  //     INVALID_INPUT，不经任何仓储/DB），再校验 envelope 键（userId/packId 等）；
  //   - 仓储确定性拒绝码 → HTTP 状态映射固定：INVALID_INPUT→400、NOT_FOUND→404、
  //     DUPLICATE_ID/ALREADY_SETTLED/ILLEGAL_STATUS→409；步骤转移拒绝码沿用
  //     P1-03 冻结词汇原样透传（UNKNOWN_STATE 等 → 400，ILLEGAL_TRANSITION → 409，
  //     STEP_NOT_FOUND → 404）；
  //   - 语言中性：任务包/步骤/证据只透传 titleKey/labelKey 等 key，不内嵌译文。
  // -------------------------------------------------------------------------

  /** 仓储结果码 → HTTP 状态（P4-01 确定性映射，task-api.test.ts 锁定）。 */
  const REPO_REJECTION_STATUS: Record<TaskRepoRejectionCode, 400 | 404 | 409> = {
    INVALID_INPUT: 400,
    DUPLICATE_ID: 409,
    NOT_FOUND: 404,
    ALREADY_SETTLED: 409,
    ILLEGAL_STATUS: 409,
  };

  /** 步骤转移拒绝码 → HTTP 状态：不存在 → 404；与已落地状态冲突 → 409；输入不合约 → 400。 */
  const STEP_TRANSITION_REJECTION_STATUS: Record<PackTransitionRejectionCode, 400 | 404 | 409> = {
    STEP_NOT_FOUND: 404,
    UNKNOWN_STATE: 400,
    ILLEGAL_TRANSITION: 409,
    BLOCKING_REASON_REQUIRED: 400,
    BLOCKING_REASON_NOT_ALLOWED: 400,
    INVALID_BLOCKING_REASON: 400,
  };

  const repoRejection = (
    ctx: Context,
    result: { readonly code: TaskRepoRejectionCode; readonly issues: readonly string[] },
  ): Response => ctx.json({ error: result.code, issues: [...result.issues] }, REPO_REJECTION_STATUS[result.code]);

  const transitionRejection = (
    ctx: Context,
    result: { readonly code: PackTransitionRejectionCode; readonly reason: string },
  ): Response =>
    ctx.json({ error: result.code, reason: result.reason }, STEP_TRANSITION_REJECTION_STATUS[result.code]);

  /**
   * 任务域 JSON 边界：先对整个 body 做隐私红线键名扫描（password/otp/卡号/证件等，
   * 命中即确定性 400 INVALID_INPUT —— 拒绝而非剥除，且发生在任何仓储/DB 之前），
   * 再跑 envelope schema（只校验键，内容性字段经 sRaw 原样透传给仓储入口）。
   * 畸形 JSON 仍由 hono validator 抛 HTTPException → onError 归一成 VALIDATION_ERROR。
   */
  const taskJsonBoundary = <T>(schema: Schema<T>) =>
    validator('json', (value, ctx) => {
      const issues = prohibitedFieldIssues(scanProhibitedFields(value));
      if (issues.length > 0) {
        return ctx.json({ error: 'INVALID_INPUT', issues: [...issues] }, 400);
      }
      const result = schema.parse(value);
      if (!result.ok) {
        return ctx.json({ error: 'VALIDATION_ERROR', details: [...result.issues] }, 400);
      }
      return result.value;
    });

  /** 任务包视图：步骤按 order 排序（持久化读回不保证顺序，展示统一走 orderedSteps）。 */
  const packView = (pack: TaskPack) => ({ ...pack, steps: orderedSteps(pack) });

  // -- 用户上下文：GET/PUT /api/task/context?userId= ---------------------------

  app.get('/api/task/context', boundary('query', TaskContextQuerySchema), async (ctx) => {
    const { userId } = ctx.req.valid('query');
    const context = await comp.tasks.getUserContext(userId);
    if (context === null) {
      return ctx.json({ error: 'NOT_FOUND', issues: [`用户上下文不存在：${userId}`] }, 404);
    }
    return ctx.json({ context: toUserContextDto(context) });
  });

  app.put(
    '/api/task/context',
    boundary('query', TaskContextQuerySchema),
    taskJsonBoundary(sRaw()),
    async (ctx) => {
      const { userId } = ctx.req.valid('query');
      const body = ctx.req.valid('json');
      // 整行替换；红线/形状/域校验全部在仓储入口（parseUserContextDto）确定性拒绝。
      const result = await comp.tasks.putUserContext(userId, body);
      if (!result.ok) return repoRejection(ctx, result);
      return ctx.json({ context: toUserContextDto(result.value) });
    },
  );

  // -- 任务包：创建（context + 五步 First72 装配）与当前包视图 ------------------

  app.post('/api/task/packs', taskJsonBoundary(TaskPackCreateSchema), async (ctx) => {
    const { userId, context } = ctx.req.valid('json');
    // 任务开始唯一边界入口（P3-01）：隐私红线拒绝 + 域校验 + 五步装配，非法确定性拒绝。
    const plan = createFirst72Plan(context, { now: new Date() });
    if (!plan.ok) {
      return ctx.json({ error: 'INVALID_INPUT', issues: [...plan.issues] }, 400);
    }
    const result = await comp.tasks.createTaskPack(userId, plan.value.pack);
    if (!result.ok) return repoRejection(ctx, result);
    // changed=false = 幂等重放（同一内容已存在）→ 200；首次创建 → 201。
    return ctx.json(
      { pack: packView(result.value), progress: summarizeTaskPack(result.value), changed: result.changed },
      result.changed ? 201 : 200,
    );
  });

  app.get('/api/task/packs/:userId', boundary('param', TaskUserParamSchema), async (ctx) => {
    const { userId } = ctx.req.valid('param');
    const packs = await comp.tasks.listTaskPacks(userId);
    // listTaskPacks 按创建时间升序 —— 最后一个即当前任务包；没有包不推断填充。
    const current = packs.at(-1);
    if (current === undefined) {
      return ctx.json({ error: 'NOT_FOUND', issues: [`用户 ${userId} 还没有任务包`] }, 404);
    }
    return ctx.json({ pack: packView(current), progress: summarizeTaskPack(current) });
  });

  // -- 步骤状态转移（规则唯一来源 = task/state.ts 转移表，拒绝码原样透传）--------

  app.post(
    '/api/task/packs/:userId/steps/:stepId/transition',
    boundary('param', TaskStepParamSchema),
    taskJsonBoundary(TaskStepTransitionBodySchema),
    async (ctx) => {
      const { userId, stepId } = ctx.req.valid('param');
      const { packId, state, blockedReason } = ctx.req.valid('json');
      const result = await comp.tasks.transitionTaskStep(userId, packId, stepId, state, blockedReason);
      if (!result.ok) return transitionRejection(ctx, result);
      return ctx.json({ step: result.step, changed: result.changed });
    },
  );

  // -- 任务证据引用：整组替换 / 读取（证据本体仍在 core 存档，这里只有引用）------

  app.put(
    '/api/task/packs/:userId/steps/:stepId/evidence',
    boundary('param', TaskStepParamSchema),
    taskJsonBoundary(TaskEvidenceBodySchema),
    async (ctx) => {
      const { userId, stepId } = ctx.req.valid('param');
      const { packId, evidence } = ctx.req.valid('json');
      const result = await comp.tasks.putStepEvidence(userId, packId, stepId, evidence);
      if (!result.ok) return repoRejection(ctx, result);
      return ctx.json({ evidence: result.value, changed: result.changed });
    },
  );

  app.get(
    '/api/task/packs/:userId/steps/:stepId/evidence',
    boundary('param', TaskStepParamSchema),
    boundary('query', TaskEvidenceQuerySchema),
    async (ctx) => {
      const { userId, stepId } = ctx.req.valid('param');
      const { packId } = ctx.req.valid('query');
      const evidence = await comp.tasks.getStepEvidence(userId, packId, stepId);
      return ctx.json({ evidence });
    },
  );

  // -- 步骤装配（P4-02）：任务级投影，provider 适配器经 Composition 注入 --------
  //
  // 输入只有任务级参数（packId + 步骤特定的目的地检索词/话术意图）与已存证据；
  // provider 专有参数不出现在端点契约里（YISHU 场景经能力发现只读取得，
  // CrawlKit 喂给源来自组合根配置）。装配是只读投影：不改步骤状态、不写证据。
  //   - 确定性拒绝：NOT_FOUND / STEP_NOT_FOUND → 404；INVALID_INPUT → 400；
  //   - provider 失败：归一化异常 → onError 的既有确定性映射（PROVIDER_FAILURE
  //     + kind），provider 原始错误体不透传给 Web；
  //   - 响应为任务域 DTO（task-assemble.ts 白名单投影），无 provider 泄漏字段。

  app.post(
    '/api/task/packs/:userId/steps/:stepId/assemble',
    boundary('param', TaskStepParamSchema),
    taskJsonBoundary(TaskStepAssembleBodySchema),
    async (ctx) => {
      const { userId, stepId } = ctx.req.valid('param');
      const body = ctx.req.valid('json');
      const outcome = await assembleFirst72Step(
        {
          tasks: comp.tasks,
          cityLocation: comp.cityLocation,
          translation: comp.translation,
          crawler: comp.crawler,
          situationFeeds: comp.situationFeeds,
        },
        { userId, stepId, body },
      );
      if (!outcome.ok) {
        const failure = outcome.failure;
        if (failure.kind === 'NOT_FOUND') {
          return ctx.json({ error: 'NOT_FOUND', issues: [...failure.issues] }, 404);
        }
        if (failure.kind === 'STEP_NOT_FOUND') {
          return ctx.json({ error: 'STEP_NOT_FOUND', reason: failure.reason }, 404);
        }
        return ctx.json({ error: 'INVALID_INPUT', issues: [...failure.issues] }, 400);
      }
      return ctx.json(outcome.body);
    },
  );

  // -- 纠错：append-only 记录 + 一次性复核（并发安全路径在仓储实现内）------------

  app.post(
    '/api/task/packs/:userId/corrections',
    boundary('param', TaskUserParamSchema),
    taskJsonBoundary(sRaw()),
    async (ctx) => {
      const { userId } = ctx.req.valid('param');
      const body = ctx.req.valid('json');
      const result = await comp.tasks.addTaskCorrection(userId, body);
      if (!result.ok) return repoRejection(ctx, result);
      return ctx.json({ correction: result.value, changed: result.changed }, result.changed ? 201 : 200);
    },
  );

  app.get(
    '/api/task/packs/:userId/corrections',
    boundary('param', TaskUserParamSchema),
    boundary('query', TaskCorrectionListQuerySchema),
    async (ctx) => {
      const { userId } = ctx.req.valid('param');
      const { status } = ctx.req.valid('query');
      const corrections = await comp.tasks.listTaskCorrections(userId, { status });
      return ctx.json({ corrections });
    },
  );

  app.post(
    '/api/task/packs/:userId/corrections/:correctionId/resolve',
    boundary('param', TaskCorrectionParamSchema),
    taskJsonBoundary(TaskCorrectionResolveBodySchema),
    async (ctx) => {
      const { userId, correctionId } = ctx.req.valid('param');
      const { resolution } = ctx.req.valid('json');
      const result = await comp.tasks.resolveTaskCorrection(userId, correctionId, resolution);
      if (!result.ok) return repoRejection(ctx, result);
      return ctx.json({ correction: result.value, changed: result.changed });
    },
  );

  // -- 人工协助：创建与列表 ------------------------------------------------------

  app.post('/api/task/help-requests', taskJsonBoundary(TaskHelpRequestCreateSchema), async (ctx) => {
    const { userId, ...input } = ctx.req.valid('json');
    const result = await comp.tasks.createHelpRequest(userId, input);
    if (!result.ok) return repoRejection(ctx, result);
    return ctx.json({ helpRequest: result.value, changed: result.changed }, result.changed ? 201 : 200);
  });

  app.get(
    '/api/task/help-requests/:userId',
    boundary('param', TaskUserParamSchema),
    boundary('query', TaskHelpRequestListQuerySchema),
    async (ctx) => {
      const { userId } = ctx.req.valid('param');
      const { status } = ctx.req.valid('query');
      const helpRequests = await comp.tasks.listHelpRequests(userId, { status });
      return ctx.json({ helpRequests });
    },
  );

  // -- 保存的地点 / 联系人 / 提醒（repo port 已支持的能力一并暴露）---------------

  app.post(
    '/api/task/places/:userId',
    boundary('param', TaskUserParamSchema),
    taskJsonBoundary(sRaw()),
    async (ctx) => {
      const { userId } = ctx.req.valid('param');
      const body = ctx.req.valid('json');
      const result = await comp.tasks.savePlace(userId, body);
      if (!result.ok) return repoRejection(ctx, result);
      return ctx.json({ place: result.value, changed: result.changed }, result.changed ? 201 : 200);
    },
  );

  app.get('/api/task/places/:userId', boundary('param', TaskUserParamSchema), async (ctx) => {
    const { userId } = ctx.req.valid('param');
    return ctx.json({ places: await comp.tasks.listSavedPlaces(userId) });
  });

  app.delete('/api/task/places/:userId/:recordId', boundary('param', TaskRecordParamSchema), async (ctx) => {
    const { userId, recordId } = ctx.req.valid('param');
    return ctx.json(await comp.tasks.removeSavedPlace(userId, recordId));
  });

  app.post(
    '/api/task/contacts/:userId',
    boundary('param', TaskUserParamSchema),
    taskJsonBoundary(sRaw()),
    async (ctx) => {
      const { userId } = ctx.req.valid('param');
      const body = ctx.req.valid('json');
      const result = await comp.tasks.saveContact(userId, body);
      if (!result.ok) return repoRejection(ctx, result);
      return ctx.json({ contact: result.value, changed: result.changed }, result.changed ? 201 : 200);
    },
  );

  app.get('/api/task/contacts/:userId', boundary('param', TaskUserParamSchema), async (ctx) => {
    const { userId } = ctx.req.valid('param');
    return ctx.json({ contacts: await comp.tasks.listSavedContacts(userId) });
  });

  app.delete('/api/task/contacts/:userId/:recordId', boundary('param', TaskRecordParamSchema), async (ctx) => {
    const { userId, recordId } = ctx.req.valid('param');
    return ctx.json(await comp.tasks.removeSavedContact(userId, recordId));
  });

  app.post(
    '/api/task/reminders/:userId',
    boundary('param', TaskUserParamSchema),
    taskJsonBoundary(sRaw()),
    async (ctx) => {
      const { userId } = ctx.req.valid('param');
      const body = ctx.req.valid('json');
      const result = await comp.tasks.createReminder(userId, body);
      if (!result.ok) return repoRejection(ctx, result);
      return ctx.json({ reminder: result.value, changed: result.changed }, result.changed ? 201 : 200);
    },
  );

  app.get(
    '/api/task/reminders/:userId',
    boundary('param', TaskUserParamSchema),
    boundary('query', TaskReminderListQuerySchema),
    async (ctx) => {
      const { userId } = ctx.req.valid('param');
      const { status, dueBefore } = ctx.req.valid('query');
      const reminders = await comp.tasks.listReminders(userId, { status, dueBefore });
      return ctx.json({ reminders });
    },
  );

  app.post(
    '/api/task/reminders/:userId/:recordId/complete',
    boundary('param', TaskRecordParamSchema),
    async (ctx) => {
      const { userId, recordId } = ctx.req.valid('param');
      const result = await comp.tasks.completeReminder(userId, recordId);
      if (!result.ok) return repoRejection(ctx, result);
      return ctx.json({ reminder: result.value, changed: result.changed });
    },
  );

  app.post(
    '/api/task/reminders/:userId/:recordId/cancel',
    boundary('param', TaskRecordParamSchema),
    async (ctx) => {
      const { userId, recordId } = ctx.req.valid('param');
      const result = await comp.tasks.cancelReminder(userId, recordId);
      if (!result.ok) return repoRejection(ctx, result);
      return ctx.json({ reminder: result.value, changed: result.changed });
    },
  );

  return app;
}

// ---------------------------------------------------------------------------
// 进程入口：先组合后监听；组合失败（配置错误）先于 serve 退出
// ---------------------------------------------------------------------------

async function boot(): Promise<Hono> {
  let app: Hono;
  try {
    const comp = compose();
    // 能力握手先于监听（P2-02 / P2-03）：提供方不可达或契约不兼容在启动期暴露，
    // 绝不带一个连不上提供方的服务上线。
    await comp.verifyProviderCapabilities();
    app = createApp(comp);
  } catch (err) {
    if (err instanceof CompositionError) {
      // 配置/握手失败必须可操作：完整输出错误信息后退出，绝不带假依赖监听端口。
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  return app;
}

const app = await boot();

const port = Number(process.env['PORT'] ?? 3001);
if (process.env['NODE_ENV'] !== 'test') {
  serve({ fetch: app.fetch, port }, (info) => {
    console.log(`@xcrossify/api listening on http://localhost:${info.port}`);
  });
}

export default app;
