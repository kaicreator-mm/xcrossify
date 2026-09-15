/**
 * P1-06 模型层测试 —— prisma/schema.prisma 的任务域加性迁移审计。
 *
 * 这些断言不连数据库（无需 MM_TEST_DATABASE_URL）：它们读 schema 源码文本，
 * 把「schema 是运行时契约的存储投影」这句话变成可执行的检查。真库侧的存在性/
 * 往返/隔离断言在 prisma-task-repo.contract.test.ts（同一套门控约定）。
 *
 * 覆盖四类必须成立的边界：
 *   1. 加性：表清单 = 既有 core 表（列名逐张冻结，重命名/删除即红）+ 9 张新表；
 *   2. 无本地权威地点表：位置只有 Json 列里的 LocationRef（provider + id + label），
 *      没有坐标/行政区划/地址标量列，也没有 canonical location/POI/address 表；
 *   3. 无凭据列位：9 张新表没有任何 password/OTP/支付凭据/证件号·扫描件/政务账号列；
 *   4. 无损承载：新表列与运行时契约字段一一对得上（TaskStep / TaskPack / EvidenceRef /
 *      UserContext 走双向核对，其余五张走「输入键 ⊆ 列 + 剩余列 ⊆ 生命周期列」）。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  EVIDENCE_REF_LIST_SCHEMA,
  LOCATION_REF_SCHEMA,
  TASK_STEP_STATES,
  createTaskStep,
  parseHelpRequestInput,
  parseReminderInput,
  parseSavedContactInput,
  parseSavedPlaceInput,
  parseTaskCorrectionInput,
  parseTaskPack,
  parseUserContext,
  toUserContextDto,
} from '../src/index.js';

const SCHEMA_PATH = fileURLToPath(new URL('../../../prisma/schema.prisma', import.meta.url));

// ---------------------------------------------------------------------------
// 极简 schema 解析器（只认 model 块、字段行与 @@map，够审计用）
// ---------------------------------------------------------------------------

interface SchemaField {
  readonly name: string;
  readonly column: string;
  readonly type: string;
  readonly baseType: string;
  readonly isList: boolean;
  readonly optional: boolean;
  readonly relation: boolean;
  readonly line: string;
}

interface SchemaModel {
  readonly name: string;
  readonly table: string;
  readonly fields: readonly SchemaField[];
  readonly blockAttributes: readonly string[];
}

const PRISMA_SCALARS = new Set([
  'String',
  'Boolean',
  'Int',
  'BigInt',
  'Float',
  'Decimal',
  'DateTime',
  'Json',
  'Bytes',
]);

function toModel(name: string, body: readonly string[]): SchemaModel {
  let table = name;
  const fields: SchemaField[] = [];
  for (const raw of body) {
    // 去掉行尾注释（schema 里大量中文说明），再解析声明本身
    const line = raw.replace(/\s\/\/.*$/, '').trim();
    if (line.length === 0) continue;
    if (line.startsWith('@@')) {
      const map = /@@map\("([^"]+)"\)/.exec(line);
      if (map?.[1] !== undefined) table = map[1];
      continue;
    }
    const [name2, type] = line.split(/\s+/);
    if (name2 === undefined || type === undefined) continue;
    const baseType = type.replace(/\[\]$/, '').replace(/\?$/, '');
    const map = /@map\("([^"]+)"\)/.exec(line);
    fields.push({
      name: name2,
      column: map?.[1] ?? name2,
      type,
      baseType,
      isList: type.endsWith('[]'),
      optional: type.endsWith('?'),
      relation: !PRISMA_SCALARS.has(baseType),
      line,
    });
  }
  return { name, table, fields, blockAttributes: body.map((raw) => raw.trim()).filter((line) => line.startsWith('@@')) };
}

function parseSchema(source: string): readonly SchemaModel[] {
  const models: SchemaModel[] = [];
  let name: string | null = null;
  let body: string[] = [];
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    const open = /^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{$/.exec(line);
    if (open?.[1] !== undefined) {
      name = open[1];
      body = [];
      continue;
    }
    if (name === null) continue;
    if (line === '}') {
      models.push(toModel(name, body));
      name = null;
      continue;
    }
    body.push(raw);
  }
  return models;
}

const source = readFileSync(SCHEMA_PATH, 'utf8');
const models = parseSchema(source);

function modelOf(table: string): SchemaModel {
  const found = models.find((model) => model.table === table);
  if (found === undefined) throw new Error(`schema 中不存在表：${table}`);
  return found;
}

/** 列（标量字段）名 —— 关系字段不是列。 */
function columnsOf(table: string): readonly string[] {
  return modelOf(table).fields.filter((field) => !field.relation).map((field) => field.column);
}

