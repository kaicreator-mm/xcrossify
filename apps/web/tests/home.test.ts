/**
 * P4-04 Task-first Home + Resume — 首页渲染断言（Tests first，对齐 L3 P4-04：
 * 「Tests/render assertions for quick actions and resume order」）。
 *
 * 与 P4-03 shell.test 同一手法：直接调用 server component 函数取得 JSX 后用
 * react-dom/server 渲染，不启动 Next 运行时；以 vi.stubGlobal 替换全局 fetch
 * 模拟任务 API（记录调用供断言），以 vi.stubEnv 控制 API_BASE_URL。
 *
 * 覆盖：
 *   - Quick Actions 固定入口 + 搜索/输入表单（zh-CN / en）；
 *   - 当前任务进度（summarizeTaskPack 进度、步骤状态、未知 key 透传）；
 *   - Resume 锚点顺序（currentStepId = 第一个非 DONE 步骤；完成/受阻分支）；
 *   - 确定性降级：API_BASE_URL 缺失 / 网络失败 / 5xx / 非 DTO 形状 → 「服务不可用」
 *     占位，绝不编造进度；404 → 确定性空态；
 *   - 搜索目的地查询 → GET_TO_DESTINATION 步骤 assemble；无包 → 建包流
 *     （上下文在场幂等创建）；话术意图 → 工作台入口（不编造结构化输入）。
 */
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HomePage from '../app/[lang]/page';
import { en, zhCN } from '../app/i18n';
import type { TaskPackDto, TaskProgressDto, TaskStepDto } from '../app/task/dto';

const API_BASE = 'http://api.test';
const PACK_ID = 'first-72-hours';

const STEP_SLUGS: Record<string, string> = {
  GET_CONNECTED: 'connect',
  GET_TO_DESTINATION: 'destination',
  MONEY: 'money',
  COMMUNICATE: 'communicate',
  CURRENT_SITUATION: 'situation',
};

function step(id: string, order: number, state: string, blockedReason: string | null = null): TaskStepDto {
  return { id, packId: PACK_ID, order, titleKey: `first72.${STEP_SLUGS[id] ?? 'unknown'}.title`, state, blockedReason };
}

/** 与 @xcrossify/life-task summarizeTaskPack 同一语义的测试侧现算（保持夹具诚实）。 */
function progressOf(steps: readonly TaskStepDto[]): TaskProgressDto {
  const done = steps.filter((s) => s.state === 'DONE').length;
  const blocked = steps.filter((s) => s.state === 'BLOCKED');
  const firstOpen = steps.find((s) => s.state !== 'DONE');
  return {
    total: steps.length,
    todo: steps.filter((s) => s.state === 'TODO').length,
    inProgress: steps.filter((s) => s.state === 'IN_PROGRESS').length,
    done,
    blocked: blocked.length,
    isComplete: done === steps.length && steps.length > 0,
    currentStepId: firstOpen?.id ?? null,
    blockedStepIds: blocked.map((s) => s.id),
  };
}

function packOf(steps: readonly TaskStepDto[]): TaskPackDto {
  return { id: PACK_ID, version: 1, titleKey: 'first72.pack.title', steps };
}

const FIVE_STEPS: readonly TaskStepDto[] = [
  step('GET_CONNECTED', 1, 'DONE'),
  step('GET_TO_DESTINATION', 2, 'IN_PROGRESS'),
  step('MONEY', 3, 'TODO'),
  step('COMMUNICATE', 4, 'TODO'),
  step('CURRENT_SITUATION', 5, 'TODO'),
];

const contextFixture = {
  preferredLanguage: 'zh-CN',
  nationality: null,
  arrivalDate: null,
  locations: { current: null, home: null, office: null },
  sim: { state: 'UNKNOWN' },
  payment: { state: 'UNKNOWN', availableMethods: [] },
};

