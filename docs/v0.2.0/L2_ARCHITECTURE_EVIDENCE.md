# xcrossify v0.2.0 — L2 Architecture Evidence Analysis

**Baseline:** `xcrossify_PRD_v0.2.0_Final.md`  
**Code baseline:** `0.1.0` monorepo  
**Target:** `0.2.0`  
**Purpose:** Validate architecture before Task DAG / Codex implementation.

---

## 1. L2 Verdict

### Decision

```text
GO — incremental modular-monolith evolution
```

Architecture for v0.2.0 should be:

```text
Current pnpm monorepo
        │
        ├── existing truth/evidence kernel
        │
        ├── one concrete life-task vertical slice package
        │
        ├── anti-corruption adapters for external systems
        │
        ├── Hono task/context APIs
        │
        └── Next.js task-first bilingual UI
```

Do **not** create a generic Domain Harness platform, workflow engine, rules engine,
connector marketplace, replay platform, or parallel v2 codebase.

---

# 2. Evidence-backed Architecture Decisions

## A1 — Keep the current repository; migrate incrementally

**Decision:** KEEP current repository.

The current mismatch is mainly product/domain/UI semantics, not the engineering foundation.
Existing assets include Store boundaries, provenance, freshness, raw archive, deterministic
validation, translation integrity checks, client contracts, dependency rules, Prisma, and tests.

**Evidence pattern:** Strangler Fig / incremental modernization.

The relevant architecture evidence supports replacing selected capabilities incrementally
while preserving the working system and its investments rather than doing a big-bang rewrite.

**Application to xcrossify:**

```text
core          → retain/refactor
Prisma        → additive migration
API           → heavy refactor in place
Web           → rewrite in place
business pkgs → selective reuse
new product   → one life-task package
```

**Rejected:** greenfield rewrite.

---

## A2 — Organize new product logic as vertical slices

**Decision:** New task logic is organized around user use cases, not technical layers.

Primary slices:

```text
first-72-hours/
resident-essentials/
```

Each slice may own:

```text
input
task logic
evidence requirements
constraints
validators
action mapping
tests
```

Shared abstractions are extracted only when at least two real tasks need them.

**Evidence pattern:** Vertical Slice Architecture.

The pattern favors coupling code along the axis of change/use case and warns against
premature shared service/repository abstractions.

**Application:**

```text
packages/life-task/
  context/
  task/
  action-card/
  evidence/
  constraints/
  validators/
  first-72-hours/
  resident-essentials/
  scenarios/
```

This is intentionally **not**:

```text
domain/
workflow-engine/
rules-engine/
evaluation-platform/
tool-runtime/
```

---

## A3 — Use anti-corruption adapters for City Location, YISHU, CrawlKit, AI Runtime

**Decision:** All external systems are behind typed client/adapters.

An adapter converts provider semantics into xcrossify semantics.

Example:

```text
City Location response
        ↓
city-location-client
        ↓
LocationRef + EvidenceRef
        ↓
life-task
```

The adapter must not contain task/business decisions.

**Evidence pattern:** Anti-Corruption Layer.

Architecture guidance recommends adapters/facades when subsystems have different semantics,
and specifically warns against placing business orchestration inside that adapter layer.

**Required clients:**

```text
city-location-client
translation-client  → YISHU adapter
crawler-client      → CrawlKit adapter
ai-runtime-client   → only if natural-language/LLM features are enabled
```

---

## A4 — Consumer contracts are first-class integration artifacts

**Decision:** xcrossify defines the smallest consumer contract it needs.

External systems do not need to expose their full internal model.

For each adapter:

```text
real client
mock/fake
contract fixture
error mapping
capability/version check
```

Consumer contract tests must execute the **real client code** against contract fixtures or a
contract-test provider.

**Evidence pattern:** consumer-driven contract testing.

This keeps integration contracts limited to interactions actually used by xcrossify and
reduces unnecessary coupling.

---

## A5 — Use deterministic task state transitions; do not add a workflow engine

**Decision:** Task progress is a small persisted state machine.

Allowed task step states:

```text
TODO
IN_PROGRESS
DONE
BLOCKED
```

Transitions are implemented as deterministic TypeScript functions and persisted atomically.

No workflow runtime/DSL is justified in v0.2.0.

Example:

```text
TODO → IN_PROGRESS
TODO → BLOCKED
IN_PROGRESS → DONE
IN_PROGRESS → BLOCKED
BLOCKED → IN_PROGRESS
```

Illegal transition:

```text
DONE → TODO
```

unless a dedicated reopen operation is later required.

---