function fieldOf(table: string, column: string): SchemaField {
  const found = modelOf(table).fields.find((field) => field.column === column);
  if (found === undefined) throw new Error(`表 ${table} 中不存在列：${column}`);
  return found;
}

// ---------------------------------------------------------------------------
// 冻结快照
// ---------------------------------------------------------------------------

/** 既有 core 表的列（P1-06 之前的样子）：任何重命名/删除都会让这张清单对不上。 */
const CORE_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  fact_cards: [
    'id',
    'subject_id',
    'type',
    'provenance',
    'observed_at',
    'recorded_at',
    'observer_id',
    'location',
    'payload',
    'evidence',
    'source_ref',
    'superseded_by',
    'superseded_at',
  ],
  subjects: [
    'id',
    'kind',
    'canonical',
    'aliases',
    'attrs',
    'verified',
    'freshness_override_days',
    'created_at',
  ],
  raw_snapshots: ['id', 'content_type', 'bytes', 'captured_at', 'origin', 'meta'],
  raw_blobs: ['hash', 'content_type', 'bytes'],
  raw_captures: ['id', 'blob_hash', 'origin', 'captured_at', 'metadata'],
  telemetry_events: ['id', 'kind', 'payload', 'created_at'],
  operational_audit_events: [
    'id',
    'kind',
    'event_at',
    'retention_days',
    'expires_at',
    'access_roles',
    'payload',
    'recorded_at',
  ],
  processing_records: [
    'key',
    'source_id',
    'raw_hash',
    'state',
    'attempts',
    'snapshot_id',
    'card_id',
    'skip_reason',
    'failure',
    'created_at',
    'updated_at',
  ],
};

/** 既有 core 表的模型名 ↔ 表名（加性迁移下两个名字都不许改）。 */
const CORE_MODEL_NAMES: Readonly<Record<string, string>> = {
  fact_cards: 'FactCard',
  subjects: 'Subject',
  raw_snapshots: 'RawSnapshot',
  raw_blobs: 'RawBlob',
  raw_captures: 'RawCapture',
  telemetry_events: 'TelemetryEvent',
  operational_audit_events: 'OperationalAuditEvent',
  processing_records: 'ProcessingRecord',
};

/** P1-06 新增的 9 张任务表 —— 模型名与建议前缀（task_* / 领域名词）的对应。 */
const NEW_TABLES: Readonly<Record<string, string>> = {
  user_contexts: 'UserContext',
  task_packs: 'TaskPack',
  task_steps: 'TaskStep',
  task_evidence_refs: 'TaskEvidenceRef',
  saved_places: 'SavedPlace',
  saved_contacts: 'SavedContact',
  reminders: 'Reminder',
  task_corrections: 'TaskCorrection',
  help_requests: 'HelpRequest',
};

/** 服务端列（每张任务表都有的身份/时间戳）—— 不属于运行时字段。 */
const SERVER_COLUMNS = ['user_id', 'created_at', 'updated_at'] as const;

const TASK_TABLES = Object.keys(NEW_TABLES);

