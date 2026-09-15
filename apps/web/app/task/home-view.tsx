/**
 * P4-04 — 任务优先首页三槽的纯展示组件（服务端渲染）。
 *
 * 组件不取数、不持有客户端状态、不发明领域状态：数据与状态联合
 * （PackState / ContextViewState / PackCreateState / SearchOutcomeState）
 * 由 app/[lang]/page.tsx 经 app/task/api.ts 的服务端 fetch 计算后传入。
 *
 * 语言中性任务 key（stepId / 状态 / entryKey / titleKey / 解析结果 key）
 * 一律映射到字典文案，未知 key 原样透传渲染（铁律 6：未知保持未知，
 * 不编造文案）；静态 UI 文案只来自本地字典（L3 Pattern G）。
 */

import type { JSX } from 'react';
import {
  DESTINATION_RESOLUTION_KEYS,
  FIRST72_STEP_KEYS,
  HOME_ENTRY_KEYS,
  HOME_ENTRY_TO_STEP,
  PACK_TITLE_KEYS,
  TASK_STATUS_KEYS,
  localePath,
  type DestinationResolutionKey,
  type Dictionary,
  type First72StepKey,
  type HomeEntryKey,
  type Locale,
  type PackTitleKey,
  type TaskStatusKey,
} from '../i18n';
import {
  readDestinationAssembly,
  type StepAssembleDto,
  type TaskPackDto,
  type TaskProgressDto,
  type UserContextDto,
} from './dto';

// ---------------------------------------------------------------------------
// 页面状态联合（page.tsx 计算产生；此处只做渲染分支）
// ---------------------------------------------------------------------------

/** 任务包槽位状态：idle = 未选用户（不请求）；empty = 404 无包。 */
export type PackState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loaded'; readonly pack: TaskPackDto; readonly progress: TaskProgressDto }
  | { readonly kind: 'empty' }
  | { readonly kind: 'unavailable' };

export type ContextViewState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loaded'; readonly context: UserContextDto }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unavailable' };

export type PackCreateState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'ready'; readonly changed: boolean }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'unavailable' };

export type SearchOutcomeState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'needUser' }
  | { readonly kind: 'destination'; readonly body: StepAssembleDto }
  | { readonly kind: 'communicate' }
  | { readonly kind: 'assembleFailed' }
  | { readonly kind: 'contextMissing' }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'unavailable' };

// ---------------------------------------------------------------------------
// 小工具：链接构造与语言中性 key → 字典文案（未知 key 原样透传）
// ---------------------------------------------------------------------------

export function buildHref(base: string, params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value.length > 0) search.set(key, value);
  }
  const qs = search.toString();
  return qs.length > 0 ? `${base}?${qs}` : base;
}

function stepLabel(dict: Dictionary, stepId: string): string {
  return (FIRST72_STEP_KEYS as readonly string[]).includes(stepId)
    ? dict.task.steps[stepId as First72StepKey]
    : stepId;
}

function statusLabel(dict: Dictionary, state: string): string {
  return (TASK_STATUS_KEYS as readonly string[]).includes(state)
    ? dict.task.status[state as TaskStatusKey]
    : state;
}

function resolutionLabel(dict: Dictionary, resolution: string): string {
  return (DESTINATION_RESOLUTION_KEYS as readonly string[]).includes(resolution)
    ? dict.task.destinationResolution[resolution as DestinationResolutionKey]
    : resolution;
}

function packTitleLabel(dict: Dictionary, titleKey: string): string {
  return (PACK_TITLE_KEYS as readonly string[]).includes(titleKey)
    ? dict.task.packTitle[titleKey as PackTitleKey]
    : titleKey;
}

function workspaceHref(locale: Locale, userId: string | undefined, stepId?: string): string {
  return buildHref(localePath(locale, '/task'), { userId, stepId });
}

// ---------------------------------------------------------------------------
// Quick Actions 槽位：固定任务入口 + 搜索/输入 + 动作结果
// ---------------------------------------------------------------------------

