# xcrossify PRD v0.2.0 Final
## Myanmar Foreign Life Task Hub
### First 72 Hours + Resident Essentials

**Status:** Final PRD baseline for L2 / Task DAG / Codex implementation  
**Current code baseline:** 0.1.0  
**Target release:** 0.2.0  
**Date:** 2026-09-11  
**Primary implementation environment:** Codex  
**Repository style:** TypeScript / pnpm monorepo  

---

# 1. Executive Summary

`xcrossify` 是面向华人及其他外国人在缅甸生活、工作、经商和旅行的 **AI-native Life Task Hub**。

长期方向：

```text
Myanmar Foreign Life Domain Harness
+ Life Task Hub
+ Foreign Access Bridge
```

但 v0.2.0 **不建设完整通用平台**。

v0.2.0 的目标是通过少量真实、高频、高价值任务证明：

> 一个外国人在缅甸，可以从“我要完成什么”开始，在一个统一入口中获得可靠事实、跨语言帮助、明确下一步、外部工具交接，并持续完成任务。

v0.2.0 聚焦两个 Task Pack：

```text
A. First 72 Hours
B. Resident Essentials
```

支撑服务：

```text
City Location Platform
YISHU
CrawlKit
```

产品自己拥有：

```text
Foreigner-centric Task
Context
Workflow
Evidence Requirement
Constraint
Validation
Actionability
Task Progress
Foreign Access L0/L1
```

---

# 2. Problem

外国人在缅甸完成现实生活任务时，通常需要跨越多个系统：

- 缅文网站；
- 本地 App；
- 地图；
- 电话 / Viber / Messenger；
- 政府或运营商页面；
- 本地商家；
- 新闻与公开信息；
- 翻译工具；
- 多个碎片化信息源。

用户真实目标并不是：

```text
打开哪个 App？
```

而是：

```text
我要去酒店
我要办 SIM
我要换钱
我要交房租
我要找维修人员
这条新闻会不会影响我今天出行
```

现有通用搜索、地图、翻译和聊天机器人分别解决局部问题，但不会自然形成：

```text
Goal
→ Context
→ Reliable Evidence
→ Decision
→ Action
→ Progress
```

xcrossify 的产品价值就在于补上这一层。

---

# 3. Product Positioning

## 3.1 One-line Definition

> **xcrossify 是外国人在缅甸生活的任务中心：它把用户目标转换成可执行任务，组合可靠的本地事实、翻译、公开信息和外部工具，帮助用户安全地完成下一步。**

---

## 3.2 Product Formula

```text
Foreign User
    ↓
Life Task Hub
    ↓
Minimal Domain Harness
    ↓
Evidence + Constraints + Validation
    ↓
Foreign Access Bridge
    ↓
City Location / YISHU / CrawlKit / External Tools
    ↓
Action / Progress / Result
```

---

# 4. Audience

## 4.1 Primary Beachhead

v0.2.0 主要优化：

```text
进入缅甸 0–90 天的外国用户
```

优先：

1. 中文用户；
2. 短期商务用户；
3. 新长期居住者。

---

## 4.2 English Compatibility

英语为一等兼容语言。

原则：

```text
Same Task Semantics
Different Presentation
```

不得建立：

```text
Chinese Workflow
English Workflow
```

两套重复业务逻辑。

---

## 4.3 Explicitly Not Optimized

v0.2.0 不重点优化：

- 大众观光游客；
- 已长期生活多年的复杂 expat；
- 专业法律 / 税务 / 投资需求；
- 企业 relocation 管理；
- 缅甸本地居民。

架构允许后续扩展，但当前不为其增加产品复杂度。

---

# 5. Product Principles

## P1 — Task-first, Not Chat-first

用户从“要完成什么”开始。

Chat 是输入方式之一，不是产品结构。

---

## P2 — Task-first, Not Form-first

交互组合：

```text
Quick Actions
+ Chat
+ Search
+ Contextual Form
```

只有结构化输入显著提升准确性时才展示表单。

---

