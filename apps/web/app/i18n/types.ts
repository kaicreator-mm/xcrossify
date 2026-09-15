import type {
  ActionKey,
  DestinationResolutionKey,
  First72StepKey,
  HomeEntryKey,
  PackTitleKey,
  TaskStatusKey,
} from './action-keys';

/**
 * P4-03 — 字典形状契约（冻结点）。
 *
 * zh-CN 与 en 两份字典必须实现完全相同的 key 集；
 * 跨语言的 key 集合一致性由 apps/web/tests/i18n.test.ts 在运行时强制，
 * 本接口在同语言内提供编译期缺失检查。新增文案时两份字典同步补齐。
 */
export interface Dictionary {
  meta: {
    title: string;
    description: string;
  };
  nav: {
    home: string;
    /** 语言切换链接文案（以目标语言自身书写，如 zh-CN 页上的「English」）。 */
    switchToOtherLocale: string;
  };
  home: {
    heading: string;
    tagline: string;
    quickActions: {
      heading: string;
      /** P4-04 起真实入口替代占位；key 保留以维持形状冻结（P4-05 复用于空态）。 */
      placeholder: string;
      /** 建包入口（幂等创建 First72 任务包）。 */
      startPack: string;
      /** 上下文只读视图入口。 */
      context: string;
    };
    /** 常见任务固定入口（PRD §24.1 与 First72 五步的映射），key 为语言中性 entryKey。 */
    entries: Record<HomeEntryKey, string>;
    /** 搜索/直接输入（P4-04）：目的地查询提交步骤 assemble；话术意图引导到工作台。 */
    search: {
      heading: string;
      placeholder: string;
      intentLabel: string;
      intentDestination: string;
      intentCommunicate: string;
      submit: string;
      /** 无 userId 时提交查询的确定性提示（不推断用户身份）。 */
      needUser: string;
      /** 话术意图需要结构化输入（场景/对象语言），首页不编造 —— 引导到工作台步骤。 */
      communicateHint: string;
      /** 任务装配确定性拒绝（400/404）时的提示。 */
      assembleFailed: string;
      /** 任务工作台（P4-05 路由占位）链接文案。 */
      openWorkspace: string;
    };
    /** 当前任务进度：消费 GET /api/task/packs/:userId 的 pack+progress DTO。 */
    currentTask: {
      heading: string;
      /** 空态（未选用户 / 暂无任务包）文案。 */
      placeholder: string;
      progressLabel: string;
      /** 建包流完成（含幂等重放）提示。 */
      packReady: string;
      /** 建包被确定性拒绝（4xx）提示：不假装成功。 */
      packCreateFailed: string;
      /** 存在受阻步骤的提示（L3 P4-04 failure handling: blocked task）。 */
      blockedNote: string;
    };
    /** Resume「继续上次」：进度 currentStepId 作为续做锚点。 */
    resume: {
      heading: string;
      /** 空态（无任务可续）文案。 */
      placeholder: string;
      /** 续做链接前缀文案，后接当前步骤标题。 */
      action: string;
      /** 任务包全部完成（currentStepId=null）的状态文案（不渲染续做锚点）。 */
      completed: string;
    };
    /** 用户上下文只读视图（quick action）；完整上下文编辑属工作台/表单流。 */
    contextView: {
      heading: string;
      /** 上下文不存在（404）—— 确定性空态，不推断填充。 */
      missing: string;
      preferredLanguage: string;
      simState: string;
      paymentState: string;
      arrivalDate: string;
    };
    /** API 基址缺失 / 网络失败 / 响应不是任务域 DTO 时的确定性降级占位（不编造数据）。 */
    serviceUnavailable: string;
  };
  /** 任务/步骤状态文案，key 为语言中性 TaskStatusKey。 */
  task: {
    status: Record<TaskStatusKey, string>;
    /** First72 步骤标题，key 为语言中性 First72StepKey；未知 stepId 原样透传。 */
    steps: Record<First72StepKey, string>;
    /** 目的地解析结果文案，key 为语言中性 DestinationResolutionKey。 */
    destinationResolution: Record<DestinationResolutionKey, string>;
    /** 任务包标题，key 为语言中性 pack titleKey（first72.pack.title）。 */
    packTitle: Record<PackTitleKey, string>;
  };
  /** 动作卡动作文案，key 为语言中性 ActionKey（P4-05 动作卡渲染时消费）。 */
  actions: Record<ActionKey, string>;
  common: {
    unknown: string;
    empty: string;
  };
}