/**
 * 自由文本列白名单 —— 六处，一处不多：
 *   - label（收藏地点 / 联系人 / 提醒）与 sim_provider_label 是用户或提供方给的
 *     数据（不是 UI 文案，故不设 *_key 后缀，也不做翻译）；
 *   - note（纠错备注 ≤200）与 summary（协助摘要 ≤1000）是用户自由叙述。
 * 每处入口都先过隐私红线键名扫描（拒绝而非剥除）再按长度上限拒收，见
 * task/repo/records.ts 的 parseWithPrivacyScan 与 context/dto.ts 的同款顺序。
 */
const FREE_TEXT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  user_contexts: ['sim_provider_label'],
  saved_places: ['label'],
  saved_contacts: ['label'],
  reminders: ['label'],
  task_corrections: ['note'],
  help_requests: ['summary'],
};

/** 用户数据型 label 列（与上表同源，单独列出便于阅读「键 vs 数据」的边界）。 */
const USER_DATA_LABEL_COLUMNS = [
  'reminders.label',
  'saved_contacts.label',
  'saved_places.label',
  'user_contexts.sim_provider_label',
] as const;

/** 凭据类列位模式（AGENTS.md §6 的拒绝清单；9 张新表必须一处不沾）。 */
const PROHIBITED_COLUMN_PATTERN =
  /(password|passwd|passcode|otp|totp|pin|cvv|cvc|card_?number|pan_?number|iban|swift|bank_?account|account_?number|secret|credential|passport_?number|passport_?scan|licence_?number|license_?number|ssn|tax_?id|token)/i;

/** 本地地址/坐标类标量列模式（权威在 City Location Platform）。 */
const LOCAL_ADDRESS_COLUMN_PATTERN =
  /(lat|latitude|longitude|lng|coord|geohash|geo_?point|street|address|addr|postal|postcode|zip|admin_?area|ward|township|prefecture|municipality)/i;

/** 语言中性键后缀（文案一律经 key 走 UI 词典，schema 不存译文）。 */
const LANGUAGE_NEUTRAL_KEY_COLUMNS = ['title_key', 'label_key'] as const;

function leafPaths(value: unknown, prefix = '', stopAt: readonly string[] = []): string[] {
  if (prefix !== '' && stopAt.includes(prefix)) return [prefix];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [prefix];
  const out: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out.push(...leafPaths(child, prefix === '' ? key : `${prefix}.${key}`, stopAt));
  }
  return out;
}

/** 运行时字段名 → 存储列名（snake_case），映射本身是 P1-07 的职责，这里只校验一一名对应。 */
function toSnake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function withoutServerColumns(columns: readonly string[]): string[] {
  return columns.filter((column) => !(SERVER_COLUMNS as readonly string[]).includes(column));
}

// ---------------------------------------------------------------------------
// 1. 加性迁移
// ---------------------------------------------------------------------------