const assembleBody = {
  packId: PACK_ID,
  stepId: 'GET_TO_DESTINATION',
  step: step('GET_TO_DESTINATION', 2, 'TODO'),
  assembly: {
    routing: 'PLAN_ROUTE',
    resolution: 'EXACT_ONE',
    resolutionMessageKey: 'first72.destination.resolution.exact_one',
    destination: {
      locationRef: { provider: 'clp', id: 'yangon-airport' },
      entries: [
        { entryKey: 'first72.destination.entry.address', kind: 'TEXT', value: 'Yangon International Airport' },
      ],
    },
    disambiguation: null,
    evidence: { state: 'UNSATISFIED', messageKey: 'first72.destination.evidence.missing', presentable: false, blockingRequirementIds: [] },
    cards: [],
    claims: { ok: true, failingClaimIds: [] },
  },
};

// ---------------------------------------------------------------------------
// fetch 桩：按 (url, method, body) 路由，记录全部调用
// ---------------------------------------------------------------------------

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

type FakeOutcome = { status: number; body?: unknown } | 'network-error' | 'non-json';

let calls: RecordedCall[] = [];

function stubFetch(handler: (url: string, method: string, body: unknown) => FakeOutcome): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? 'GET';
      let body: unknown = null;
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body) as unknown;
        } catch {
          body = init.body;
        }
      }
      calls.push({ url, method, body });
      const outcome = handler(url, method, body);
      if (outcome === 'network-error') throw new Error('connect ECONNREFUSED 127.0.0.1:3001');
      if (outcome === 'non-json') return new Response('<html>gateway</html>', { status: 200 });
      return new Response(outcome.body === undefined ? null : JSON.stringify(outcome.body), {
        status: outcome.status,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
}

function callCount(urlPattern: RegExp, method = 'GET'): number {
  return calls.filter((call) => call.method === method && urlPattern.test(call.url)).length;
}

async function renderHome(lang: string, searchParams: Record<string, string> = {}): Promise<string> {
  const element = await HomePage({
    params: Promise.resolve({ lang }),
    searchParams: Promise.resolve(searchParams),
  });
  return renderToString(element);
}

beforeEach(() => {
  vi.stubEnv('API_BASE_URL', API_BASE);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('P4-04 Quick Actions：固定任务入口 + 搜索/输入表单', () => {
  it('zh-CN 渲染建包/上下文/常见任务入口与搜索表单（未选用户时也可见，不发起请求）', async () => {
    stubFetch(() => ({ status: 500 }));
    const html = await renderHome('zh-CN');
    expect(html).toContain('data-shell-slot="quick-actions"');
    expect(html).toContain(`>${zhCN.home.quickActions.startPack}</a>`);
    expect(html).toContain(`>${zhCN.home.quickActions.context}</a>`);
    for (const entry of ['NEW_ARRIVAL', 'GO_SOMEWHERE', 'TRANSLATE_COMMUNICATE', 'MONEY', 'IMPORTANT_UPDATES'] as const) {
      expect(html, `缺少常见任务入口 ${entry}`).toContain(`data-home-entry="${entry}"`);
      expect(html).toContain(`>${zhCN.home.entries[entry]}</a>`);
    }
    expect(html).toContain('data-home-search');
    expect(html).toContain(zhCN.home.search.heading);
    expect(html).toContain(zhCN.home.search.placeholder);
    expect(html).toContain(zhCN.home.search.intentDestination);
    expect(html).toContain(zhCN.home.search.intentCommunicate);
    expect(html).toContain(`>${zhCN.home.search.submit}</button>`);
    expect(calls).toHaveLength(0);
  });

  it('已知 userId 时入口携带 userId，常见任务按 stepId 锚定到工作台路由占位', async () => {
    const html = await renderHome('zh-CN', { userId: 'u1' });
    expect(html).toContain('href="/zh-CN?userId=u1&amp;action=start-pack"');
    expect(html).toContain('href="/zh-CN?userId=u1&amp;action=context"');
    expect(html).toContain('href="/zh-CN/task?userId=u1&amp;stepId=GET_CONNECTED"');
    expect(html).toContain('href="/zh-CN/task?userId=u1&amp;stepId=GET_TO_DESTINATION"');
    expect(html).toContain('href="/zh-CN/task?userId=u1&amp;stepId=COMMUNICATE"');
    expect(html).toContain('href="/zh-CN/task?userId=u1&amp;stepId=MONEY"');
    expect(html).toContain('href="/zh-CN/task?userId=u1&amp;stepId=CURRENT_SITUATION"');
    expect(html).toContain('name="userId" value="u1"');
  });

  it('en 同构：文案随字典切换，工作台路由带 /en 前缀', async () => {
    const html = await renderHome('en', { userId: 'u1' });
    expect(html).toContain(`>${en.home.quickActions.startPack}</a>`);
    expect(html).not.toContain(zhCN.home.quickActions.startPack);
    expect(html).toContain('href="/en/task?userId=u1&amp;stepId=GET_TO_DESTINATION"');
  });
});

describe('P4-04 当前任务进度：消费任务摘要 DTO 渲染步骤状态', () => {
  it('渲染任务包标题、进度计数与各步骤状态标签', async () => {
    stubFetch((url) => {
      if (url === `${API_BASE}/api/task/packs/u1`) {
        return { status: 200, body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS) } };
      }
      return { status: 500 };
    });
    const html = await renderHome('zh-CN', { userId: 'u1' });
    expect(html).toContain(`>${zhCN.task.packTitle['first72.pack.title']}</strong>`);
    expect(html).toContain('data-task-progress="1/5"');
    expect(html).toContain(zhCN.home.currentTask.progressLabel);
    expect(html).toContain('data-step-id="GET_CONNECTED" data-step-state="DONE"');
    expect(html).toContain('data-step-id="GET_TO_DESTINATION" data-step-state="IN_PROGRESS"');
    expect(html).toContain(`>${zhCN.task.steps.GET_CONNECTED}</span>`);
    expect(html).toContain(`>${zhCN.task.status.DONE}</span>`);
    expect(html).toContain(`>${zhCN.task.status.IN_PROGRESS}</span>`);
    expect(html).toContain(`>${zhCN.task.status.TODO}</span>`);
  });

  it('未知 stepId/状态原样透传渲染（不编造文案）', async () => {
    const steps = [...FIVE_STEPS, { ...step('MYSTERY_STEP', 6, 'WEIRD_STATE') }];
    stubFetch((url) =>
      url === `${API_BASE}/api/task/packs/u1`
        ? { status: 200, body: { pack: packOf(steps), progress: progressOf(steps) } }
        : { status: 500 },
    );
    const html = await renderHome('zh-CN', { userId: 'u1' });
    expect(html).toContain('data-step-id="MYSTERY_STEP"');
    expect(html).toContain('>MYSTERY_STEP</span>');
    expect(html).toContain('WEIRD_STATE');
  });

  it('L3 failure handling — completed pack：渲染完成态，不渲染续做锚点', async () => {
    const steps = FIVE_STEPS.map((s) => ({ ...s, state: 'DONE' }));
    stubFetch((url) =>
      url === `${API_BASE}/api/task/packs/u1`
        ? { status: 200, body: { pack: packOf(steps), progress: progressOf(steps) } }
        : { status: 500 },
    );
    const html = await renderHome('zh-CN', { userId: 'u1' });
    expect(html).toContain('data-resume-state="completed"');
    expect(html).toContain(zhCN.home.resume.completed);
    expect(html).not.toContain('data-resume-link');
  });

  it('L3 failure handling — blocked task：渲染受阻状态与阻塞原因', async () => {
    const steps = [
      step('GET_CONNECTED', 1, 'BLOCKED', 'SIM 卡办理点关门'),
      ...FIVE_STEPS.slice(1),
    ];
    stubFetch((url) =>
      url === `${API_BASE}/api/task/packs/u1`
        ? { status: 200, body: { pack: packOf(steps), progress: progressOf(steps) } }
        : { status: 500 },
    );
    const html = await renderHome('zh-CN', { userId: 'u1' });
    expect(html).toContain(`>${zhCN.task.status.BLOCKED}</span>`);
    expect(html).toContain(zhCN.home.currentTask.blockedNote);
    expect(html).toContain('SIM 卡办理点关门');
  });
});

describe('P4-04 Resume「继续上次」：锚点顺序与工作台路由占位', () => {
  it('Resume 链接指向第一个非 DONE 步骤（currentStepId），携带 userId 与 stepId', async () => {
    stubFetch((url) =>
      url === `${API_BASE}/api/task/packs/u1`
        ? { status: 200, body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS) } }
        : { status: 500 },
    );
    const html = await renderHome('zh-CN', { userId: 'u1' });
    expect(html).toContain('data-resume-state="resumable"');
    expect(html).toContain('data-resume-step-id="GET_TO_DESTINATION"');
    expect(html).toContain('href="/zh-CN/task?userId=u1&amp;stepId=GET_TO_DESTINATION"');
    // 文案由「继续」前缀 + 当前步骤标题组成（React SSR 会在文本节点间插注释分隔符）。
    expect(html).toContain(`>${zhCN.home.resume.action}`);
    expect(html).toContain(`${zhCN.task.steps.GET_TO_DESTINATION}</a>`);
  });

  it('无任务包 / 未选用户：渲染空态占位，不渲染锚点', async () => {
    stubFetch(() => ({ status: 404 }));
    const withUser = await renderHome('zh-CN', { userId: 'u1' });
    expect(withUser).toContain('data-resume-state="empty"');
    expect(withUser).toContain(zhCN.home.resume.placeholder);
    expect(withUser).toContain('data-task-state="empty"');
    expect(withUser).toContain(zhCN.home.currentTask.placeholder);
    expect(withUser).not.toContain('data-resume-link');

    calls = []; // 未选用户路径不发起任何请求
    const withoutUser = await renderHome('zh-CN');
    expect(withoutUser).toContain(zhCN.home.resume.placeholder);
    expect(withoutUser).toContain(zhCN.home.currentTask.placeholder);
    expect(calls).toHaveLength(0);
  });
});

