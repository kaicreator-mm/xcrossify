# xcrossify v0.2.0 — Current Code Strategy
## Continue Existing Repository or Rewrite?

**Decision:** CONTINUE CURRENT CODEBASE  
**Method:** Incremental evolution + selective rewrite  
**Do not:** Greenfield rewrite

---

# 1. Executive Decision

基于当前 `0.1.0` 源码，不建议重新开发整个项目。

推荐策略：

```text
KEEP mature correctness kernel
+
REFACTOR old domain semantics
+
REWRITE thin UI / composition layer
+
ADD concrete task slice
```

即：

> **保留仓库、基础设施、正确性内核和测试；对产品层做定向重构。**

---

# 2. Why Not Rewrite

当前项目并不是“只有原型页面”。

真正有价值的已有资产集中在后端内核：

- TypeScript / pnpm monorepo 已建立；
- `@xcrossify/core` 已成为多数模块依赖中心；
- Store contract；
- MemoryStore / PrismaStore；
- FactCard；
- provenance；
- freshness；
- evidence；
- QueryLayer；
- deterministic publish gate；
- Archive；
- correction / derived state；
- telemetry abstraction；
- translation integrity validation；
- crawler contract；
- tests；
- dependency-cruiser boundaries。

这些资产与新产品方向的核心原则：

```text
Evidence
Freshness
Unknown
Validation
Traceability
External service boundary
```

高度一致。

Greenfield rewrite 会丢失这些已经验证过的约束，并让 Codex 重新发明同样的基础设施。

---

# 3. Current Repository Reality

当前仓库已经是清晰的 monorepo：

```text
apps/api
apps/web

packages/core
packages/assistant
packages/crawler-client
packages/desk-monitor
packages/field-collect
packages/lexicon
packages/publish
packages/service
packages/translate
packages/translation-client
```

源码检查显示：

- `@xcrossify/core` 是明显的中心依赖；
- package 间横向耦合较低；
- 多数业务包通过 core / client contract 连接；
- Web 层非常薄；
- API composition root 很薄；
- 外部 crawler / translation 当前主要还是 mock / contract；
- Prisma schema 已存在，但数据模型仍偏旧产品语义。

这正适合渐进迁移，不适合整库重写。

---

# 4. Reuse Matrix

## 4.1 KEEP — 直接保留并强化

### `packages/core`

保留：

- branded IDs；
- provenance；
- freshness；
- evidence；
- Archive；
- Store interface；
- MemoryStore；
- PrismaStore 基础结构；
- QueryLayer 中“无记录 / freshness”思想；
- deterministic validation pattern；
- correction queue；
- derived state；
- telemetry interface。

需要修复：

- atomicity；
- RawBlob / RawCapture；
- bitemporal supersede semantics；
- telemetry privacy semantics；
- old market-specific Subject assumptions。

结论：

```text
KEEP + REFACTOR
```

而不是重写。

---

## 4.2 KEEP / EVOLVE — 外部 client

### `packages/crawler-client`

当前已经有：

- contract；
- source tier；
- mock；
- tests。

方向：

```text
evolve into CrawlKit adapter
```

保留 package。

删除/迁移不属于 xcrossify 的通用 crawler 业务规则。

---

### `packages/translation-client`

当前已有：

- translation contract；
- scene；
- protected value；
- integrity verification；
- delivery gate；
- mock；
- tests。

方向：

```text
evolve into YISHU adapter
```

尤其 `verifyIntegrity` 一类调用侧防御性校验仍有价值。

不要建立第二套 translation engine。

---

# 5. REFACTOR — 业务包

## 5.1 `packages/assistant`

当前核心是：

```text
NL2Query
latest / series / asOf
market information
```

这不是新产品核心。

但 package 的：

```text
intent → structured request → deterministic execution
```

模式值得保留。

v0.2 重构为：

```text
task intent helper
task selection
structured input proposal
```

执行仍由 deterministic task workflow 完成。

不建议新建第二套 assistant package。

---

## 5.2 `packages/translate`

保留：

- presentation；
- validation；
- human review；
- correction capture。

重构：

```text
generic translation screen
→ task-scoped translation support
```

实际 translation 始终走 YISHU。

---

## 5.3 `packages/service`

这是当前代码里与新方向距离较近的业务包。

已有：

- checklist；
- trip planner；
- escort；
- lead；
- trip report。

可以复用：

- checklist pattern；
- task completion pattern；
- service/human handoff 思路。

但旧业务语义不要直接成为 v0.2 数据模型。

结论：

```text
SELECTIVE REUSE
```

---

## 5.4 `packages/desk-monitor`

保留：

- source health / derived-state 思路；
- deterministic monitoring；
- CrawlKit consumer pattern。

v0.2 只用于：

```text
evidence / current situation support
```

不要成为产品中心。

---

## 5.5 `packages/field-collect`

保留：

- raw archive；
- provenance downgrade；
- human observation workflow；
- evidence attachment。

v0.2 主路径暂不依赖。

不要为了新产品删除。

---

## 5.6 `packages/lexicon`

因为 YISHU 是翻译主服务：

v0.2 应收缩为：

```text
local task terminology context
review / correction workflow
YISHU integration support
```

不拥有 translation master。

---

## 5.7 `packages/publish`

旧的内容 / SEO publish 不是 v0.2 核心。

保留 deterministic publish guards 和可复用 output validation。

内容发布能力降级为非核心。

---

# 6. REWRITE IN PLACE — Apps

## 6.1 `apps/web`

当前 Web 只有非常薄的内容页 / 翻译页 / 助手页。

这部分继续迁移旧 UI 的收益很低。

