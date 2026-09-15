import type { Dictionary } from '../types';

/**
 * en 静态 UI 字典。
 * 纯本地文案：加载与渲染都不经过任何翻译服务（L3 Pattern G）。
 * key 集合必须与 zh-CN 完全一致（由 apps/web/tests/i18n.test.ts 强制）。
 */
export const en: Dictionary = {
  meta: {
    title: 'Xcrossify — Myanmar Life Task Hub',
    description: 'A task-first bilingual life assistant: evidence-backed, freshness-aware, resumable.',
  },
  nav: {
    home: 'Home',
    switchToOtherLocale: '中文',
  },
  home: {
    heading: 'What do you need to get done today?',
    tagline: 'Start from a task, not a chat box. Pick an entry — your progress is remembered.',
    quickActions: {
      heading: 'Quick Actions',
      placeholder: 'Common task entries will appear here.',
      startPack: 'Start the First 72 Hours task',
      context: 'My context',
    },
    entries: {
      NEW_ARRIVAL: "I'm new here",
      GO_SOMEWHERE: 'Go somewhere',
      TRANSLATE_COMMUNICATE: 'Translate / communicate',
      MONEY: 'Money',
      IMPORTANT_UPDATES: 'Important updates',
    },
    search: {
      heading: 'Tell me what you need',
      placeholder: 'e.g. How do I get to the airport?',
      intentLabel: 'Query type',
      intentDestination: 'Find a destination',
      intentCommunicate: 'Communication phrase',
      submit: 'Submit',
      needUser: 'Select a user identifier before submitting a query.',
      communicateHint:
        'A phrase needs a scenario and a counterpart language — continue in the workspace communicate step.',
      assembleFailed: 'This query could not be assembled into the task. Try again later.',
      openWorkspace: 'Open task workspace',
    },
    currentTask: {
      heading: 'Current task',
      placeholder: 'No task in progress yet. Task progress will show up here.',
      progressLabel: 'Progress',
      packReady: 'Your task pack is ready.',
      packCreateFailed: 'Could not create the task pack. Try again later.',
      blockedNote: 'Some steps are blocked — handle the reasons below first.',
    },
    resume: {
      heading: 'Continue where you left off',
      placeholder: 'Tasks you paused will appear here.',
      action: 'Continue',
      completed: 'The current task is fully complete.',
    },
    contextView: {
      heading: 'Context summary',
      missing: 'No user context yet — tasks and queries need context before they can start.',
      preferredLanguage: 'Preferred language',
      simState: 'SIM state',
      paymentState: 'Payment readiness',
      arrivalDate: 'Arrival date',
    },
    serviceUnavailable: 'The task service is unavailable right now. Try again later.',
  },
  task: {
    status: {
      TODO: 'To do',
      IN_PROGRESS: 'In progress',
      DONE: 'Done',
      BLOCKED: 'Blocked',
    },
    steps: {
      GET_CONNECTED: 'Get connected',
      GET_TO_DESTINATION: 'Get to your destination',
      MONEY: 'Money & payments',
      COMMUNICATE: 'Translate & communicate',
      CURRENT_SITUATION: 'Know the current situation',
    },
    destinationResolution: {
      EXACT_ONE: 'One matching place found',
      AMBIGUOUS: 'Several candidate places — pick one in the workspace',
      NO_MATCH: 'No matching place found',
      STALE: 'The match is stale and needs reconfirmation',
      PROVIDER_UNAVAILABLE: 'The place service is unavailable — ask a human for help',
    },
    packTitle: {
      'first72.pack.title': 'First 72 Hours',
    },
  },
  actions: {
    COPY: 'Copy',
    TRANSLATE: 'Translate',
    OPEN_URL: 'Open link',
    OPEN_MAP: 'Open map',
    CALL: 'Call',
    SAVE: 'Save',
    MARK_COMPLETE: 'Mark complete',
    NEED_HELP: 'Need help',
  },
  common: {
    unknown: 'Unknown',
    empty: 'No record',
  },
};