describe('P4-04 确定性降级：API 不可用渲染占位而非崩溃（不编造数据）', () => {
  it('API_BASE_URL 缺失：不发起请求，进度与 Resume 槽位渲染服务不可用占位', async () => {
    vi.stubEnv('API_BASE_URL', '');
    stubFetch(() => ({
      status: 200,
      body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS) },
    }));
    const html = await renderHome('zh-CN', { userId: 'u1' });
    expect(html).toContain('data-task-state="unavailable"');
    expect(html).toContain('data-resume-state="unavailable"');
    expect(html).toContain(zhCN.home.serviceUnavailable);
    expect(html).not.toContain('data-step-id');
    expect(calls).toHaveLength(0);
  });

  it('网络失败 / 5xx / 非 JSON / 非 DTO 形状：一律服务不可用，不渲染任何步骤', async () => {
    const cases: FakeOutcome[] = ['network-error', { status: 500 }, 'non-json', { status: 200, body: { kind: 'NO_RECORD' } }];
    for (const outcome of cases) {
      stubFetch(() => outcome);
      const html = await renderHome('zh-CN', { userId: 'u1' });
      expect(html, `outcome=${JSON.stringify(outcome)}`).toContain('data-task-state="unavailable"');
      expect(html).toContain(zhCN.home.serviceUnavailable);
      expect(html).not.toContain('data-step-id');
      expect(html).not.toContain(zhCN.task.status.TODO);
    }
  });

  it('404（用户还没有任务包）是确定性空态而非故障：渲染空态文案', async () => {
    stubFetch(() => ({ status: 404, body: { error: 'NOT_FOUND' } }));
    const html = await renderHome('zh-CN', { userId: 'u1' });
    expect(html).toContain('data-task-state="empty"');
    expect(html).toContain(zhCN.home.currentTask.placeholder);
    expect(html).not.toContain(zhCN.home.serviceUnavailable);
  });
});