## P3 — Evidence before Confidence

重要事实必须能表达：

- 来源；
- 时间；
- freshness；
- uncertainty；
- unknown。

---

## P4 — Unknown stays Unknown

没有可靠信息时：

```text
UNKNOWN
```

不得让 LLM 补全事实。

---

## P5 — External Capabilities Stay External

xcrossify 不重复建设：

- Location Master；
- Translation Engine；
- Crawler Runtime。

---

## P6 — Action over Content

优先输出：

```text
Copy
Translate
Open
Call
Save
Complete
Need Help
```

而不是长篇 AI 文本。

---

## P7 — Real Task before Framework

v0.2.0 必须先实现真实 Task，再抽象最少必要 primitive。

禁止先建设通用 Harness Engine。

---

# 6. Product Scope

v0.2.0 只有两个核心 Task Pack。

```text
First 72 Hours
Resident Essentials
```

它们共享：

- User Context；
- Task Progress；
- Action Card；
- Evidence；
- Validation；
- Saved Places；
- Translation；
- External Handoff；
- Corrections；
- Human Help。

---

# 7. Task Pack A — First 72 Hours

## 7.1 Goal

解决外国用户刚进入缅甸最重要的一组现实任务。

这是 v0.2.0 的主 vertical slice。

---

## 7.2 Task A1 — Get Connected

支持：

- SIM / eSIM / local SIM 基础指引；
- 手机数据与网络基础准备；
- 运营商页面 / App 打开；
- 缅文 UI / 提示理解；
- 客服沟通翻译。

输出：

```text
Action Card
├── What you need
├── Recommended next step
├── Evidence / freshness
├── [Translate]
├── [Copy]
├── [Open]
└── [Mark Complete]
```

不做：

- 运营商账号代理；
- OTP；
- 自动购买套餐。

---

## 7.3 Task A2 — Get to Destination

目标：

```text
Airport / Bus station / current place
→ Hotel / Home / Office / destination
```

City Location 提供：

- LocationRef；
- canonical place；
- address；
- multilingual names；
- POI；
- provenance / freshness。

xcrossify 提供：

- foreign-user-oriented explanation；
- transport options；
- destination Action Card；
- local-language address handoff；
- current disruption overlay；
- translation support。

不重新 canonicalize 地点。

---

## 7.4 Task A3 — Money

提供：

- 现金准备；
- 常见支付方式说明；
- 用户当前是否具备基本支付条件；
- 换汇相关地点；
- fresh evidence 下的基础信息。

不得：

- 自动支付；
- 存支付凭证；
- 存 OTP；
- 将过期汇率描述为 current；
- 提供投资建议。

---

## 7.5 Task A4 — Communicate

典型场景：

- Taxi；
- Hotel；
- Landlord；
- Merchant；
- Repair；
- Service Counter。

实际翻译统一通过 YISHU。

xcrossify 只负责：

```text
Scenario
Audience Context
Task Context
Protected Values
Validation
Presentation
```

---

## 7.6 Task A5 — Current Situation

CrawlKit 负责：

```text
Retrieval
Crawling
Extraction
Raw Evidence
```

xcrossify 只判断：

```text
Does this affect this foreign user?
Where?
When?
How serious?
What should the user do?
```

示例：

```text
Road disruption
→ user plans airport trip
→ display warning in that task
```

不建立普通新闻 Feed 作为 v0.2.0 核心。

---

# 8. Task Pack B — Resident Essentials

目标：

> 用很小的新增范围验证用户是否会在 First 72 Hours 之后继续回来使用。

---

## 8.1 Task B1 — Housing & Bills

支持：

- rent；
- electricity；
- water；
- internet；
- landlord communication；
- account / address references。

允许：

```text
View
Prepare
Copy
Translate
Open
Mark Complete
```

不代理支付。

---

## 8.2 Task B2 — Connectivity

First Arrival SIM 的长期延续：

- top-up guidance；
- data package guidance；
- provider access；
- customer service translation；
- saved provider context。

不自动操作运营商账户。

---

