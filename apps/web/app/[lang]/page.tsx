import { notFound } from 'next/navigation';
import { getDictionary, isLocale, type Locale } from '../i18n';
import {
  assembleDestinationStep,
  createTaskPack,
  fetchCurrentTaskPack,
  fetchUserContext,
  readApiBaseUrl,
} from '../task/api';
import type { TaskPackDto, TaskProgressDto } from '../task/dto';
import {
  QuickActionsSection,
  ResumeSection,
  TaskProgressSection,
  type ContextViewState,
  type PackCreateState,
  type PackState,
  type SearchOutcomeState,
} from '../task/home-view';

/**
 * P4-04 任务优先首页 + Resume（三槽真实接线）。
 *
 * 服务端组件在请求期经 app/task/api.ts 消费 apps/api 任务域端点
 * （base URL 由 API_BASE_URL 注入；Web 不直连存储，铁律 7）：
 *   - Quick Actions：固定任务入口（建包流 / 上下文只读视图 / PRD §24.1 常见任务
 *     按 stepId 锚定到工作台路由）+ 搜索/直接输入；
 *   - 搜索/输入：目的地查询提交 GET_TO_DESTINATION 步骤 assemble；话术意图需要
 *     场景/对象语言等结构化输入，首页不编造 —— 确定性引导到工作台步骤；
 *     无任务包时先进建包流（上下文存在 → 幂等创建）再路由查询；
 *   - 当前任务进度：消费 GET /api/task/packs/:userId 的 pack + summarizeTaskPack
 *     进度渲染步骤状态（步骤标题/状态经语言中性 key 映射字典，未知 key 透传）；
 *   - Resume「继续上次」：进度 currentStepId 作为唯一续做锚点，链接到工作台
 *     路由占位 /{lang}/task?userId=…&stepId=…（工作台本体是 P4-05，本任务只做入口）。
 *
 * 确定性降级（不编造数据）：API_BASE_URL 缺失、网络失败、响应不是任务域 DTO
 * 一律渲染「服务不可用」占位；404（无任务包/无上下文）是确定性空态而非故障。
 * 每次渲染按查询参数显式触发动作（action=start-pack / action=context / q=…），
 * 建包为幂等重放安全；页面 force-dynamic，绝不静态缓存带动作的渲染结果。
 *
 * TODO(P4-05): 任务工作台（步骤、事实、证据/时效、动作卡）承接本页所有入口。
 */
export const dynamic = 'force-dynamic';

type SearchParams = Record<string, string | string[] | undefined>;