describe('P4-04 搜索/输入：目的地查询提交步骤 assemble', () => {
  it('有任务包时 POST GET_TO_DESTINATION assemble，结果按语言中性 key 渲染', async () => {
    stubFetch((url, method) => {
      if (method === 'POST' && url === `${API_BASE}/api/task/packs/u1/steps/GET_TO_DESTINATION/assemble`) {
        return { status: 200, body: assembleBody };
      }
      if (url === `${API_BASE}/api/task/packs/u1`) {
        return { status: 200, body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS) } };
      }
      return { status: 500 };
    });
    const html = await renderHome('zh-CN', { userId: 'u1', q: '仰光机场', intent: 'destination' });
    expect(callCount(/\/steps\/GET_TO_DESTINATION\/assemble$/, 'POST')).toBe(1);
    const assembleCall = calls.find((call) => call.url.endsWith('/assemble'));
    expect(assembleCall?.body).toEqual({ packId: PACK_ID, destinationQuery: '仰光机场' });
    expect(html).toContain('data-home-search-state="destination-result"');
    expect(html).toContain('data-resolution="EXACT_ONE"');
    expect(html).toContain(`>${zhCN.task.destinationResolution.EXACT_ONE}</p>`);
    expect(html).toContain('data-entry-key="first72.destination.entry.address"');
    expect(html).toContain('Yangon International Airport');
    expect(html).toContain('href="/zh-CN/task?userId=u1&amp;stepId=GET_TO_DESTINATION"');
  });

  it('装配确定性拒绝（400）：渲染失败文案，不假装成功', async () => {
    stubFetch((url, method) => {
      if (method === 'POST') return { status: 400, body: { error: 'INVALID_INPUT' } };
      return { status: 200, body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS) } };
    });
    const html = await renderHome('zh-CN', { userId: 'u1', q: '仰光机场' });
    expect(html).toContain('data-home-search-state="assemble-failed"');
    expect(html).toContain(zhCN.home.search.assembleFailed);
    expect(html).not.toContain('data-home-search-state="destination-result"');
  });

  it('无任务包 → 建包流：读上下文 → 幂等建包（原样透传 context）→ 再装配', async () => {
    stubFetch((url, method) => {
      if (method === 'POST' && url === `${API_BASE}/api/task/packs`) {
        return { status: 201, body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS), changed: true } };
      }
      if (method === 'POST' && url.endsWith('/assemble')) return { status: 200, body: assembleBody };
      if (url === `${API_BASE}/api/task/packs/u1` && method === 'GET') return { status: 404 };
      if (url === `${API_BASE}/api/task/context?userId=u1`) return { status: 200, body: { context: contextFixture } };
      return { status: 500 };
    });
    const html = await renderHome('zh-CN', { userId: 'u1', q: '仰光机场' });
    const createCall = calls.find((call) => call.url === `${API_BASE}/api/task/packs` && call.method === 'POST');
    expect(createCall?.body).toMatchObject({ userId: 'u1', context: { preferredLanguage: 'zh-CN', sim: { state: 'UNKNOWN' } } });
    expect(html).toContain('data-home-create-state="ready"');
    expect(html).toContain(zhCN.home.currentTask.packReady);
    expect(html).toContain('data-task-state="active"');
    expect(html).toContain(`>${zhCN.task.destinationResolution.EXACT_ONE}</p>`);
  });

  it('无任务包且无上下文（404）：确定性提示，不发起任何写请求', async () => {
    stubFetch((url, method) => {
      if (method === 'GET' && url === `${API_BASE}/api/task/packs/u1`) return { status: 404 };
      if (url === `${API_BASE}/api/task/context?userId=u1`) return { status: 404 };
      return { status: 500 };
    });
    const html = await renderHome('zh-CN', { userId: 'u1', q: '仰光机场' });
    expect(html).toContain('data-home-search-state="context-missing"');
    expect(html).toContain(zhCN.home.contextView.missing);
    expect(callCount(/\/api\/task\/packs$/, 'POST')).toBe(0);
    expect(callCount(/\/assemble$/, 'POST')).toBe(0);
  });
});