## 8.3 Task B3 — Local Service / Repair

首批类别：

- AC repair；
- plumbing；
- internet repair；
- appliance repair；
- moving；
- cleaning；
- water delivery。

流程：

```text
Problem
→ Structured Problem Description
→ Relevant Service
→ Communication Support
→ Contact / Open / Copy
→ Outcome
→ Feedback
```

不建设通用 marketplace。

---

## 8.4 Task B4 — Document Reminders

支持：

- passport expiry；
- stay / visa expiry；
- user-defined important deadlines。

仅保存必要 reminder 信息。

不得存：

- passport number；
- scan；
- credentials。

提供：

```text
Reminder
Checklist
Evidence / Official Link
```

不做确定性法律建议，不自动提交政府网站。

---

# 9. User Context Capsule

## 9.1 Goal

减少重复输入，提高跨 Task 连续性。

---

## 9.2 Minimal Model

```ts
interface UserContext {
  id: string;
  preferredLanguage: 'zh-CN' | 'en';

  nationality?: string;
  arrivalDate?: string;

  currentCityLocationId?: string;
  homeLocationId?: string;
  officeLocationId?: string;

  hasLocalSim?: boolean;
  paymentReadiness?: 'UNKNOWN' | 'CASH_ONLY' | 'LOCAL_READY' | 'MIXED';
}
```

---

## 9.3 Non-goal

不是：

- CRM；
- advertising profile；
- behavioral identity graph。

---

# 10. Task Model

## 10.1 Task Pack

```ts
interface TaskPack {
  id: string;
  type: 'FIRST_72_HOURS' | 'RESIDENT_ESSENTIALS';
  status: 'TODO' | 'IN_PROGRESS' | 'DONE' | 'BLOCKED';
  progress: number;
}
```

---

## 10.2 Task Step

```ts
interface TaskStep {
  id: string;
  taskPackId: string;
  key: string;
  status: 'TODO' | 'IN_PROGRESS' | 'DONE' | 'BLOCKED';

  input?: unknown;
  result?: unknown;
  blockedReason?: string;

  completedAt?: string;
}
```

---

## 10.3 Resume

用户重新打开系统时应优先看到：

```text
Continue where you left off
```

而不是从零开始。

---

# 11. Action Card

Action Card 是 v0.2.0 最重要的 UI primitive。

```ts
interface ActionCard {
  id: string;
  title: string;
  summary?: string;

  actions: Action[];

  evidence?: EvidenceSummary[];
  freshness?: FreshnessLabel;
  warning?: string;
}
```

动作至少支持：

```text
COPY
TRANSLATE
OPEN_URL
OPEN_MAP
CALL
SAVE
MARK_COMPLETE
NEED_HELP
```

---

# 12. Saved Places & Contacts

## 12.1 Saved Places

仅保存外部 LocationRef：

```text
Home
Office
Hotel
Regular Place
```

不得复制 City Location 主数据。

---

## 12.2 Saved Contacts

支持：

- Landlord；
- local helper；
- repair provider；
- regular service contact。

只保留用户明确保存的信息。

---

# 13. Recurring Tasks

轻量支持：

- Rent；
- Internet；
- SIM/data；
- Document expiry。

v0.2.0 需要：

```text
Due Soon
This Month
Completed
```

不需要通用 Scheduler Engine。

---

# 14. Minimal Domain Harness

v0.2.0 只实现经过真实任务证明有必要的 primitive。

---

## 14.1 Workflow — KEEP

Workflow 是：

```text
ordered task logic
```

不是通用 DSL。

首版可以使用 typed TypeScript definition。

---

## 14.2 Constraint — KEEP

例：

```text
cannot claim current if evidence stale
cannot suggest payment completion without user confirmation
cannot translate protected value incorrectly
```

必须由确定性代码执行。

---

## 14.3 Evidence Requirement — KEEP

定义某个结果必须拥有什么证据。

例如：

```text
Airport disruption warning
requires:
- source
- fetchedAt
- affected location
```

---

