import type { Dictionary } from '../types';

/**
 * zh-CN 静态 UI 字典（默认 locale）。
 * 纯本地文案：加载与渲染都不经过任何翻译服务（L3 Pattern G）。
 */
export const zhCN: Dictionary = {
  meta: {
    title: 'Xcrossify — 缅甸生活任务台',
    description: '面向任务的双语生活助手：带证据、带时效、可暂停续办。',
  },
  nav: {
    home: '首页',
    switchToOtherLocale: 'English',
  },
  home: {
    heading: '今天要办什么？',
    tagline: '从任务开始，而不是从聊天开始。选一个入口，进度会被记住。',
    quickActions: {
      heading: '快捷动作',
      placeholder: '常用任务入口会出现在这里。',
      startPack: '开始「落地 72 小时」任务',
      context: '查看上下文',
    },
    entries: {
      NEW_ARRIVAL: '刚到缅甸',
      GO_SOMEWHERE: '找地方 / 出行',
      TRANSLATE_COMMUNICATE: '翻译沟通',
      MONEY: '换钱 / 支付准备',
      IMPORTANT_UPDATES: '重要动态',
    },
    search: {
      heading: '直接输入你的问题',
      placeholder: '例如：怎么去机场？',
      intentLabel: '查询类型',
      intentDestination: '目的地查询',
      intentCommunicate: '沟通话术',
      submit: '提交',
      needUser: '请先选择用户标识，再提交查询。',
      communicateHint: '话术需要场景与对象语言——请到任务工作台的沟通步骤继续。',
      assembleFailed: '本次查询无法完成任务装配，请稍后重试。',
      openWorkspace: '去任务工作台',
    },
    currentTask: {
      heading: '当前任务',
      placeholder: '还没有进行中的任务。任务进度会显示在这里。',
      progressLabel: '进度',
      packReady: '任务包已就绪。',
      packCreateFailed: '无法创建任务包，请稍后重试。',
      blockedNote: '存在受阻步骤，请先处理下面的阻塞原因。',
    },
    resume: {
      heading: '继续上次',
      placeholder: '你上次暂停的任务会出现在这里。',
      action: '继续',
      completed: '当前任务已全部完成。',
    },
    contextView: {
      heading: '上下文概要',
      missing: '还没有用户上下文：任务与查询需要先设置上下文。',
      preferredLanguage: '偏好语言',
      simState: 'SIM 卡状态',
      paymentState: '支付准备',
      arrivalDate: '到达日期',
    },
    serviceUnavailable: '任务服务暂不可用，请稍后重试。',
  },
  task: {
    status: {
      TODO: '待开始',
      IN_PROGRESS: '进行中',
      DONE: '已完成',
      BLOCKED: '受阻',
    },
    steps: {
      GET_CONNECTED: '接通网络',
      GET_TO_DESTINATION: '找到目的地',
      MONEY: '换钱与支付',
      COMMUNICATE: '翻译与沟通',
      CURRENT_SITUATION: '了解当前状况',
    },
    destinationResolution: {
      EXACT_ONE: '已找到唯一匹配地点',
      AMBIGUOUS: '存在多个候选地点，请到工作台选择',
      NO_MATCH: '没有找到匹配地点',
      STALE: '匹配结果已过期，需要重新确认',
      PROVIDER_UNAVAILABLE: '地点服务暂不可用，请联系人工协助',
    },
    packTitle: {
      'first72.pack.title': '落地 72 小时',
    },
  },
  actions: {
    COPY: '复制',
    TRANSLATE: '翻译',
    OPEN_URL: '打开链接',
    OPEN_MAP: '打开地图',
    CALL: '拨打电话',
    SAVE: '保存',
    MARK_COMPLETE: '标记完成',
    NEED_HELP: '需要帮助',
  },
  common: {
    unknown: '未知',
    empty: '暂无记录',
  },
};