export function QuickActionsSection(props: {
  dict: Dictionary;
  locale: Locale;
  userId: string | undefined;
  createState: PackCreateState;
  contextState: ContextViewState;
  searchState: SearchOutcomeState;
}): JSX.Element {
  const { dict, locale, userId } = props;
  const homeHref = localePath(locale);
  return (
    <section data-shell-slot="quick-actions">
      <h2>{dict.home.quickActions.heading}</h2>

      {/* 固定任务入口：建包 / 上下文 / 常见任务（PRD §24.1 与 First72 五步映射）。 */}
      <nav data-home-entries>
        <a data-home-entry="start-pack" href={buildHref(homeHref, { userId, action: 'start-pack' })}>
          {dict.home.quickActions.startPack}
        </a>
        <a data-home-entry="context" href={buildHref(homeHref, { userId, action: 'context' })}>
          {dict.home.quickActions.context}
        </a>
        {HOME_ENTRY_KEYS.map((entryKey: HomeEntryKey) => (
          <a
            key={entryKey}
            data-home-entry={entryKey}
            href={workspaceHref(locale, userId, HOME_ENTRY_TO_STEP[entryKey])}
          >
            {dict.home.entries[entryKey]}
          </a>
        ))}
      </nav>

      {/* 搜索/直接输入：GET 提交回首页，由服务端组件路由到步骤 assemble 或建包流。 */}
      <form data-home-search method="get" action={homeHref}>
        <label htmlFor="home-search-q">{dict.home.search.heading}</label>
        <input
          id="home-search-q"
          name="q"
          type="text"
          required
          placeholder={dict.home.search.placeholder}
        />
        <label htmlFor="home-search-intent">{dict.home.search.intentLabel}</label>
        <select id="home-search-intent" name="intent" defaultValue="destination">
          <option value="destination">{dict.home.search.intentDestination}</option>
          <option value="communicate">{dict.home.search.intentCommunicate}</option>
        </select>
        {userId !== undefined ? <input type="hidden" name="userId" value={userId} /> : null}
        <button type="submit">{dict.home.search.submit}</button>
      </form>

      <CreateNote dict={dict} state={props.createState} />
      <ContextSection dict={dict} locale={locale} userId={userId} state={props.contextState} />
      <SearchOutcome dict={dict} locale={locale} userId={userId} state={props.searchState} />
    </section>
  );
}

function CreateNote(props: { dict: Dictionary; state: PackCreateState }): JSX.Element | null {
  const { dict, state } = props;
  if (state.kind === 'idle') return null;
  if (state.kind === 'ready') {
    return (
      <p data-home-create-state="ready" data-changed={state.changed ? 'true' : 'false'}>
        {dict.home.currentTask.packReady}
      </p>
    );
  }
  if (state.kind === 'rejected') {
    return <p data-home-create-state="rejected">{dict.home.currentTask.packCreateFailed}</p>;
  }
  return <p data-home-create-state="unavailable">{dict.home.serviceUnavailable}</p>;
}

function ContextSection(props: {
  dict: Dictionary;
  locale: Locale;
  userId: string | undefined;
  state: ContextViewState;
}): JSX.Element | null {
  const { dict, locale, userId, state } = props;
  if (state.kind === 'idle') return null;
  if (state.kind === 'missing') {
    return (
      <div data-home-context-state="missing">
        <p>{dict.home.contextView.missing}</p>
        <a data-home-context-workspace-link href={workspaceHref(locale, userId)}>
          {dict.home.search.openWorkspace}
        </a>
      </div>
    );
  }
  if (state.kind === 'unavailable') {
    return <p data-home-context-state="unavailable">{dict.home.serviceUnavailable}</p>;
  }
  const context = state.context;
  return (
    <div data-home-context-state="loaded">
      <h3>{dict.home.contextView.heading}</h3>
      <dl>
        <dt>{dict.home.contextView.preferredLanguage}</dt>
        <dd data-context-field="preferredLanguage">{context.preferredLanguage}</dd>
        <dt>{dict.home.contextView.simState}</dt>
        <dd data-context-field="simState">{context.sim.state}</dd>
        <dt>{dict.home.contextView.paymentState}</dt>
        <dd data-context-field="paymentState">{context.payment.state}</dd>
        <dt>{dict.home.contextView.arrivalDate}</dt>
        <dd data-context-field="arrivalDate">{context.arrivalDate ?? dict.common.empty}</dd>
      </dl>
    </div>
  );
}

function SearchOutcome(props: {
  dict: Dictionary;
  locale: Locale;
  userId: string | undefined;
  state: SearchOutcomeState;
}): JSX.Element | null {
  const { dict, locale, userId, state } = props;
  if (state.kind === 'idle') return null;
  if (state.kind === 'needUser') {
    return <p data-home-search-state="need-user">{dict.home.search.needUser}</p>;
  }
  if (state.kind === 'unavailable') {
    return <p data-home-search-state="unavailable">{dict.home.serviceUnavailable}</p>;
  }
  if (state.kind === 'assembleFailed') {
    return <p data-home-search-state="assemble-failed">{dict.home.search.assembleFailed}</p>;
  }
  if (state.kind === 'rejected') {
    return <p data-home-search-state="pack-rejected">{dict.home.currentTask.packCreateFailed}</p>;
  }
  if (state.kind === 'contextMissing') {
    return (
      <div data-home-search-state="context-missing">
        <p>{dict.home.contextView.missing}</p>
        <a href={workspaceHref(locale, userId)}>{dict.home.search.openWorkspace}</a>
      </div>
    );
  }
  if (state.kind === 'communicate') {
    // 话术意图需要结构化输入（场景/对象语言），首页不编造 —— 入口指向工作台步骤。
    return (
      <div data-home-search-state="communicate-entry">
        <p>{dict.home.search.communicateHint}</p>
        <a
          data-home-search-workspace-link
          data-entry-step="COMMUNICATE"
          href={workspaceHref(locale, userId, 'COMMUNICATE')}
        >
          {dict.home.search.openWorkspace}
        </a>
      </div>
    );
  }
  return <DestinationResult dict={dict} locale={locale} userId={userId} body={state.body} />;
}