## 14.4 Validator — KEEP

检查：

- evidence；
- freshness；
- protected values；
- required inputs；
- unsupported claims。

---

## 14.5 Evaluation Scenario — KEEP

测试真实场景，不建设平台。

---

## 14.6 Simple Decision Table — LIMITED

需要 Rule 时：

```text
typed table / deterministic function
```

不建设 Rules Engine。

---

## 14.7 Deferred

v0.2.0 不实现：

- Generic Workflow Engine；
- Generic Rules Engine；
- Decision Model Framework；
- Pattern Engine；
- Technique Framework；
- Case → Rule automation；
- Replay Platform。

---

# 15. Foreign Access Bridge

目标：

> 让中文/英文用户在不理解缅文软件的情况下，也能继续现实任务。

---

## 15.1 v0.2.0 Levels

### L0 — Guide

SHIP。

提供：

- steps；
- screenshots/text explanation where available；
- field meaning；
- warnings。

---

### L1 — Translated Handoff

SHIP。

提供：

```text
Prepare
Copy
Translate
Open
```

例如：

- 复制缅文地址；
- 复制维修问题；
- 打开运营商页面；
- 打开地图；
- 打开目标 App / Website。

---

### L2 — Context Handoff

Contract only。

只定义安全的数据交接能力。

不承诺具体第三方一定支持。

---

### L3 — Form Proxy

Deferred。

---

### L4 — Assisted Interaction

Out of scope。

---

### L5 — Native Action

Out of scope。

如果未来存在正式 API / OAuth / 商业合作，可重新评估。

---

# 16. Public Service Boundaries

## 16.1 City Location Platform

### Own

- Place / POI；
- Address；
- Geometry；
- Administrative hierarchy；
- search / resolve；
- multilingual place names；
- location provenance；
- freshness。

### xcrossify Consume

```text
LocationRef
Display Name
Address
Nearby POI
Provenance
Freshness
```

### xcrossify Must Not Own

- canonical location identity；
- geometry master；
- address master；
- POI master。

---

# 17. YISHU Boundary

YISHU 是唯一正式 translation execution service。

### YISHU Own

- translation execution；
- language processing；
- model/provider；
- translation-specific quality machinery。

### xcrossify Own

- Task scenario；
- Audience Context；
- Domain Context；
- Protected Values；
- task-specific validation；
- result presentation；
- task continuation。

现有 `translation-client` 可保留 package 名，在 v0.2.0 作为 YISHU adapter。

---

# 18. CrawlKit Boundary

CrawlKit 是唯一正式 public-web acquisition service。

### CrawlKit Own

- Crawling；
- anti-crawl；
- browser acquisition；
- retrieval；
- generic extraction；
- raw evidence acquisition；
- source-level technical health。

### xcrossify Own

- foreign-user relevance；
- task impact；
- actionability；
- evidence requirements；
- user-facing warning。

现有 `crawler-client` 作为 CrawlKit adapter 演进。

---

# 19. city-atlas Relationship

```text
city-atlas
City-centric
"What is this city?"

xcrossify
Foreigner-centric
"What should I do here?"
```

两者可共享：

- City Location；
- CrawlKit Evidence；
- 公共事实服务。

但：

```text
city-atlas
不得拥有 Foreigner Task Hub

xcrossify
不得重新建设 City World Model
```

---

# 20. Current Situation Model

```ts
interface ForeignUserImpact {
  affectedTaskTypes: string[];
  affectedLocationIds: string[];

  severity: 'INFO' | 'NOTICE' | 'IMPORTANT' | 'CRITICAL';
  actionability: 'NONE' | 'CHECK' | 'PREPARE' | 'ACT';

  effectiveAt?: string;
  expiresAt?: string;

  evidenceRefs: string[];
}
```

只为 Task 服务。

不做通用新闻内容平台。

---

# 21. Evidence Model

xcrossify 不复制上游完整内容。

只保存最小引用与审计信息。

