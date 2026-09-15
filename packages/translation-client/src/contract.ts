/**
 * 本项目侧的翻译消费契约。
 *
 * 边界（v0.2.0）：翻译执行、语言处理、模型路由、场景主数据全部归 YISHU
 * （EXT-YISHU §3；见 docs/v0.2.0/EXTERNAL_SYSTEM_REQUIREMENTS.md）。
 * 本 package 是 YISHU 的消费方适配器（ACL）：
 *   - wire 形状与错误码在 yishu-contract.ts / client.ts 内收敛，不外泄；
 *   - 场景经能力发现端点只读获取，本项目不落副本、不维护第二套主库；
 *   - 受保护值与完整性重算是本项目侧的正确性资产（integrity.ts），不外包。
 *
 * 这里定义的内部类型是 packages/translate、packages/lexicon、apps/api 消费的稳定面。
 */

export type Lang = 'zh' | 'my' | 'en';

export type Tone = 'DIRECT' | 'FORMAL' | 'POLITE';

export type SceneDomain =
  | 'BUSINESS_NEGOTIATION'
  | 'MARKET_INQUIRY'
  | 'CONTRACT'
  | 'LOGISTICS'
  | 'MEDICAL'
  | 'ADMIN'
  | 'DAILY'
  | 'EMERGENCY';

/**
 * 受保护值类型集合 —— 与 EXT-YISHU YS-02 逐项对齐。
 * 这些值在模型接触到的文本中已被占位符掏空，本项目侧独立重算（integrity.ts）。
 */
export type ProtectedValueType =
  | 'NUMBER'
  | 'UNIT'
  | 'CURRENCY'
  | 'DATE'
  | 'PERCENTAGE'
  | 'STANDARD_CODE'
  | 'PROPER_NOUN'
  | 'CONTACT'
  | 'ADDRESS';

/** 兼容旧名：ProtectedType 即受保护值类型。 */
export type ProtectedType = ProtectedValueType;

/** 请求随行的受保护值（YS-02）：id 供回填核对，value 必须逐字节保真。 */
export interface ProtectedValue {
  readonly id: string;
  readonly value: string;
  readonly type: ProtectedValueType;
}

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';

/**
 * 场景描述符 —— 只读消费。
 * 生效主库在 YISHU；本项目侧的场景编辑（packages/lexicon）只是草稿，
 * 不得被翻译链路当作事实来源。
 */
export interface Scene {
  readonly id: string;
  readonly nameZh: string;
  readonly domain: SceneDomain;
  readonly termScope: readonly string[];
  readonly patternScope: readonly string[];
  readonly defaultTone: Tone;
  readonly honorificLevel: 'ELDER' | 'PEER' | 'SUBORDINATE' | 'OFFICIAL';
  readonly protectedTypes: readonly ProtectedValueType[];
  readonly riskLevel: RiskLevel;
  readonly forbiddenTopics: readonly string[];
  readonly status: 'ACTIVE' | 'DRAFT' | 'DEPRECATED';
  readonly version: number;
}

/** 任务侧上下文（YS-02 的 context）：表达「谁对谁、为什么场景」，不带任务决策。 */
export interface TranslateContext {
  readonly domain?: string;
  readonly taskType?: string;
  readonly audience?: string;
}

export interface TranslateRequest {
  readonly text: string;
  /** 必填。不接受无场景翻译 —— 这是本项目侧策略，不是 YISHU 的要求。 */
  readonly sceneId: string;
  readonly sourceLang: Lang;
  readonly targetLang: Lang;
  readonly toneOverride?: Tone;
  /** 任务侧上下文，透传给 YISHU 作为翻译上下文。 */
  readonly context?: TranslateContext;
  /**
   * 随行受保护值。提供后，本项目侧的完整性重算会逐字节核对
   * 它们在译文中的存在性（见 integrity.ts），不依赖服务方自报。
   */
  readonly protectedValues?: readonly ProtectedValue[];
  /** 本项目侧请求 ID，用于回流关联。 */
  readonly clientRef: string;
}

export type SegmentOrigin =
  | 'TERM_EXACT'
  | 'PATTERN_FILL'
  | 'DOCUMENT_FILL'
  | 'PROTECTED_PASSTHROUGH'
  | 'MT_GENERATED';

export interface Segment {
  readonly source: string;
  readonly target: string;
  readonly origin: SegmentOrigin;
  readonly termId?: string;
  readonly patternId?: string;
  readonly protectedType?: ProtectedValueType;
}

export interface Coverage {
  readonly totalChars: number;
  readonly termHitChars: number;
  readonly patternHitChars: number;
  readonly protectedChars: number;
  readonly generatedChars: number;
  readonly hitRate: number;
}

export interface Validation {
  /** false 时必须整体拒绝返回译文，而不是返回「大致正确」的结果。 */
  readonly placeholderIntact: boolean;
  readonly numbersIntact: boolean;
}

export interface MissRecord {
  readonly text: string;
  readonly frequencyKey: string;
  /** 记录时间与场景 —— 回流统计按窗口/场景过滤的最小数据前提。 */
  readonly occurredAt: Date;
  readonly sceneId: string;
}

export interface TranslateResponse {
  readonly requestId: string;
  readonly clientRef: string;
  readonly segments: readonly Segment[];
  /** 本项目侧由返回分段确定性推导，不采信服务方自报的覆盖率（client.ts）。 */
  readonly coverage: Coverage;
  readonly validation: Validation;
  readonly reviewRequired: boolean;
  readonly reviewReason?: string;
  /** 由 MT_GENERATED 分段在本地派生，供术语表回流（packages/lexicon）。 */
  readonly misses: readonly MissRecord[];
}

export interface MissStat {
  readonly frequencyKey: string;
  readonly sampleTexts: readonly string[];
  readonly count: number;
  readonly scenes: readonly string[];
}

/**
 * YISHU 消费面。场景读取与 missStats 属于能力发现端点：
 * 提供方未声明该能力时，适配器抛 CONTRACT_MISMATCH（不返回空集充数）。
 */
export interface TranslationService {
  translate(req: TranslateRequest): Promise<TranslateResponse>;
  getScene(sceneId: string): Promise<Scene | null>;
  listScenes(): Promise<readonly Scene[]>;
  /** 术语表回流的核心输入。省略范围表示由提供方解释窗口语义（不做本地二次过滤）。 */
  missStats(range?: { from: Date; to: Date; sceneId?: string }): Promise<readonly MissStat[]>;
}

// 能力/版本检查失败与其它提供方失败统一走 errors.ts 的 ProviderFailureError
// （kind = CONTRACT_MISMATCH）—— 只有一套归一化错误形状。