结论：

```text
REWRITE IN PLACE
```

保留：

- Next.js；
- package；
- build system；
- monorepo integration。

重做：

- bilingual layout；
- task-first home；
- task resume；
- task workspace；
- Action Card；
- quick actions；
- chat input；
- contextual forms；
- resident essentials。

这是“局部重写”，不是项目重写。

---

## 6.2 `apps/api`

当前 Hono composition root 很薄，这是好事。

保留：

- Hono；
- composition-root pattern。

重构 routes：

```text
old subject/query/publish-centric API
→ task/context/action/integration API
```

旧 API 可在迁移期保留兼容。

结论：

```text
HEAVY REFACTOR IN PLACE
```

---

# 7. New Code — Keep It Minimal

建议只增加一个主要业务 package：

```text
packages/life-task
```

而不是一次创建：

```text
packages/domain
packages/harness
packages/evaluation
packages/tool-runtime
packages/actions
packages/workflow-engine
```

`life-task` v0.2 内部可以包含：

```text
context/
task/
action-card/
constraints/
evidence/
validators/
first-72-hours/
resident-essentials/
scenarios/
```

真实代码长到证明需要拆包时再拆。

---

# 8. Data Strategy

不要删现有 Prisma schema。

采用 additive migration。

## Keep

```text
Subject
FactCard
Raw archive
Telemetry (after split/refactor)
```

## Add

```text
UserContext
TaskPack
TaskStep
SavedPlace
SavedContact
Reminder
TaskCorrection
HelpRequest
TaskEvidenceRef
```

## Important

Location-related records只保存：

```text
external LocationRef
```

不复制 City Location canonical data。

---

# 9. Important Core Refactors Before Product Work

以下不是“未来优化”，而是继续开发前的 Phase 0：

1. processing state / durable completion；
2. RawBlob / RawCapture split；
3. Prisma find-create race；
4. supersede transactionality；
5. alias/correction concurrency；
6. HTTP runtime validation；
7. no production silent mock；
8. telemetry/audit split；
9. API integration tests。

这部分完成后，现有 core 会比 greenfield 新 core 更可靠。

---

# 10. Codex Strategy

Codex 非常适合这次“增量演进”，前提是禁止 big-bang rewrite。

## Codex MUST

- preserve current git history；
- preserve existing tests；
- add tests before changing core invariant；
- use additive DB migration；
- keep package boundaries；
- implement one concrete task before abstraction；
- run verification at every phase；
- compare old and new behavior where compatibility matters。

## Codex MUST NOT

- create `v2/` parallel app；
- replace whole repository；
- delete core to simplify implementation；
- build generic Workflow Engine；
- build generic Rules Engine；
- duplicate YISHU / CrawlKit / City Location；
- silently replace production services with mocks。

---

# 11. Codex-Friendly Phase Plan

## Phase 0 — Stabilize Existing Kernel

This phase changes current code only.

No new product UI.

Exit criteria:

```text
core reliability green
existing tests green
new DB/concurrency/API tests green
```

---

## Phase 1 — Add Life Task Vertical Kernel

Create only:

```text
packages/life-task
```

Implement concrete:

```text
First 72 Hours
```

with typed definitions, not engine.

---

## Phase 2 — Add Public Service Adapters

- City Location；
- YISHU；
- CrawlKit。

Contract tests first.

---

## Phase 3 — API Composition

Add task APIs.

Keep old endpoints until no longer needed.

---

## Phase 4 — Rewrite Web In Place

Build new UX against real task APIs.

---

## Phase 5 — Resident Essentials

Reuse existing primitives.

No new framework.

---

## Phase 6 — Validation / Corrections / Human Help

Add real scenario fixtures.

---

# 12. Strong-Model / Human Decision Gates

Even if Codex implements most work, do not delegate these decisions blindly:

## Gate A — Prisma migration / history semantics

Human review required.

## Gate B — City Location / YISHU / CrawlKit contracts

Human review required.

## Gate C — privacy / telemetry / document reminders

Human review required.

## Gate D — whether to extract a generic abstraction

Default answer:

```text
NO
```

unless at least two real task implementations prove it.

---

# 13. Why This Is Better Than Rewrite

Greenfield rewrite would provide:

```text
cleaner folders
```

but lose:

```text
tested invariants
storage contracts
provenance semantics
freshness semantics
translation validation
source contracts
dependency rules
existing regression tests
```

The current mismatch is mainly at:

```text
product/domain/UI layer
```

not the entire engineering foundation.

Therefore the correct move is:

```text
reuse the truth kernel
rewrite the experience
refactor the domain
```

---

# 14. Final Decision

## Repository

```text
KEEP
```

## Core

```text
KEEP + PHASE-0 REFACTOR
```

## Prisma/Data

```text
MIGRATE ADDITIVELY
```

## API

```text
HEAVY REFACTOR IN PLACE
```

## Web

```text
REWRITE IN PLACE
```

## Existing Business Packages

```text
SELECTIVE REUSE / REFACTOR
```

## New Domain Code

```text
ONE concrete `life-task` package first
```

## Full Greenfield Rewrite

```text
REJECT
```

---

# 15. Implementation Decision Statement

> **v0.2.0 should be developed by Codex on top of the current 0.1.0 monorepo.**
>
> Do not restart the project.
>
> Preserve the current correctness kernel and engineering guardrails, repair its known reliability gaps, then replace the thin product shell with a task-centered experience.
>
> The implementation strategy is:
>
> **Phase-0 stabilization → concrete life-task vertical slice → public-service adapters → API refactor → Web rewrite → Resident Essentials → scenario validation.**