```ts
interface ExternalEvidenceRef {
  provider: 'CITY_LOCATION' | 'YISHU' | 'CRAWLKIT' | 'LOCAL';
  externalId?: string;
  url?: string;

  observedAt?: string;
  fetchedAt?: string;

  freshness?: 'CURRENT' | 'AGING' | 'STALE' | 'UNKNOWN';
}
```

需要永久保存的原始材料继续走既有 Archive / Raw evidence 机制。

---

# 22. Correction Capture

v0.2.0 不做自动 Rule Learning。

仅保存：

```ts
interface UserCorrection {
  taskRunId: string;
  taskStepId?: string;

  reason:
    | 'STALE'
    | 'WRONG_PLACE'
    | 'TRANSLATION'
    | 'NOT_APPLICABLE'
    | 'INCOMPLETE'
    | 'OTHER';

  note?: string;
}
```

未来真实数据足够后再做：

```text
Case
→ Pattern
→ Rule Candidate
```

---

# 23. Human Help Handoff

当 self-service 无法完成：

```text
Need Help
```

允许把必要任务上下文传给人工服务。

最小信息：

```text
task type
location
language
problem summary
preferred contact method
```

不得自动带入：

- OTP；
- password；
- payment credential；
- document scan。

---

# 24. Public UX

## 24.1 Home

中文：

```text
你现在在缅甸需要做什么？

[刚到缅甸]
[找地方 / 出行]
[翻译沟通]
[换钱 / 支付准备]
[住房与账单]
[找维修 / 服务]
[重要动态]
[其它]

[直接输入你的问题……]
```

英文：

```text
What do you need to do in Myanmar?

[I'm new here]
[Go somewhere]
[Translate / communicate]
[Money]
[Housing & bills]
[Find local help]
[Important updates]
[Other]

[Tell me what you need…]
```

---

## 24.2 Resume

首页优先展示：

```text
Continue your tasks
```

---

## 24.3 Task Workspace

```text
Task title
Progress

Context
Current Step

Important Facts
Evidence / Freshness

Action Card

[Complete]
[Need Help]
```

---

# 25. Operator UI

v0.2.0 只做最小 Operator UI。

支持：

- validation failure；
- stale evidence；
- user correction；
- unresolved task；
- human help request。

不做完整：

```text
Harness Admin
Rule Studio
Knowledge Studio
Evaluation Platform
```

---

# 26. API Direction

建议新增：

```text
GET    /api/context
PUT    /api/context

GET    /api/task-packs
POST   /api/task-packs
GET    /api/task-packs/:id
POST   /api/task-packs/:id/steps/:stepId/complete

GET    /api/saved-places
POST   /api/saved-places

GET    /api/saved-contacts
POST   /api/saved-contacts

GET    /api/reminders
POST   /api/reminders

POST   /api/tasks/translate
POST   /api/tasks/location/resolve
POST   /api/tasks/current-situation

POST   /api/corrections
POST   /api/help-requests
```

API DTO 必须 runtime validate。

---

# 27. Persistence Direction

保留现有数据库，不做 greenfield schema replacement。

新增最少模型：

```text
UserContext
TaskPack
TaskStep
SavedPlace
SavedContact
Reminder
TaskCorrection
HelpRequest
ExternalEvidenceRef / TaskEvidence
```

原有 FactCard / Subject / Raw archive 等表：

- 不删除；
- 不进行 destructive rewrite；
- 通过 migration 演进。

---

# 28. Privacy & Security

v0.2.0 明确禁止普通业务存储：

- password；
- OTP；
- payment credentials；
- bank card secrets；
- passport number；
- passport scan；
- government account credentials。

Document Reminder 只保存：

```text
document type
expiry date
optional user label
```

敏感任务只支持：

```text
READ
PREPARE
OPEN
```

不支持代理 COMMIT。

---

# 29. Reliability Phase 0

原 0.1.1 稳定化工作全部并入 v0.2.0，但必须独立验收。

---

## 29.1 Processing State

解决任务/采集链路中：

```text
mark complete
before durable write
```

导致失败后无法安全重试的问题。

---