function firstParam(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

interface CurrentTask {
  readonly pack: TaskPackDto;
  readonly progress: TaskProgressDto;
}

export default async function HomePage({
  params,
  searchParams,
}: {
  params: Promise<{ lang: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { lang } = await params;
  if (!isLocale(lang)) notFound();
  const locale: Locale = lang;
  const dict = getDictionary(locale);

  const sp = (await searchParams) ?? {};
  const userId = firstParam(sp['userId']);
  const query = firstParam(sp['q']);
  const action = firstParam(sp['action']);
  // 意图二值化：communicate 走工作台入口，其余（含缺省）按目的地查询路由。
  const intent: 'destination' | 'communicate' =
    firstParam(sp['intent']) === 'communicate' ? 'communicate' : 'destination';

  const baseUrl = readApiBaseUrl();

  let packState: PackState = { kind: 'idle' };
  let contextState: ContextViewState = { kind: 'idle' };
  let createState: PackCreateState = { kind: 'idle' };
  let searchState: SearchOutcomeState = { kind: 'idle' };

  const fetchPack = async (): Promise<PackState> => {
    if (baseUrl === null || userId === undefined) return { kind: 'unavailable' };
    const result = await fetchCurrentTaskPack(baseUrl, userId);
    if (result.kind === 'ok') {
      return { kind: 'loaded', pack: result.summary.pack, progress: result.summary.progress };
    }
    return result.kind === 'no-pack' ? { kind: 'empty' } : { kind: 'unavailable' };
  };

  /**
   * 建包流：上下文在场 → 幂等创建（POST /api/task/packs）；
   * 上下文缺失/不可用/创建被拒 → 确定性状态，task=null（不编造任务包）。
   * 状态经返回值带回（不改外层变量，保证类型收窄与可测性）。
   */
  const runCreateFlow = async (): Promise<{
    readonly createState: PackCreateState;
    readonly contextState: ContextViewState;
    readonly task: CurrentTask | null;
  }> => {
    if (baseUrl === null || userId === undefined) {
      return { createState: { kind: 'unavailable' }, contextState: { kind: 'idle' }, task: null };
    }
    const context = await fetchUserContext(baseUrl, userId);
    const contextView: ContextViewState =
      context.kind === 'ok'
        ? { kind: 'loaded', context: context.context }
        : context.kind === 'missing'
          ? { kind: 'missing' }
          : { kind: 'unavailable' };
    if (context.kind !== 'ok') {
      return { createState: { kind: 'idle' }, contextState: contextView, task: null };
    }
    const created = await createTaskPack(baseUrl, userId, context.context);
    if (created.kind === 'rejected') {
      return { createState: { kind: 'rejected' }, contextState: contextView, task: null };
    }
    if (created.kind === 'unavailable') {
      return { createState: { kind: 'unavailable' }, contextState: contextView, task: null };
    }
    return {
      createState: { kind: 'ready', changed: created.changed },
      contextState: contextView,
      task: { pack: created.summary.pack, progress: created.summary.progress },
    };
  };

  if (userId !== undefined) {
    packState = await fetchPack();

    if (action === 'start-pack') {
      const flow = await runCreateFlow();
      createState = flow.createState;
      contextState = flow.contextState;
      if (flow.task !== null) packState = { kind: 'loaded', ...flow.task };
    } else if (action === 'context') {
      if (contextState.kind === 'idle') {
        if (baseUrl === null) {
          contextState = { kind: 'unavailable' };
        } else {
          const context = await fetchUserContext(baseUrl, userId);
          contextState =
            context.kind === 'ok'
              ? { kind: 'loaded', context: context.context }
              : context.kind === 'missing'
                ? { kind: 'missing' }
                : { kind: 'unavailable' };
        }
      }
    }

    if (query !== undefined) {
      if (baseUrl === null || packState.kind === 'unavailable') {
        searchState = { kind: 'unavailable' };
      } else {
        let current: CurrentTask | null =
          packState.kind === 'loaded' ? { pack: packState.pack, progress: packState.progress } : null;
        if (current === null) {
          // 无任务包 → 查询先进建包流（上下文在场即幂等创建），再路由查询。
          const flow = await runCreateFlow();
          createState = flow.createState;
          contextState = flow.contextState;
          if (flow.task !== null) {
            current = flow.task;
            packState = { kind: 'loaded', ...flow.task };
          }
        }
        if (current !== null) {
          if (intent === 'communicate') {
            searchState = { kind: 'communicate' };
          } else if (baseUrl !== null) {
            const assembled = await assembleDestinationStep(baseUrl, userId, current.pack.id, query);
            searchState =
              assembled.kind === 'ok'
                ? { kind: 'destination', body: assembled.body }
                : assembled.kind === 'rejected'
                  ? { kind: 'assembleFailed' }
                  : { kind: 'unavailable' };
          } else {
            searchState = { kind: 'unavailable' };
          }
        } else if (createState.kind === 'rejected') {
          searchState = { kind: 'rejected' };
        } else if (createState.kind === 'unavailable' || contextState.kind === 'unavailable') {
          searchState = { kind: 'unavailable' };
        } else if (contextState.kind === 'missing') {
          searchState = { kind: 'contextMissing' };
        }
      }
    }
  } else if (query !== undefined) {
    // 无用户身份：不推断 userId（平台不持有账号体系），确定性提示。
    searchState = { kind: 'needUser' };
  }

  return (
    <section data-page="home">
      <h1>{dict.home.heading}</h1>
      <p>{dict.home.tagline}</p>

      <QuickActionsSection
        dict={dict}
        locale={locale}
        userId={userId}
        createState={createState}
        contextState={contextState}
        searchState={searchState}
      />

      <TaskProgressSection dict={dict} state={packState} />

      <ResumeSection dict={dict} locale={locale} userId={userId} state={packState} />
    </section>
  );
}