## A6 — Runtime-validate every HTTP/external boundary

**Decision:** TypeScript types alone are insufficient at runtime.

Use Hono validation middleware with the project-selected Standard Schema implementation
(Zod is the default recommendation unless current dependency policy chooses Valibot/ArkType).

Validate:

```text
params
query
JSON body
external service responses where trust boundary requires
```

**Evidence:** current Hono documentation explicitly supports runtime validators and recommends
third-party schema validation.

---

## A7 — Make persistence changes additive and transaction-safe

**Decision:** extend the existing Prisma schema, do not replace it.

New entities:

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
RawBlob
RawCapture
OperationalAuditEvent
```

Existing models remain until migration proves they are no longer needed.

Concurrency-sensitive operations use:

```text
unique constraints
upsert where appropriate
transaction
optimistic concurrency/version token where appropriate
bounded retry on serialization/write conflict
idempotency key for retryable commands
```

**Evidence:** Prisma documents transactions for dependent writes, idempotent API design,
optimistic concurrency control, Serializable isolation for conflicting transactions, and
bounded retry for transaction conflicts.

---

## A8 — External calls are never part of a DB transaction

**Decision:**

```text
DB transaction
≠
remote City Location / YISHU / CrawlKit / AI Runtime call
```

Pattern:

```text
1. persist request/task state
2. commit
3. call external service
4. validate response
5. persist result in a new short transaction
```

This avoids holding DB transactions open across slow/unreliable network calls.

Where retry is safe, use idempotency/correlation IDs.

---

## A9 — Fail gracefully when public services fail

Remote failures are expected.

Every adapter needs:

```text
timeout
bounded retry only for safe transient errors
no retry for validation/4xx semantic errors
circuit/open-state protection if repeated failures justify it
structured provider error mapping
correlation id
```

UI result:

```text
provider unavailable
→ task remains resumable
→ BLOCKED or partial Action Card
→ no fabricated fallback fact
```

**Evidence pattern:** Retry + Circuit Breaker for remote dependencies.

v0.2.0 may implement a lightweight failure limiter rather than a generic resilience framework.

---

## A10 — Keep bilingual semantics separate from presentation text

**Decision:**

```text
TaskKey / ActionKey / ConstraintKey
```

are language-neutral.

Presentation uses locale dictionaries:

```text
zh-CN
en
```

Recommended App Router shape:

```text
apps/web/app/[lang]/...
```

or an equivalent locale-routing architecture if current Next version requires a different
implementation detail.

**Evidence:** Next.js App Router internationalization guidance explicitly supports locale
routing under a dynamic language segment and server-loaded dictionaries.

YISHU is for user/domain translation tasks, **not** for static UI localization.

---

# 3. Target Architecture

```text
┌──────────────────────────────────────────────┐
│ apps/web                                     │
│ zh-CN / en                                   │
│ Quick Actions + Chat + Search + Forms        │
│ Task Workspace + Action Cards + Resume       │
└─────────────────────┬────────────────────────┘
                      │ HTTP
┌─────────────────────▼────────────────────────┐
│ apps/api                                     │
│ runtime validation                           │
│ composition root                             │
│ task/context/action endpoints                │
└───────────┬─────────────────────┬────────────┘
            │                     │
            ▼                     ▼
┌─────────────────────┐   ┌────────────────────┐
│ packages/life-task  │   │ packages/core      │
│ concrete slices     │   │ truth/evidence     │
│ task state          │   │ provenance         │
│ constraints         │   │ freshness          │
│ validators          │   │ archive/store      │
│ evidence policy     │   │ deterministic gate │
└───────────┬─────────┘   └──────────┬─────────┘
            │                         │
            └────────────┬────────────┘
                         │
              ┌──────────▼──────────┐
              │ Prisma/PostgreSQL   │
              └─────────────────────┘

External Anti-Corruption Adapters:
  City Location ← city-location-client
  YISHU        ← translation-client
  CrawlKit     ← crawler-client
  AI Runtime   ← ai-runtime-client (LLM-only paths)