## 29.2 RawBlob / RawCapture

分离：

```text
content identity
observation identity
```

避免相同 bytes 的不同来源 / 不同时间 observation 被错误合并。

---

## 29.3 Prisma Atomicity

修复：

- find→create race；
- supersede 非原子；
- alias update race；
- correction race。

使用：

- upsert；
- transaction；
- unique conflict handling；
- CAS where appropriate。

---

## 29.4 Runtime Validation

HTTP 输入不得仅依赖 TypeScript cast。

必须使用 runtime schema。

---

## 29.5 Production Adapters

Production：

```text
City Location
YISHU
CrawlKit
```

缺少配置时：

```text
FAIL FAST
```

不得 silent fallback 到 Mock。

---

## 29.6 Telemetry / Audit Split

分离：

```text
Operational Audit
Analytics
```

Analytics 禁止形成个人行为轨迹。

---

## 29.7 API Integration Tests

覆盖：

- DTO validation；
- DB；
- adapter error mapping；
- task flow。

---

# 30. Evaluation Scenarios

不建设 Evaluation Platform。

v0.2.0 使用约 10–15 个 fixture。

至少：

1. Chinese First Arrival；
2. English First Arrival；
3. SIM setup；
4. Airport → accommodation；
5. Money readiness；
6. Taxi/merchant translation；
7. Road disruption affects current task；
8. Housing bill；
9. Repair request；
10. document reminder；
11. stale evidence；
12. ambiguous location；
13. YISHU integrity failure；
14. correction capture；
15. human-help escalation。

---

# 31. Success Metrics

v0.2.0 主要验证：

## Activation

```text
First 72 Hours Task Pack started
```

## Task Completion

```text
% task steps completed
```

## Actionability

```text
Action Card → actionable handoff rate
```

## Continuity

```text
task resumed after first session
```

## Quality

```text
correction rate
validation failure rate
stale evidence exposure rate
```

## Retention Signal

```text
Resident Essentials task started after First 72 Hours
```

这些指标用于验证产品方向，不用于建立复杂增长分析平台。

---

# 32. Explicit Non-goals

v0.2.0 不做：

- Generic Domain Harness Platform；
- Generic Workflow Engine；
- Rules Engine；
- Decision Model Framework；
- Pattern Mining；
- Case → Rule Automation；
- Replay Platform；
- Generic Connector Marketplace；
- Full Operator Console；
- News Media Platform；
- second City Location；
- translation engine；
- crawler runtime；
- payment execution；
- OTP handling；
- login proxy；
- government submission automation；
- generic marketplace；
- full CRM；
- legal/tax decision system。

---

# 33. Current Code Evolution Policy

v0.2.0 必须基于当前 0.1.0 repository 演进。

禁止：

```text
delete repo and rebuild
new unrelated architecture
parallel v2 codebase
```

允许：

```text
rewrite thin UI
rewrite composition routes
refactor domain modules
add new task-oriented package
migrate schema incrementally
```

详细代码决策见同批文件：

`xcrossify_v0.2.0_Current_Code_Strategy.md`

---

# 34. Proposed Repository Direction

保持 pnpm monorepo。

建议目标：

```text
apps/
├── api/
└── web/

packages/
├── core/                 # retain: facts/evidence/store/invariants
├── life-task/            # new: concrete task orchestration for v0.2
├── city-location-client/ # new
├── crawler-client/       # evolve → CrawlKit adapter
├── translation-client/   # evolve → YISHU adapter
├── assistant/            # refactor → task intent/input helper
├── translate/            # refactor → task translation presentation/validation
├── service/              # reuse selected service/handoff logic
├── field-collect/        # retain, not core v0.2 path
├── desk-monitor/         # retain selected evidence/source monitoring
├── lexicon/              # narrow to YISHU-related local workflow
└── publish/              # retain deterministic output guards where useful
```

不要创建：

```text
packages/domain
packages/harness
packages/evaluation
packages/tool-platform
```

除非真实任务代码已经证明这些边界必要。

---

# 35. Codex Implementation Rules

