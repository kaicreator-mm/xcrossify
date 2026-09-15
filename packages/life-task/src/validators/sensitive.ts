/**
 * 隐私红线字段扫描 — AGENTS.md §6 / 任务包 P1-02、P6-04。
 *
 * 普通 v0.2.0 业务存储必须拒绝：password / OTP / 支付凭据 / 银行卡密文 /
 * 护照号与扫描件 / 政府账号凭据。这是「键名维度」的确定性运行时检查，
 * 与 schema 校验同一条路径：命中即整体拒绝（不是剥除），
 * 因为静默丢弃会让上游以为数据已保存。
 *
 * 判定方式：键名归一化（小写 + 去掉非字母数字）后
 *   - 精确匹配 SHORT_EXACT（pin / otp / pan 这类短词，避免子串误伤）；
 *   - 子串匹配 DISTINCTIVE_TOKENS（password / passport 这类长且独特的词）。
 * 归一化后仍无法识别形态的敏感值（如散文里的卡号）不在本层职责内 ——
 * 值级扫描属于 P6-04 的隐私用例范围，不在此处假装覆盖。
 */

/** 归一化后精确匹配（短词，子串匹配会误伤 shipping 里的 pin 等）。 */
const SHORT_EXACT: readonly string[] = [
  'pin',
  'pincode',
  'otp',
  'pwd',
  'cvv',
  'cvc',
  'cvv2',
  'cvc2',
  'pan',
  'iban',
  'ssn',
  'mrz',
  '密码',
  '验证码',
  '支付密码',
  '卡号',
  '护照号',
  '护照号码',
  '身份证',
  '身份证号',
  '银行卡号',
];

/** 归一化后子串匹配（长且独特的词）。 */
const DISTINCTIVE_TOKENS: readonly string[] = [
  'password',
  'passwd',
  'passcode',
  'passport',
  'creditcard',
  'debitcard',
  'bankcard',
  'cardnumber',
  'cardsecret',
  'cardverification',
  'bankaccount',
  'accountnumber',
  'privatekey',
  'secretkey',
  'clientsecret',
  'apikey',
  'accesskey',
  'accesstoken',
  'refreshtoken',
  'sessiontoken',
  'authtoken',
  'bearertoken',
  'otpsecret',
  'totpsecret',
  'onetimepassword',
  'nationalid',
  'socialsecurity',
  'governmentaccount',
  'governmentcredential',
  'governmentlogin',
  'visanumber',
  'credentials',
  'passportscan',
  '护照',
  '短信验证码',
];

/** 扫描上限：超出即判定为拒绝（fail-closed），避免深层/超大输入藏字段。 */
export const DEFAULT_SCAN_DEPTH_LIMIT = 12;
export const DEFAULT_SCAN_NODE_LIMIT = 5000;

export interface SensitiveScanOptions {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

/** 命中记录：path 是输入内的字段位置，field 是原始键名。 */
export interface ProhibitedFieldHit {
  readonly path: string;
  readonly field: string;
}

/** 归一化：小写 + 去掉下划线/连字符/空格/点号。 */
export function normalizeFieldName(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
}

export function isProhibitedFieldName(key: string): boolean {
  const normalized = normalizeFieldName(key);
  if (normalized.length === 0) return false;
  if (SHORT_EXACT.includes(normalized)) return true;
  return DISTINCTIVE_TOKENS.some((token) => normalized.includes(token));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 深度优先扫描输入中的全部键名，返回命中的敏感字段路径。
 * 命中（或超出扫描上限，fail-closed 记一条 `<scan-limit>` 命中）时调用方必须拒绝。
 */
export function scanProhibitedFields(
  input: unknown,
  options: SensitiveScanOptions = {},
): readonly ProhibitedFieldHit[] {
  const maxDepth = options.maxDepth ?? DEFAULT_SCAN_DEPTH_LIMIT;
  const maxNodes = options.maxNodes ?? DEFAULT_SCAN_NODE_LIMIT;
  const hits: ProhibitedFieldHit[] = [];
  let nodes = 0;
  let exceeded = false;

  const walk = (value: unknown, path: string, depth: number): void => {
    if (exceeded) return;
    nodes += 1;
    if (nodes > maxNodes || depth > maxDepth) {
      exceeded = true;
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((el, i) => walk(el, `${path}[${i}]`, depth + 1));
      return;
    }
    if (!isPlainRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const childPath = path === '' ? key : `${path}.${key}`;
      if (isProhibitedFieldName(key)) hits.push({ path: childPath, field: key });
      walk(child, childPath, depth + 1);
    }
  };

  walk(input, '', 0);
  if (exceeded) {
    hits.push({ path: '<scan-limit>', field: '<scan-limit>' });
  }
  return hits;
}

/** 命中列表 → 稳定的拒绝理由（直接用于 ParseResult.issues）。 */
export function prohibitedFieldIssues(hits: readonly ProhibitedFieldHit[]): readonly string[] {
  if (hits.length === 0) return [];
  return hits.map((hit) =>
    hit.field === '<scan-limit>'
      ? '禁止字段扫描超出深度/规模上限：确定性拒绝（可能有未扫描到的敏感字段）'
      : `禁止字段 ${hit.path}：隐私红线字段（${hit.field}）不得进入普通业务存储（AGENTS.md §6）`,
  );
}