describe('P4-04 搜索/输入：话术意图走工作台入口（不编造结构化输入）', () => {
  it('intent=communicate：不调用 assemble，引导到工作台沟通步骤', async () => {
    stubFetch((url) =>
      url === `${API_BASE}/api/task/packs/u1`
        ? { status: 200, body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS) } }
        : { status: 500 },
    );
    const html = await renderHome('zh-CN', { userId: 'u1', q: '我要去机场', intent: 'communicate' });
    expect(callCount(/\/assemble$/, 'POST')).toBe(0);
    expect(html).toContain('data-home-search-state="communicate-entry"');
    expect(html).toContain(zhCN.home.search.communicateHint);
    expect(html).toContain('data-entry-step="COMMUNICATE"');
    expect(html).toContain('href="/zh-CN/task?userId=u1&amp;stepId=COMMUNICATE"');
  });

  it('未选用户提交查询：确定性提示（不推断 userId），零请求', async () => {
    stubFetch(() => ({
      status: 200,
      body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS) },
    }));
    const html = await renderHome('zh-CN', { q: '仰光机场' });
    expect(html).toContain('data-home-search-state="need-user"');
    expect(html).toContain(zhCN.home.search.needUser);
    expect(calls).toHaveLength(0);
  });
});

describe('P4-04 Quick Actions 动作：上下文只读视图与建包流', () => {
  it('action=context：渲染上下文概要（语言中性值透传，缺失日期用「暂无记录」）', async () => {
    stubFetch((url, method) => {
      if (url === `${API_BASE}/api/task/context?userId=u1` && method === 'GET') {
        return { status: 200, body: { context: contextFixture } };
      }
      if (url === `${API_BASE}/api/task/packs/u1`) {
        return { status: 200, body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS) } };
      }
      return { status: 500 };
    });
    const html = await renderHome('zh-CN', { userId: 'u1', action: 'context' });
    expect(html).toContain('data-home-context-state="loaded"');
    expect(html).toContain(`>${zhCN.home.contextView.heading}</h3>`);
    expect(html).toContain('data-context-field="preferredLanguage">zh-CN</dd>');
    expect(html).toContain('data-context-field="simState">UNKNOWN</dd>');
    expect(html).toContain('data-context-field="paymentState">UNKNOWN</dd>');
    expect(html).toContain(`data-context-field="arrivalDate">${zhCN.common.empty}</dd>`);
    expect(html).toContain('data-task-state="active"');
  });

  it('action=context 但上下文不存在（404）：确定性缺失态 + 工作台入口', async () => {
    stubFetch((url, method) => {
      if (url === `${API_BASE}/api/task/context?userId=u1` && method === 'GET') return { status: 404 };
      if (url === `${API_BASE}/api/task/packs/u1`) return { status: 404 };
      return { status: 500 };
    });
    const html = await renderHome('zh-CN', { userId: 'u1', action: 'context' });
    expect(html).toContain('data-home-context-state="missing"');
    expect(html).toContain(zhCN.home.contextView.missing);
    expect(html).toContain('data-home-context-workspace-link');
  });

  it('action=start-pack：上下文在场即幂等建包并渲染进度', async () => {
    stubFetch((url, method) => {
      if (method === 'POST' && url === `${API_BASE}/api/task/packs`) {
        return { status: 201, body: { pack: packOf(FIVE_STEPS), progress: progressOf(FIVE_STEPS), changed: true } };
      }
      if (method === 'GET' && url === `${API_BASE}/api/task/packs/u1`) return { status: 404 };
      if (url === `${API_BASE}/api/task/context?userId=u1`) return { status: 200, body: { context: contextFixture } };
      return { status: 500 };
    });
    const html = await renderHome('zh-CN', { userId: 'u1', action: 'start-pack' });
    expect(callCount(/\/api\/task\/packs$/, 'POST')).toBe(1);
    expect(html).toContain(`>${zhCN.home.currentTask.packReady}</p>`);
    expect(html).toContain('data-task-state="active"');
    expect(html).toContain('data-resume-state="resumable"');
  });

  it('action=start-pack 但上下文缺失：确定性缺失态，不 POST 建包', async () => {
    stubFetch((url, method) => {
      if (method === 'GET' && url === `${API_BASE}/api/task/packs/u1`) return { status: 404 };
      if (url === `${API_BASE}/api/task/context?userId=u1`) return { status: 404 };
      return { status: 500 };
    });
    const html = await renderHome('zh-CN', { userId: 'u1', action: 'start-pack' });
    expect(callCount(/\/api\/task\/packs$/, 'POST')).toBe(0);
    expect(html).toContain('data-home-context-state="missing"');
    expect(html).toContain('data-task-state="empty"');
  });
});