## C1 — Current repository is the baseline

Codex 必须在当前工作树上增量开发。

不得重建新项目。

---

## C2 — Phase 0 first

Phase 0 必须先独立通过。

然后才开始 Task Hub。

---

## C3 — One concrete implementation before abstraction

任何新的 abstract interface / generic engine：

必须至少有一个真实 v0.2 task 消费它。

否则不得引入。

---

## C4 — Tests before migration completion

核心 contract / invariant 修改：

```text
test
→ implementation
→ migration
→ integration test
```

---

## C5 — Preserve invariants

当前正确性资产必须保留：

```text
provenance
freshness
unknown/no-record
evidence
deterministic validation
archive
store boundary
```

---

## C6 — No horizontal service duplication

Codex 不得重新实现：

```text
City Location
YISHU
CrawlKit
```

---

## C7 — No silent mock

测试允许 mock。

Production configuration 缺失必须 fail fast。

---

## C8 — Small commits / phase gates

每阶段必须：

```text
typecheck
tests
dependency rules
```

通过再继续。

---

# 36. Release Phases

## Phase 0 — Reliability

完成 §29。

Gate：

```text
existing tests green
new reliability tests green
```

---

## Phase 1 — Task Foundation

完成：

- User Context；
- Task Pack；
- Task Step；
- Action Card；
- persistence；
- minimal task API。

---

## Phase 2 — Public Service Adapters

完成：

- City Location adapter；
- YISHU adapter；
- CrawlKit adapter；
- contract tests；
- production fail-fast。

---

## Phase 3 — First 72 Hours

完成 A1–A5。

这是最重要的 product gate。

---

## Phase 4 — Public Web UX

重构现有 Web：

- bilingual shell；
- task-first home；
- resume；
- Task Workspace；
- Action Card；
- quick actions + chat + contextual forms。

---

## Phase 5 — Resident Essentials

完成 B1–B4。

---

## Phase 6 — Corrections / Human Help / Operator Minimal

完成：

- correction；
- reason code；
- unresolved review；
- help handoff。

---

## Phase 7 — Scenario Validation

运行 10–15 个完整 scenarios。

---

# 37. Definition of Done

## Phase 0

- [ ] processing state safe retry；
- [ ] RawBlob / RawCapture；
- [ ] Prisma atomicity；
- [ ] runtime API schema；
- [ ] telemetry/audit separation；
- [ ] integration tests。

## Product

- [ ] First 72 Hours complete；
- [ ] Resident Essentials usable；
- [ ] Chinese complete；
- [ ] English same semantics；
- [ ] task resume；
- [ ] Action Card；
- [ ] corrections；
- [ ] human help handoff。

## Integrations

- [ ] City Location production adapter；
- [ ] YISHU production adapter；
- [ ] CrawlKit production adapter；
- [ ] no production silent mock。

## Harness

- [ ] Workflow；
- [ ] Constraints；
- [ ] Evidence Requirements；
- [ ] Validators；
- [ ] Scenario fixtures；
- [ ] no generic engine introduced without proven need。

## FAB

- [ ] L0 Guide；
- [ ] L1 Translated Handoff；
- [ ] L2 contract only；
- [ ] no L3+ implementation。

## Validation

- [ ] API integration green；
- [ ] DB integration green；
- [ ] adapter contract green；
- [ ] scenario suite green；
- [ ] dependency checks green；
- [ ] `pnpm verify` green。

---

# 38. Final Release Definition

> **xcrossify v0.2.0 is a focused proof that a foreign user in Myanmar can use one task-centered interface to understand what to do, obtain trustworthy local evidence, cross language and tool barriers, take a real next action, and continue the task over time.**
>
> v0.2.0 deliberately proves the Domain Harness method through concrete tasks instead of building a generic framework first.
>
> The release scope is:
>
> **First 72 Hours + Resident Essentials**
>
> supported by:
>
> **existing truth/evidence core + City Location + YISHU + CrawlKit + L0/L1 Foreign Access Bridge.**