describe('P1-06 加性迁移：表清单', () => {
  it('schema 里的表集合 = 既有 core 表 + 9 张新任务表（不多不少）', () => {
    const tables = models.map((model) => model.table).sort();
    expect(tables).toEqual([...Object.keys(CORE_TABLE_COLUMNS), ...TASK_TABLES].sort());
  });

  it('9 张新表的模型名与表名符合既有 snake_case 约定', () => {
    for (const [table, modelName] of Object.entries(NEW_TABLES)) {
      expect(modelOf(table).name, `表 ${table} 的模型名`).toBe(modelName);
      expect(table).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('既有 core 表的列名逐张冻结：未被重命名、未被删除', () => {
    for (const [table, expected] of Object.entries(CORE_TABLE_COLUMNS)) {
      expect(columnsOf(table), `表 ${table} 的列`).toEqual(expected);
    }
  });

  it('既有 core 表仍是独立模型，模型名与表名都未被改写', () => {
    for (const [table, modelName] of Object.entries(CORE_MODEL_NAMES)) {
      expect(modelOf(table).name, `表 ${table} 的模型名`).toBe(modelName);
    }
  });

  it('任务域外键只指向同一批新表（不跨回 core 表，也不新建跨域耦合）', () => {
    const newModelNames = new Set(Object.values(NEW_TABLES));
    for (const table of TASK_TABLES) {
      for (const relation of modelOf(table).fields.filter((field) => field.relation)) {
        expect(
          newModelNames.has(relation.baseType),
          `${table}.${relation.name} 的外键指向了任务域之外的模型：${relation.baseType}`,
        ).toBe(true);
      }
    }
  });

  it('不新增级联删除：外键一律 Restrict（历史不因主行消失被静默清除）', () => {
    const cascades = models.flatMap((model) =>
      model.fields
        .filter((field) => /onDelete:\s*Cascade/.test(field.line))
        .map((field) => `${model.table}.${field.name}`),
    );
    expect(cascades).toEqual([]);
    const stepPackRelation = modelOf('task_steps').fields.find((field) => field.name === 'pack');
    expect(stepPackRelation?.line).toContain('onDelete: Restrict');
  });
});

// ---------------------------------------------------------------------------
// 2. 无本地权威地点表 —— 只有 LocationRef
// ---------------------------------------------------------------------------

describe('P1-06 位置边界：只有 LocationRef，无本地主数据', () => {
  it('不存在 canonical location / POI / address 主数据表', () => {
    const suspicious = models
      .map((model) => model.table)
      .filter((table) => /(location|locality|poi|place_?master|address|geocode|gazetteer)/i.test(table))
      // saved_places 是「用户收藏的 LocationRef」，不是地点主数据（下一用例证明）
      .filter((table) => table !== 'saved_places');
    expect(suspicious).toEqual([]);
  });

  it('任何表都没有坐标 / 行政区划 / 地址标量列', () => {
    const violations = models.flatMap((model) =>
      model.fields
        .filter((field) => !field.relation && LOCAL_ADDRESS_COLUMN_PATTERN.test(field.column))
        .map((field) => `${model.table}.${field.column}`),
    );
    expect(violations).toEqual([]);
  });

  it('位置列只有 Json（LocationRef 引用），清单冻结', () => {
    const locationColumns = models.flatMap((model) =>
      model.fields
        .filter((field) => !field.relation && /_location$|^location$/.test(field.column))
        .map((field) => ({ table: model.table, column: field.column, type: field.type })),
    );
    expect(locationColumns).toEqual([
      // 既有 core 列（P0 时期就在，本任务未触碰）
      { table: 'fact_cards', column: 'location', type: 'Json?' },
      // P1-06 新增：三个生活锚点 + 收藏地点 + 协助位置
      { table: 'user_contexts', column: 'current_location', type: 'Json?' },
      { table: 'user_contexts', column: 'home_location', type: 'Json?' },
      { table: 'user_contexts', column: 'office_location', type: 'Json?' },
      { table: 'saved_places', column: 'location', type: 'Json' },
      { table: 'help_requests', column: 'location', type: 'Json?' },
    ]);
  });

  it('LocationRef 的字段面就是列里能装下的全部：provider + id + label?', () => {
    // 运行时契约（context/location-ref.ts）：没有坐标、行政区划或本地归一化结果
    expect(Object.keys(LOCATION_REF_SCHEMA.parse({ provider: 'p', id: 'i' })).length).toBeGreaterThan(0);
    const shape = LOCATION_REF_SCHEMA.parse({ provider: 'city-location', id: 'poi-1', label: '仰光' });
    expect(shape).toMatchObject({ ok: true });
    if (!shape.ok) return;
    expect(Object.keys(shape.value).sort()).toEqual(['id', 'label', 'provider']);
    // 多给的坐标不会被承载：sObject 剥除未声明键 —— 声明面之外无处可存
    const withCoords = LOCATION_REF_SCHEMA.parse({
      provider: 'city-location',
      id: 'poi-1',
      latitude: 16.8,
      address: 'No.1 Main St',
    });
    expect(withCoords).toMatchObject({ ok: true });
    if (!withCoords.ok) return;
    expect(Object.keys(withCoords.value)).not.toContain('latitude');
    expect(Object.keys(withCoords.value)).not.toContain('address');
  });
});

// ---------------------------------------------------------------------------
// 3. 隐私红线：无凭据列位、无证件号列位、自由文本白名单 + 语言中性键
// ---------------------------------------------------------------------------

describe('P1-06 隐私红线与语言中性', () => {
  it('9 张新表没有任何凭据类列位', () => {
    const violations = TASK_TABLES.flatMap((table) =>
      columnsOf(table)
        .filter((column) => PROHIBITED_COLUMN_PATTERN.test(column))
        .map((column) => `${table}.${column}`),
    );
    expect(violations).toEqual([]);
  });

  it('证件只存类别：reminders 只有 document_type，无号码 / 扫描件 / 签发机构列', () => {
    expect(fieldOf('reminders', 'document_type').line).toContain('String?');
    const documentColumns = columnsOf('reminders').filter((column) => /document|passport|visa|scan/.test(column));
    expect(documentColumns).toEqual(['document_type']);
  });

  it('自由文本列只有白名单里那六处，没有隐性文本列', () => {
    const actual: Record<string, string[]> = {};
    for (const table of TASK_TABLES) {
      const textish = columnsOf(table).filter((column) =>
        /(note|summary|label|text|message|body|content|title|description|comment)$/.test(column),
      );
      if (textish.length > 0) actual[table] = textish;
    }
    expect(actual).toEqual(FREE_TEXT_COLUMNS);
  });

  it('展示文案一律语言中性 key：没有 title/message/text 这类裸文案列', () => {
    const bareCopy = TASK_TABLES.flatMap((table) =>
      columnsOf(table)
        .filter((column) => /^(title|message|text|description|body|content|comment)$/.test(column))
        .map((column) => `${table}.${column}`),
    );
    expect(bareCopy).toEqual([]);

    // label 列只允许出现在「用户/提供方给的数据」那四处（不是 UI 文案）
    const labelColumns = TASK_TABLES.flatMap((table) =>
      columnsOf(table)
        .filter((column) => /label$/.test(column))
        .map((column) => `${table}.${column}`),
    ).sort();
    expect(labelColumns).toEqual([...USER_DATA_LABEL_COLUMNS].sort());

    // key 列真实存在（任务包 / 步骤标题、证据标签）
    expect(columnsOf('task_packs')).toContain('title_key');
    expect(columnsOf('task_steps')).toContain('title_key');
    expect(columnsOf('task_evidence_refs')).toContain('label_key');
    for (const column of LANGUAGE_NEUTRAL_KEY_COLUMNS) {
      expect(column).toMatch(/_key$/);
    }
  });

  it('不存可推导状态：task_packs 没有 status / progress / 计数列', () => {
    const derived = columnsOf('task_packs').filter((column) =>
      /(status|progress|percent|ratio|is_complete|complete|count|current_step|done)/.test(column),
    );
    expect(derived).toEqual([]);
    // 进度由 summarizeTaskPack 读取时现算 —— 落库的状态只有步骤状态本身
    expect(columnsOf('task_steps')).toContain('state');
  });
});

// ---------------------------------------------------------------------------
// 4. 无损承载运行时契约
// ---------------------------------------------------------------------------

describe('P1-06 运行时契约对齐（无损承载）', () => {
  it('TaskStep：列面与 createTaskStep 的字段一一对应（blockedReason 仅 BLOCKED 可空）', () => {
    const created = createTaskStep({ id: 's1', packId: 'p1', order: 1, titleKey: 'step.one' });
    expect(created).toMatchObject({ ok: true });
    if (!created.ok) return;
    const runtimeColumns = Object.keys(created.value).map(toSnake).sort();
    const stored = withoutServerColumns(columnsOf('task_steps')).sort();
    expect(stored).toEqual(runtimeColumns);

    // 四态词表由运行时收口，列只是字符串；阻塞理由只有 BLOCKED 非空
    expect(TASK_STEP_STATES).toEqual(['TODO', 'IN_PROGRESS', 'DONE', 'BLOCKED']);
    expect(fieldOf('task_steps', 'state').baseType).toBe('String');
    expect(fieldOf('task_steps', 'state').optional).toBe(false);
    expect(fieldOf('task_steps', 'blocked_reason').line).toContain('String?');
  });

  it('TaskPack：列面与 parseTaskPack 的字段一致，steps 是关系不是列', () => {
    const parsed = parseTaskPack({
      id: 'p1',
      version: 1,
      titleKey: 'pack.first72',
      steps: [{ id: 's1', packId: 'p1', order: 1, titleKey: 'step.one', state: 'TODO', blockedReason: null }],
    });
    expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok) return;
    const { steps, ...packFields } = parsed.value;
    expect(Array.isArray(steps)).toBe(true);
    expect(withoutServerColumns(columnsOf('task_packs')).sort()).toEqual(Object.keys(packFields).map(toSnake).sort());
    expect(modelOf('task_packs').fields.filter((field) => field.relation).map((field) => field.name)).toEqual([
      'steps',
    ]);
  });

  it('TaskEvidenceRef：列面与 EvidenceRef 一致，observedAt 可空 = UNKNOWN 语义', () => {
    const parsed = EVIDENCE_REF_LIST_SCHEMA.parse([
      {
        evidenceId: 'card-1',
        kind: 'CONNECTIVITY',
        sourceRef: 'https://example.invalid/carrier',
        observedAt: null,
        expiresAt: null,
        labelKey: 'evidence.operator.coverage',
      },
    ]);
    expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok) return;
    const ref = parsed.value[0];
    expect(ref).toBeDefined();
    if (ref === undefined) return;

    const stored = withoutServerColumns(columnsOf('task_evidence_refs')).filter(
      // 行 id 由服务端生成，不属于 EvidenceRef 契约（evidenceId 才是外部稳定 ID）
      (column) => !['pack_id', 'step_id', 'id'].includes(column),
    );
    expect(stored.sort()).toEqual(Object.keys(ref).map(toSnake).sort());

    // observed_at 可空：时间不明必须能显式落 NULL（不得伪造观测时间）
    expect(fieldOf('task_evidence_refs', 'observed_at').line).toContain('DateTime?');
    expect(fieldOf('task_evidence_refs', 'expires_at').line).toContain('DateTime?');
    // 只存引用：表里没有证据本体的列位（本体在 core 存档/卡片）
    const payloads = columnsOf('task_evidence_refs').filter((column) =>
      /(payload|body|bytes|blob|snapshot|hash|content)/.test(column),
    );
    expect(payloads).toEqual([]);
  });

  it('UserContext：DTO 的每个叶子字段都在列上有落点（无丢失、无多出）', () => {
    const parsed = parseUserContext({
      preferredLanguage: 'zh-CN',
      nationality: 'MM',
      arrivalDate: '2026-09-01',
      locations: { current: { provider: 'city-location', id: 'poi-a' }, home: null, office: null },
      sim: { state: 'READY', providerLabel: 'Mytel' },
      payment: { state: 'IN_PROGRESS', availableMethods: ['CASH', 'BANK_CARD'] },
    });
    expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok) return;

    const dto = toUserContextDto(parsed.value);
    const leafToColumn: Readonly<Record<string, string>> = {
      preferredLanguage: 'preferred_language',
      nationality: 'nationality',
      arrivalDate: 'arrival_date',
      'locations.current': 'current_location',
      'locations.home': 'home_location',
      'locations.office': 'office_location',
      'sim.state': 'sim_state',
      'sim.providerLabel': 'sim_provider_label',
      'payment.state': 'payment_state',
      'payment.availableMethods': 'payment_methods',
    };
    const leaves = leafPaths(dto, '', ['locations.current', 'locations.home', 'locations.office']).sort();
    expect(leaves).toEqual(Object.keys(leafToColumn).sort());
    const mapped = leaves.map((leaf) => leafToColumn[leaf]).sort();
    expect(withoutServerColumns(columnsOf('user_contexts')).sort()).toEqual(mapped);

    // 就绪度与语言词汇由运行时收口，列只是字符串（无 Prisma enum 第二套词表）
    expect(fieldOf('user_contexts', 'sim_state').baseType).toBe('String');
    expect(fieldOf('user_contexts', 'payment_methods').isList).toBe(true);
    expect(fieldOf('user_contexts', 'preferred_language').line).not.toContain('@default');
  });

  it('其余五张表：输入键都在列上，剩余列都是有迹可循的服务端 / 生命周期列', () => {
    const cases: ReadonlyArray<{
      table: string;
      input: unknown;
      parse: (input: unknown) => { ok: boolean };
      /** 不在样例输入里、但由服务端生成或由状态机推进的列（每张表逐一列清）。 */
      unfilled: readonly string[];
    }> = [
      {
        table: 'saved_places',
        input: { kind: 'HOME', location: { provider: 'city-location', id: 'poi-1' }, label: '家' },
        parse: parseSavedPlaceInput,
        unfilled: [],
      },
      {
        table: 'saved_contacts',
        input: { kind: 'LANDLORD', label: '房东', phoneNumber: '0912345678' },
        parse: parseSavedContactInput,
        unfilled: [],
      },
      {
        // label 是可选列（sOptional：要么给字符串，要么整键不出现）
        table: 'reminders',
        input: { kind: 'DOCUMENT_EXPIRY', dueAt: '2027-01-01', documentType: 'PASSPORT' },
        parse: parseReminderInput,
        unfilled: ['label', 'status', 'completed_at'],
      },
      {
        table: 'task_corrections',
        input: { packId: 'p1', reason: 'STALE' },
        parse: parseTaskCorrectionInput,
        unfilled: ['step_id', 'note', 'status', 'resolved_at'],
      },
      {
        table: 'help_requests',
        input: { summary: '需要人工协助', location: null, preferredLanguage: 'zh-CN' },
        parse: parseHelpRequestInput,
        unfilled: ['pack_id', 'step_id', 'status', 'resolved_at'],
      },
    ];

    for (const testCase of cases) {
      const parsed = testCase.parse(testCase.input);
      expect(parsed.ok, `${testCase.table} 的样例输入应通过校验`).toBe(true);
      if (!parsed.ok) continue;
      const inputColumns = Object.keys(testCase.input as Record<string, unknown>).map(toSnake);
      const stored = withoutServerColumns(columnsOf(testCase.table));
      // 输入键必须都能落到列上（没有在存储层无处安放的运行时字段）
      expect(inputColumns.filter((column) => !stored.includes(column))).toEqual([]);
      // 剩余列只能是 id 与上面列清的列
      const remaining = stored.filter((column) => !inputColumns.includes(column));
      expect(remaining.sort(), `${testCase.table} 的额外列`).toEqual(['id', ...testCase.unfilled].sort());
    }
  });

  it('每张新表都按 user_id 收敛：复合主键首列是 user_id，单行表则以 user_id 为主键', () => {
    for (const table of TASK_TABLES) {
      const model = modelOf(table);
      const userColumn = model.fields.find((field) => field.column === 'user_id');
      expect(userColumn, `${table} 缺少 user_id 列`).toBeDefined();
      const composite = model.blockAttributes.find((attribute) => attribute.startsWith('@@id'));
      if (composite !== undefined) {
        // @@id 写的是字段名，第一个成员必须解析到 user_id 列
        const members = /@@id\(\[([^\]]+)\]\)/.exec(composite)?.[1]?.split(',').map((item) => item.trim()) ?? [];
        const firstMember = members[0];
        expect(firstMember, `${table} 的 @@id`).toBeDefined();
        const firstField = model.fields.find((field) => field.name === firstMember);
        expect(firstField?.column, `${table} 的复合主键首列`).toBe('user_id');
      } else {
        expect(userColumn?.line, `${table} 的 user_id 应是单列主键`).toContain('@id');
      }
    }
  });
});