```

---

# 4. Package Decisions

| Package/App | L2 Decision | v0.2 role |
|---|---|---|
| `packages/core` | KEEP + REFACTOR | truth/evidence/store/invariants |
| `packages/life-task` | ADD | concrete task vertical slices |
| `packages/city-location-client` | ADD | City Location ACL |
| `packages/crawler-client` | EVOLVE | CrawlKit ACL |
| `packages/translation-client` | EVOLVE | YISHU ACL |
| `packages/assistant` | REFACTOR | NL task proposal/input helper |
| `packages/translate` | REFACTOR | task translation presentation/review |
| `packages/service` | SELECTIVE REUSE | checklist / human handoff patterns |
| `packages/desk-monitor` | SELECTIVE REUSE | source/current-situation support |
| `packages/field-collect` | RETAIN | non-core v0.2 evidence intake |
| `packages/lexicon` | NARROW | task terminology/review context |
| `packages/publish` | NARROW | deterministic output guards |
| `apps/api` | HEAVY REFACTOR IN PLACE | composition/API |
| `apps/web` | REWRITE IN PLACE | task-first product UI |

---

# 5. Data Ownership

## xcrossify owns

```text
UserContext
TaskPack
TaskStep
Action/result snapshots necessary for task history
SavedPlace reference
SavedContact
Reminder
TaskCorrection
HelpRequest
TaskEvidenceRef
OperationalAudit
```

## xcrossify does not own

```text
canonical POI/location data      → City Location
translation model/master         → YISHU
crawl/browser/raw acquisition    → CrawlKit
model routing/provider SDK       → AI Runtime
city world model                 → city-atlas
```

---

# 6. Evidence & Freshness Architecture

Every user-facing fact that can become stale should carry:

```text
provider
externalId/sourceRef
observedAt/fetchedAt
freshness
```

A task validator determines whether it is valid for the current task.

Important distinction:

```text
Provider says fact exists
≠
xcrossify says fact is safe to use for this task
```

Task-specific validation remains inside xcrossify.

---

# 7. External Failure Semantics

Normalize provider failures to:

```text
UNAVAILABLE
TIMEOUT
RATE_LIMITED
INVALID_REQUEST
NOT_FOUND
AMBIGUOUS
STALE_OR_INSUFFICIENT
CONTRACT_MISMATCH
INTEGRITY_FAILURE
```

No provider-specific exception should leak into `life-task`.

---

# 8. Security Boundary

v0.2.0 explicitly excludes:

```text
password
OTP
payment credential
passport number/scan
government credentials
login proxy
payment commit
government submission
```

External handoff remains L0/L1.

---

# 9. L2 Rejected Alternatives

## Generic Workflow Engine

Rejected for v0.2 because only two task packs exist and the PRD explicitly requires
real-task-first abstraction.

## Microservices decomposition

Rejected. Existing monorepo is small enough, current modules share a core correctness kernel,
and splitting deployment units would add operational cost without product evidence.

## Greenfield v2

Rejected because it discards tested invariants and migration safety.

## Event sourcing

Rejected. The product needs auditability, but append-only evidence/history plus task events is
sufficient; full event-sourced state reconstruction is unnecessary.

## L3–L5 Foreign Access automation

Rejected from current scope due login, OTP, payment, UI drift, legal/security and maintenance
costs.

---

# 10. L2 Architecture Gates Before Codex Product Work

The following must be frozen before dependent tasks are allowed to merge:

```text
G0  Phase-0 persistence semantics
G1  task state transition contract
G2  public-service consumer contracts
G3  sensitive-data prohibition
G4  bilingual route/presentation convention
G5  external error normalization
```

Human review required for G0/G2/G3.

---

# 11. Evidence Sources Used for L2

1. Jimmy Bogard — Vertical Slice Architecture.
   - Feature/use-case-oriented slices.
   - Avoid premature cross-cutting abstractions.

2. Microsoft Azure Architecture Center — Strangler Fig Pattern.
   - Incremental migration preserves existing investment and reduces big-bang risk.

3. Microsoft Azure Architecture Center — Anti-Corruption Layer Pattern.
   - Translate between subsystem semantics through adapters.
   - Keep orchestration/business logic outside the adapter.

4. Hono documentation — Validation.
   - Runtime validation middleware and third-party Standard Schema/Zod support.

5. Prisma documentation — Transactions / idempotency / optimistic concurrency.
   - Transactions for related writes; retry-safe/idempotent APIs; OCC and conflict handling.

6. Next.js documentation — App Router Internationalization.
   - Locale-aware routes and dictionaries.

7. Pact documentation — Consumer-driven contract testing.
   - Test the actual consumer client and only the interactions the consumer relies on.

8. Microsoft Azure Architecture Center — Circuit Breaker Pattern.
   - Bound retries and protect the application from persistently failing dependencies.

---

# 12. L2 Final Recommendation

Proceed to implementation using:

```text
incremental migration
+ vertical task slices
+ anti-corruption adapters
+ additive schema migration
+ deterministic constraints/validators
+ consumer contract tests
+ simple persisted task state
```

Do not increase architecture abstraction until two or more real task implementations prove
that a shared abstraction is necessary.