function DestinationResult(props: {
  dict: Dictionary;
  locale: Locale;
  userId: string | undefined;
  body: StepAssembleDto;
}): JSX.Element {
  const { dict, locale, userId, body } = props;
  const view = readDestinationAssembly(body.assembly);
  return (
    <div data-home-search-state="destination-result" data-resolution={view.resolution ?? ''}>
      {view.resolution !== null ? (
        <p data-home-search-resolution>{resolutionLabel(dict, view.resolution)}</p>
      ) : null}
      {view.entries.length > 0 ? (
        <ul data-home-search-entries>
          {view.entries.map((entry) => (
            <li key={entry.entryKey} data-entry-key={entry.entryKey} data-entry-kind={entry.kind}>
              <span>{entry.entryKey}</span>
              <span data-entry-value>{entry.value}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {view.options.length > 0 ? (
        <ul data-home-search-disambiguation>
          {view.options.map((option) => (
            <li key={option.optionKey} data-option-key={option.optionKey}>
              {option.displayName}
              {option.localName !== null && option.localName !== option.displayName
                ? ` / ${option.localName}`
                : ''}
            </li>
          ))}
        </ul>
      ) : null}
      <a data-home-search-workspace-link href={workspaceHref(locale, userId, body.stepId)}>
        {dict.home.search.openWorkspace}
      </a>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 当前任务进度槽位：pack + summarizeTaskPack 进度的确定性渲染
// ---------------------------------------------------------------------------

export function TaskProgressSection(props: {
  dict: Dictionary;
  state: PackState;
}): JSX.Element {
  const { dict, state } = props;
  return (
    <section data-shell-slot="task-progress">
      <h2>{dict.home.currentTask.heading}</h2>
      {state.kind === 'idle' || state.kind === 'empty' ? (
        <p data-task-state="empty">{dict.home.currentTask.placeholder}</p>
      ) : null}
      {state.kind === 'unavailable' ? (
        <p data-task-state="unavailable">{dict.home.serviceUnavailable}</p>
      ) : null}
      {state.kind === 'loaded' ? (
        <div data-task-state="active">
          <p>
            <strong data-task-pack-title>{packTitleLabel(dict, state.pack.titleKey)}</strong>
            <span data-task-progress={`${state.progress.done}/${state.progress.total}`}>
              {dict.home.currentTask.progressLabel}: {state.progress.done}/{state.progress.total}
            </span>
          </p>
          <ol data-task-steps>
            {[...state.pack.steps]
              .sort((a, b) => a.order - b.order)
              .map((step) => (
                <li key={step.id} data-step-id={step.id} data-step-state={step.state}>
                  <span data-step-title>{stepLabel(dict, step.id)}</span>
                  <span data-step-state-label>{statusLabel(dict, step.state)}</span>
                  {step.state === 'BLOCKED' && step.blockedReason !== null ? (
                    <span data-step-blocked-reason>{step.blockedReason}</span>
                  ) : null}
                </li>
              ))}
          </ol>
          {state.progress.blocked > 0 ? (
            <p data-task-blocked-note>{dict.home.currentTask.blockedNote}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Resume 槽位：currentStepId 是唯一续做锚点（null = 已完成，不渲染锚点）
// ---------------------------------------------------------------------------

export function ResumeSection(props: {
  dict: Dictionary;
  locale: Locale;
  userId: string | undefined;
  state: PackState;
}): JSX.Element {
  const { dict, locale, userId, state } = props;
  return (
    <section data-shell-slot="resume">
      <h2>{dict.home.resume.heading}</h2>
      {state.kind === 'idle' || state.kind === 'empty' ? (
        <p data-resume-state="empty">{dict.home.resume.placeholder}</p>
      ) : null}
      {state.kind === 'unavailable' ? (
        <p data-resume-state="unavailable">{dict.home.serviceUnavailable}</p>
      ) : null}
      {state.kind === 'loaded' && state.progress.currentStepId === null ? (
        <div data-resume-state="completed">
          <p>{dict.home.resume.completed}</p>
          <a data-resume-workspace-link href={workspaceHref(locale, userId)}>
            {dict.home.search.openWorkspace}
          </a>
        </div>
      ) : null}
      {state.kind === 'loaded' && state.progress.currentStepId !== null ? (
        <p data-resume-state="resumable">
          <a
            data-resume-link
            data-resume-step-id={state.progress.currentStepId}
            href={workspaceHref(locale, userId, state.progress.currentStepId)}
          >
            {dict.home.resume.action}: {stepLabel(dict, state.progress.currentStepId)}
          </a>
        </p>
      ) : null}
    </section>
  );
}
