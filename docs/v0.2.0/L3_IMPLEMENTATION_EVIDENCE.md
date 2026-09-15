# xcrossify v0.2.0 — L3 Implementation Evidence & Model Routing

**Task count:** 51  
**LOW:** 31  
**HIGH:** 20  
**Baseline:** PRD v0.2.0 Final + L2 Architecture Evidence + current `0.1.0` source audit.

## 1. Purpose

L3 exists to make implementation tasks executable by lower-cost coding models without asking them to redesign the system.
Every task uses this evidence order:

```text
Tests
→ Contract / Interface
→ Core Implementation
→ Failure Handling
→ Examples / Docs
```

`LOW` means the task is sufficiently specified for a lower-cost coding model **if all dependencies and HIGH gates are already frozen**.
`HIGH` means the task changes a durable semantic boundary, safety/privacy rule, concurrency/history behavior, public-service contract, or release decision and should be completed/reviewed by a high-quality model.

### Routing rule

- LOW must not invent missing contracts. If a dependency is ambiguous, stop that task as `BLOCKED_SPEC`, not redesign it.
- HIGH produces/finalizes the contract and tests first; mechanical follow-up may then be delegated, but ownership of the task stays HIGH.
- External provider gaps become `BLOCKED_EXTERNAL` with an `EXT-*` reference; they are never implemented locally.

## 2. Source Reference Catalog
- **S01** — `packages/core/tests/store-contract.test.ts — existing shared Store contract suite and invariant-first tests`
- **S02** — `packages/core/tests/prisma-store.contract.test.ts — PrismaStore must pass the same contract as MemoryStore`
- **S03** — `packages/core/tests/freshness-supersede.test.ts — freshness/supersession behavior regression anchor`
- **S04** — `packages/core/src/store/prisma-store.ts — current production persistence implementation`
- **S05** — `packages/core/src/store/store.ts — Store/Archive contracts and write invariants`
- **S06** — `packages/core/src/telemetry/{telemetry.ts,aggregate.ts} + tests/telemetry.test.ts — current telemetry semantics`
- **S07** — `apps/api/src/index.ts — current Hono composition root; thin route layer and silent mock issue`
- **S08** — `packages/crawler-client/src/{contract.ts,mock.ts} + tests/* — current crawler consumer contract pattern`
- **S09** — `packages/translation-client/src/{contract.ts,mock.ts} + tests/* — current translation consumer contract + integrity validation`
- **S10** — `packages/translate/src/orchestrator.ts + tests/translate.test.ts — task-side translation orchestration/review pattern`
- **S11** — `packages/assistant/src/index.ts + tests/assistant.test.ts — NL proposal → deterministic execution pattern to refactor`
- **S12** — `packages/service/src/{checklist.ts,trip-planner.ts} + tests/* — reusable checklist/task/handoff patterns`
- **S13** — `apps/web/app/{page.tsx,assistant/page.tsx,translate/page.tsx,layout.tsx} — thin legacy Web shell to rewrite in place`
- **S14** — `prisma/schema.prisma — additive migration baseline`
- **S15** — `packages/desk-monitor/src/index.ts + tests/pipeline.test.ts — current archive→dedup→extract→validate→store pipeline`
- **S16** — `packages/core/src/freshness/{policy.ts,label.ts} — current freshness source of truth`
- **S17** — `packages/core/src/correction/queue.ts + tests/correction.test.ts — correction capture/review pattern`

## 3. External Reference Catalog

- **R01** — Hono validation guide — https://hono.dev/docs/guides/validation
- **R02** — Zod official — https://zod.dev/ and https://github.com/colinhacks/zod
- **R03** — Prisma transactions/OCC/idempotency — https://www.prisma.io/docs/orm/prisma-client/queries/transactions
- **R04** — Next.js App Router internationalization — https://nextjs.org/docs/app/guides/internationalization
- **R05** — Vitest mocking guide — https://vitest.dev/guide/mocking
- **R06** — Pact consumer-driven contract tests — https://docs.pact.io/implementation_guides/javascript/docs/consumer and https://github.com/pact-foundation/pact-js
- **R07** — Azure Circuit Breaker / transient fault guidance — https://learn.microsoft.com/en-us/azure/architecture/patterns/circuit-breaker
- **R08** — Vertical Slice Architecture — https://www.jimmybogard.com/vertical-slice-architecture/
- **R09** — Azure Strangler Fig Pattern — https://learn.microsoft.com/en-us/azure/architecture/patterns/strangler-fig
- **R10** — OpenAI current model guidance: instruction files such as AGENTS.md materially affect coding agents — https://developers.openai.com/api/docs/guides/latest-model


## 4. Low-cost Implementation Patterns

### Pattern A — Runtime boundary schema

Use one runtime schema as both validator and TypeScript type source. Do not write an interface and a separate validator that can drift.

```ts
const TaskIdSchema = z.string().min(1);
type TaskId = z.infer<typeof TaskIdSchema>;
```

At Hono routes, validate params/query/body before calling domain code.

### Pattern B — Provider result normalization

Adapters return xcrossify semantics, never raw provider exceptions:

```ts
type ProviderResult<T> =
  | { ok: true; value: T; requestId?: string }
  | { ok: false; error: ProviderFailure };
```

`ProviderFailure` uses the normalized error set defined by L2/External Requirements.

### Pattern C — Task state transition

Keep transition logic pure and table-driven. Persistence calls the transition function; it does not define new transition rules.

```ts
const allowed = {
  TODO: ['IN_PROGRESS', 'BLOCKED'],
  IN_PROGRESS: ['DONE', 'BLOCKED'],
  BLOCKED: ['IN_PROGRESS'],
  DONE: [],
} as const;
```

### Pattern D — External call vs DB transaction

Never hold a database transaction while calling City Location, YISHU, CrawlKit, or AI Runtime.

```text
persist intent/state → commit
remote call
validate/map result
persist result → commit
```

### Pattern E — Contract tests

Test the actual consumer client serializer/parser against provider-shaped fixtures or a mock server. Do not merely call `fetch()` manually with a copied payload; the goal is to test the real adapter.

### Pattern F — Retry

Retry only safe, transient, idempotent operations. Bound attempts and add backoff. Validation/ambiguity/auth/policy failures are not retryable. Prefer a small local wrapper before adding a resilience framework.

### Pattern G — UI localization

Domain stores language-neutral keys. `zh-CN` and `en` dictionaries provide static UI labels. YISHU is used for user/domain translation, not static product UI.

## 5. Model Routing Index

| Task | Title | Model |
|---|---|---|
| P0-01 | Durable Processing State | **HIGH** |
| P0-02 | RawBlob / RawCapture Split | **HIGH** |
| P0-03 | Prisma Atomicity / Concurrency | **HIGH** |
| P0-04 | Historical Supersession Semantics | **HIGH** |
| P0-05 | Runtime API Validation | **LOW** |
| P0-06 | Production Composition / No Silent Mock | **LOW** |
| P0-07 | Telemetry / Operational Audit Split | **HIGH** |
| P0-08 | API Integration Test Harness | **LOW** |
| P0-09 | Phase-0 Gate | **LOW** |
| P1-01 | Create `packages/life-task` | **LOW** |
| P1-02 | User Context Model | **LOW** |
| P1-03 | TaskPack / TaskStep State Contract | **HIGH** |
| P1-04 | Action Card Contract | **LOW** |
| P1-05 | Evidence Requirement + Validator Primitive | **HIGH** |
| P1-06 | Additive Prisma Task Models | **HIGH** |
| P1-07 | Task Repository / Store Mapping | **LOW** |
| P1-08 | Foundation Unit Tests | **LOW** |
| P2-01 | City Location Consumer Adapter | **HIGH** |
| P2-02 | YISHU Adapter Refactor | **HIGH** |
| P2-03 | CrawlKit Adapter Refactor | **HIGH** |
| P2-04 | AI Runtime Boundary for LLM Features | **HIGH** |
| P2-05 | Adapter Resilience / Error Mapping | **LOW** |
| P2-06 | Consumer Contract Test Suite | **LOW** |
| P3-01 | First72 TaskPack Definition | **HIGH** |
| P3-02 | Get Connected | **LOW** |
| P3-03 | Get to Destination | **LOW** |
| P3-04 | Money | **HIGH** |
| P3-05 | Communicate | **LOW** |
| P3-06 | Current Situation | **HIGH** |
| P3-07 | First72 End-to-End Gate | **LOW** |
| P4-01 | Task/Context API | **LOW** |
| P4-02 | Integration API Composition | **LOW** |
| P4-03 | Bilingual Web Shell | **LOW** |
| P4-04 | Task-first Home + Resume | **LOW** |
| P4-05 | Task Workspace / Action Cards | **LOW** |
| P4-06 | Chat + Contextual Forms | **HIGH** |
| P4-07 | Web/API E2E | **LOW** |
| P5-01 | Housing & Bills | **LOW** |
| P5-02 | Connectivity | **LOW** |
| P5-03 | Local Service / Repair | **LOW** |
| P5-04 | Document Reminder | **HIGH** |
| P5-05 | Saved Places / Contacts / Due Soon | **LOW** |
| P6-01 | Correction Capture | **LOW** |
| P6-02 | Human Help Handoff | **HIGH** |
| P6-03 | Minimal Operator Review | **LOW** |
| P6-04 | Privacy Guard Tests | **LOW** |
| P7-01 | Scenario Fixture Pack | **LOW** |
| P7-02 | External Contract Compatibility Gate | **HIGH** |
| P7-03 | Dependency Architecture Gate | **LOW** |
| P7-04 | Project Documentation Update | **LOW** |
| P7-05 | Final Verification | **HIGH** |

## 6. Task-level Reference Packs

### P0-01 — Durable Processing State

**Model:** `HIGH`  
**Source anchors:** S15,S05  
**Tests first:** Add failure-injection tests around “after fetch/archive/extract, before durable write”; prove retryability and idempotent completion.  
**Contract / interface:** Freeze a ProcessingRecord/ProcessingState contract before code; only STORED or deterministic SKIPPED are terminal success.  
**Core implementation:** Refactor MonitorPipeline bookkeeping so completion is persisted after durable outcome; use idempotency key/raw capture id.  
**Failure handling:** Crash after extraction, DB failure, duplicate retry, terminal policy skip; never turn retryable failure into UNCHANGED.  
**References:** R03,R05  
**Do not:** Do not fix this by merely moving an in-memory Set line; state must survive the persistence boundary.

### P0-02 — RawBlob / RawCapture Split

**Model:** `HIGH`  
**Source anchors:** S05,S14,S01  
**Tests first:** Contract tests: same bytes + different capture times/sources => one blob, two captures; migration test preserves old snapshot bytes.  
**Contract / interface:** RawBlob owns content identity; RawCapture owns observation identity; Archive API exposes capture lookup without delete.  
**Core implementation:** Add additive Prisma models and compatibility mapping from legacy RawSnapshot.  
**Failure handling:** Hash collision defense, missing blob, duplicate capture id, migration of existing snapshot.  
**References:** R03  
**Do not:** Do not keep capturedAt/origin on the content-addressed blob as the only observation record.

### P0-03 — Prisma Atomicity / Concurrency

**Model:** `HIGH`  
**Source anchors:** S01,S02,S04,S14  
**Tests first:** Add concurrent Promise.all tests for ensureSubject/addAlias/putCard/supersede/correction; assert one logical result and no partial writes.  
**Contract / interface:** Freeze unique keys and conflict semantics before implementation.  
**Core implementation:** Use unique constraints/upsert/interactive or sequential transactions; OCC/version field only where read-modify-write requires it.  
**Failure handling:** P2002/serialization conflict, retry exhaustion, partial supersede, duplicate alias.  
**References:** R03  
**Do not:** No remote call inside DB transaction; no broad retry of semantic errors.

### P0-04 — Historical Supersession Semantics

**Model:** `HIGH`  
**Source anchors:** S03,S04,S14  
**Tests first:** Write regression first: asOf(t_before_correction) must not observe supersession recorded later; current query must.  
**Contract / interface:** Choose one history-safe model: versioned supersession event/relation with recordedAt; document query semantics.  
**Core implementation:** Implement query filtering using recordedAt of supersession metadata, not mutable future state on historical row.  
**Failure handling:** Multiple corrections, correction recorded after asOf, chained supersession.  
**References:** R03  
**Do not:** Do not “fix” only QueryLayer while leaving future metadata mutable and visible to other historical consumers.

### P0-05 — Runtime API Validation

**Model:** `LOW`  
**Source anchors:** S07  
**Tests first:** Route tests for malformed JSON, invalid enum/date/id, missing required field and valid request.  
**Contract / interface:** Schemas are runtime source of truth; infer TS types from schema rather than duplicate interfaces.  
**Core implementation:** Use Hono validator/Standard Schema + Zod (or one chosen Standard Schema lib) at route boundary.  
**Failure handling:** 400/422 mapping must be deterministic; invalid Date must not become Invalid Date downstream.  
**References:** R01,R02  
**Do not:** Do not use ctx.req.json<T>() as validation.

### P0-06 — Production Composition / No Silent Mock

**Model:** `LOW`  
**Source anchors:** S07,S08,S09  
**Tests first:** Composition tests for test/dev/prod modes; prod missing URL/credentials must throw before serving.  
**Contract / interface:** Explicit environment mode + adapter factory contract.  
**Core implementation:** Replace hard-coded mocks with injected interfaces/real clients; keep mocks in tests/dev only.  
**Failure handling:** Missing config, unsupported contract version, health check unavailable.  
**References:** R05  
**Do not:** No silent fallback to mock in production.

### P0-07 — Telemetry / Operational Audit Split

**Model:** `HIGH`  
**Source anchors:** S06,S07  
**Tests first:** Tests assert analytics cannot accept raw query/source text or stable client identity; audit accepts only allowed restricted payload.  
**Contract / interface:** Freeze AnalyticsEvent vs OperationalAuditEvent schemas, retention/access metadata.  
**Core implementation:** Split interfaces/stores; migrate existing telemetry call sites to aggregate-safe events and restricted audit where truly needed.  
**Failure handling:** PII/raw text accidentally sent to analytics, retention missing, correlation id reused as analytics identity.  
**References:** R02  
**Do not:** Do not preserve current raw translation/query text in product analytics.

### P0-08 — API Integration Test Harness

**Model:** `LOW`  
**Source anchors:** S07,S01,S02  
**Tests first:** Use app.fetch integration tests; cover success + validation + provider failure + NoRecord.  
**Contract / interface:** Composition must be injectable in tests.  
**Core implementation:** Export createApp(comp) or equivalent, avoid global singleton state in tests.  
**Failure handling:** State leakage between tests, mock not reset, DB optional suite skipped unintentionally.  
**References:** R05  
**Do not:** Prefer actual Hono app calls over unit-testing route helper functions.

### P0-09 — Phase-0 Gate

**Model:** `LOW`  
**Source anchors:** S01,S02,S03,S06,S07  
**Tests first:** Run focused reliability suites then pnpm verify; record exact failures.  
**Contract / interface:** Gate is pass/fail; no feature code.  
**Core implementation:** Fix only blockers attributable to Phase 0; classify pre-existing failures explicitly.  
**Failure handling:** Do not waive new regression failures.  
**References:** R05  
**Do not:** No “mostly green” closeout.

### P1-01 — Create `packages/life-task`

**Model:** `LOW`  
**Source anchors:** S12  
**Tests first:** Package smoke test + dependency-boundary test; compile before adding features.  
**Contract / interface:** One package only: @xcrossify/life-task; no public generic engine interfaces.  
**Core implementation:** Create folders/index/package refs exactly from task pack.  
**Failure handling:** Circular dependency / direct Prisma import / cross-business-package import.  
**References:** R08  
**Do not:** Do not create domain/harness/evaluation packages.

### P1-02 — User Context Model

**Model:** `LOW`  
**Source anchors:** S14,S12  
**Tests first:** Schema/type tests for allowed locales and absence of sensitive fields.  
**Contract / interface:** UserContext is minimal task context, not profile/CRM.  
**Core implementation:** Typed model + persistence DTO; LocationRef only.  
**Failure handling:** Unknown locale, invalid arrival date, accidental passport/payment fields.  
**References:** R02  
**Do not:** Do not add speculative demographics or ad-profile fields.

### P1-03 — TaskPack / TaskStep State Contract

**Model:** `HIGH`  
**Source anchors:** S12  
**Tests first:** Table-driven tests for every legal/illegal transition and idempotent repeat.  
**Contract / interface:** Freeze states TODO/IN_PROGRESS/DONE/BLOCKED and transition matrix.  
**Core implementation:** Pure transition function first; persistence command calls it.  
**Failure handling:** DONE reopened implicitly, BLOCKED without reason, concurrent completion.  
**References:** R08  
**Do not:** No generic workflow/state-machine dependency for four states.

### P1-04 — Action Card Contract

**Model:** `LOW`  
**Source anchors:** S12  
**Tests first:** Exhaustive action-kind tests; serialization tests.  
**Contract / interface:** Language-neutral ActionKind union and payload per action.  
**Core implementation:** Use discriminated union; UI labels live outside domain.  
**Failure handling:** Invalid action payload, unsafe URL scheme, missing target.  
**References:** R02  
**Do not:** Do not put translated UI strings in domain contract.

### P1-05 — Evidence Requirement + Validator Primitive

**Model:** `HIGH`  
**Source anchors:** S16,S09,S10  
**Tests first:** Validator tests must start from stale/missing evidence, protected-value mutation, missing required inputs, unsupported claim.  
**Contract / interface:** Freeze minimal Constraint/EvidenceRequirement/Validator shapes; boolean+reasons, no rule DSL.  
**Core implementation:** Pure deterministic functions; compose per task.  
**Failure handling:** Validator throws instead of returns reason; LLM/provider self-report bypasses local check.  
**References:** R08  
**Do not:** No rules engine, expression language or plugin system.

### P1-06 — Additive Prisma Task Models

**Model:** `HIGH`  
**Source anchors:** S14,S04,S02  
**Tests first:** Migration + repository tests; verify old core tables untouched and task rows round-trip.  
**Contract / interface:** Add only approved models/relations; LocationRef external string, no place master.  
**Core implementation:** Additive Prisma migration; indices for user/task/status/dueAt as actually queried.  
**Failure handling:** Destructive migration, cascade deleting evidence/history, unique keys too broad.  
**References:** R03  
**Do not:** Do not rename/drop legacy core tables in this task.

### P1-07 — Task Repository / Store Mapping

**Model:** `LOW`  
**Source anchors:** S05,S04,S12  
**Tests first:** Repository contract tests with memory/test implementation if added and Prisma mapping.  
**Contract / interface:** Task persistence follows core storage boundary policy; expose task repo from life-task/core composition, no raw Prisma in UI/API.  
**Core implementation:** Small repository functions aligned to use cases.  
**Failure handling:** Leaking Prisma types, N+1 on task resume, direct DB access from route.  
**References:** R08  
**Do not:** Do not create a generic repository framework.

### P1-08 — Foundation Unit Tests

**Model:** `LOW`  
**Source anchors:** S01,S12  
**Tests first:** Fill invariant-first unit tests for P1 contracts; include negative tests before happy path.  
**Contract / interface:** No new contract.  
**Core implementation:** Use Vitest tables/fakes; control Date where due/reminder logic depends on now.  
**Failure handling:** Flaky current-time tests, snapshot-only assertions.  
**References:** R05  
**Do not:** Tests must assert behavior, not implementation call counts unless contract-relevant.

### P2-01 — City Location Consumer Adapter

**Model:** `HIGH`  
**Source anchors:** S08,S09  
**Tests first:** Consumer tests for resolve: hit/no-match/ambiguous/stale/version mismatch; nearby once needed.  
**Contract / interface:** Freeze exactly EXT-CLP consumer subset; stable LocationRef and normalized errors.  
**Core implementation:** Thin HTTP client + runtime response schema + mapper.  
**Failure handling:** Provider adds extra fields, 404/no-match, ambiguous, timeout, stale/unknown freshness.  
**References:** R02,R06,R07  
**Do not:** Do not copy CLP domain model or build local canonicalization.

### P2-02 — YISHU Adapter Refactor

**Model:** `HIGH`  
**Source anchors:** S09,S10  
**Tests first:** Run existing integrity tests first; add YISHU fixture cases for review-required, unsupported pair, protected values.  
**Contract / interface:** Freeze YISHU request/response subset and error mapping; keep clientRef/requestId.  
**Core implementation:** Refactor existing translation-client behind real HTTP transport while preserving verifyIntegrity/assertDeliverable.  
**Failure handling:** Provider says valid but local integrity fails; unknown scene; unsupported pair; timeout.  
**References:** R06,R07  
**Do not:** Do not move task decisions or local deliverability rules into YISHU adapter.

### P2-03 — CrawlKit Adapter Refactor

**Model:** `HIGH`  
**Source anchors:** S08,S15  
**Tests first:** Consumer tests for SUCCESS/FAILED/UNCHANGED, null publishedAt, CAPTCHA/auth-required, rawRef/hash, health.  
**Contract / interface:** Freeze EXT-CRAWLKIT subset; generic acquisition only.  
**Core implementation:** Refactor crawler-client transport/types; desk-monitor consumes but does not own crawl runtime.  
**Failure handling:** Unknown date inferred, provider-specific error leaks, raw evidence missing.  
**References:** R06,R07  
**Do not:** Do not implement Playwright/requests/browser crawling in xcrossify.

### P2-04 — AI Runtime Boundary for LLM Features

**Model:** `HIGH`  
**Source anchors:** S11,S15  
**Tests first:** If enabled, tests: structured proposal valid/invalid schema, timeout, model unavailable; deterministic validator rejects bad proposal.  
**Contract / interface:** Use authoritative AI Runtime external integration spec; xcrossify owns schema/context only.  
**Core implementation:** Thin client; all model/provider routing outside project.  
**Failure handling:** Direct provider SDK reintroduced, proposal treated as authority, schema-generation failure hidden.  
**References:** R10  
**Do not:** If NL/LLM input is not required for v0.2, mark NOT_REQUIRED rather than adding AI code.

### P2-05 — Adapter Resilience / Error Mapping

**Model:** `LOW`  
**Source anchors:** S08,S09  
**Tests first:** Table tests mapping provider errors; fake timers for retry/backoff only if needed.  
**Contract / interface:** One normalized ProviderFailure union.  
**Core implementation:** Timeout via AbortSignal; bounded retry only retryable/idempotent operations; simple failure limiter before generic circuit breaker.  
**Failure handling:** Retry 4xx semantic errors, retry storm, fallback fabricated result.  
**References:** R07,R05  
**Do not:** Do not add resilience framework unless simple wrapper is insufficient.

### P2-06 — Consumer Contract Test Suite

**Model:** `LOW`  
**Source anchors:** S08,S09  
**Tests first:** Test actual client methods against fixtures/mock server; cover only consumed interactions.  
**Contract / interface:** Contract fixtures are consumer-owned and versioned.  
**Core implementation:** Use Vitest lightweight HTTP fixture first; adopt Pact only if provider verification workflow is available.  
**Failure handling:** Tests bypass actual client serializer/parser; brittle exact full-response fixtures.  
**References:** R06,R05  
**Do not:** Do not functionally test provider internals from xcrossify.

### P3-01 — First72 TaskPack Definition

**Model:** `HIGH`  
**Source anchors:** S12  
**Tests first:** Scenario table first for five steps, prerequisites, completion criteria, evidence requirements.  
**Contract / interface:** Freeze concrete First72 definition as typed data/functions, not DSL.  
**Core implementation:** Compose five concrete task handlers and shared primitives only where already proven.  
**Failure handling:** Task dependencies circular, hidden optional step blocks whole pack, language strings in semantics.  
**References:** R08  
**Do not:** No generic workflow builder.

### P3-02 — Get Connected

**Model:** `LOW`  
**Source anchors:** S12,S09  
**Tests first:** Tests for guide/copy/open/translate/complete; provider unavailable leaves task resumable.  
**Contract / interface:** GetConnected input/result schema only.  
**Core implementation:** Reuse ActionCard and YISHU handoff; static provider guide data must carry source/freshness if factual.  
**Failure handling:** User cannot use provider, unsupported language, stale guide.  
**References:** R05  
**Do not:** No telecom account automation.

### P3-03 — Get to Destination

**Model:** `LOW`  
**Source anchors:** S16,S08  
**Tests first:** Tests for exact match, ambiguous candidates, no match, stale result, local-language address action.  
**Contract / interface:** Consume frozen CLP LocationRef only.  
**Core implementation:** Adapter call → mapper → task validator → ActionCard.  
**Failure handling:** Ambiguous result auto-selected, missing coordinates, stale fact labeled current.  
**References:** R06  
**Do not:** No local POI/address master.

### P3-04 — Money

**Model:** `HIGH`  
**Source anchors:** S16,S01  
**Tests first:** Tests before code: stale rate/current claim, missing evidence, payment credential input rejection, unknown payment readiness.  
**Contract / interface:** Freeze Money task output claims and prohibited fields; use decision table only.  
**Core implementation:** Implement conservative guidance using evidence validators and location refs.  
**Failure handling:** Financial claim without evidence, stale rate, provider outage, user asks to execute payment.  
**References:** R03  
**Do not:** No payment, investment advice, credential storage or invented live rate.

### P3-05 — Communicate

**Model:** `LOW`  
**Source anchors:** S09,S10  
**Tests first:** Reuse translation integrity suite; add task context fixtures for taxi/hotel/landlord/merchant/repair.  
**Contract / interface:** Use P2-02 YISHU contract unchanged.  
**Core implementation:** Task builds context/protected values → orchestrator → local validation → ActionCard.  
**Failure handling:** Integrity failure, review-required, unsupported pair, source text sensitive logging.  
**References:** R05  
**Do not:** Do not bypass existing verifyIntegrity/assertDeliverable pattern.

### P3-06 — Current Situation

**Model:** `HIGH`  
**Source anchors:** S15,S16  
**Tests first:** Scenario tests: relevant disruption affects task; irrelevant article does not; unknown time stays unknown; stale evidence cannot produce ACT.  
**Contract / interface:** Freeze ForeignUserImpact severity/actionability meanings and evidence minimum.  
**Core implementation:** Deterministic impact mapping/decision table around CrawlKit evidence; LLM may propose classification only if AI Runtime path enabled.  
**Failure handling:** News summary becomes fact, location mismatch, expired event, unsupported severity.  
**References:** R08  
**Do not:** No generic news feed/trend engine.

### P3-07 — First72 End-to-End Gate

**Model:** `LOW`  
**Source anchors:** S01,S09,S12  
**Tests first:** Implement prescribed Chinese/English scenario fixtures through task API/domain; include provider failures and resume.  
**Contract / interface:** No new contract.  
**Core implementation:** Use adapter fakes; same semantic expected state across locales.  
**Failure handling:** Locale changes task semantics, flaky date, fake bypasses real mapper.  
**References:** R05  
**Do not:** Do not expand scope while fixing E2E failures.

### P4-01 — Task/Context API

**Model:** `LOW`  
**Source anchors:** S07  
**Tests first:** Route integration tests first for context/task/saved/reminder/correction/help endpoints.  
**Contract / interface:** Runtime schemas are canonical DTO definitions.  
**Core implementation:** Refactor compose to injectable dependencies; thin routes call life-task use cases.  
**Failure handling:** Global singleton test leakage, invalid request reaches domain, Prisma type leak.  
**References:** R01,R02  
**Do not:** Do not put business decisions in Hono handlers.

### P4-02 — Integration API Composition

**Model:** `LOW`  
**Source anchors:** S07  
**Tests first:** Tests assert Web-facing API never exposes raw provider payload/error.  
**Contract / interface:** Task-level DTOs only.  
**Core implementation:** Map normalized adapter results to task results in composition/application layer.  
**Failure handling:** Provider enum leaks, HTTP status mapping inconsistent.  
**References:** R06  
**Do not:** Avoid raw /proxy endpoints unless explicitly required for L0/L1 handoff.

### P4-03 — Bilingual Web Shell

**Model:** `LOW`  
**Source anchors:** S13  
**Tests first:** Route/render tests for zh-CN/en and unsupported locale.  
**Contract / interface:** Stable semantic keys + two dictionaries.  
**Core implementation:** Use app/[lang] or equivalent supported by installed Next; static UI dictionaries loaded server-side.  
**Failure handling:** Missing key, invalid locale, YISHU called for static UI.  
**References:** R04  
**Do not:** Do not duplicate pages per language.

### P4-04 — Task-first Home + Resume

**Model:** `LOW`  
**Source anchors:** S13  
**Tests first:** Tests/render assertions for quick actions and resume order.  
**Contract / interface:** Home consumes task summary DTO.  
**Core implementation:** Task-first home, resume cards, natural-language input/search entry.  
**Failure handling:** Empty user state, completed pack, blocked task.  
**References:** R04  
**Do not:** Do not reintroduce “行情/资讯” as product center.

### P4-05 — Task Workspace / Action Cards

**Model:** `LOW`  
**Source anchors:** S13  
**Tests first:** Component/render tests for evidence/freshness/action kinds and blocked state.  
**Contract / interface:** ActionCard contract from P1-04 is single source.  
**Core implementation:** Reusable server/client component split only where interactivity needs client.  
**Failure handling:** Unsafe URL/call action, stale evidence hidden, missing action label.  
**References:** R04  
**Do not:** Do not let component invent domain state.

### P4-06 — Chat + Contextual Forms

**Model:** `HIGH`  
**Source anchors:** S11,S07  
**Tests first:** Tests: quick action bypasses LLM; NL proposal valid → accepted; invalid/missing fields → contextual form; hallucinated task type rejected.  
**Contract / interface:** Freeze TaskProposal schema; AI Runtime optional and proposal-only.  
**Core implementation:** Intent helper returns typed proposal; deterministic registry validates task type/fields.  
**Failure handling:** LLM unavailable, ambiguous intent, prompt injection text, unsupported task.  
**References:** R10,R02  
**Do not:** No autonomous agent loop and no model output directly triggering external action.

### P4-07 — Web/API E2E

**Model:** `LOW`  
**Source anchors:** S07,S13  
**Tests first:** E2E covers First72 start→step→action→complete→resume; adapter fakes include failures.  
**Contract / interface:** No new contract.  
**Core implementation:** Use existing Vitest/app.fetch for API; add browser E2E dependency only if project chooses it explicitly.  
**Failure handling:** Test-only shortcuts diverge from production composition.  
**References:** R05  
**Do not:** Do not add large test framework solely for one path unless current stack cannot verify it.

### P5-01 — Housing & Bills

**Model:** `LOW`  
**Source anchors:** S12,S10  
**Tests first:** Cases for rent/electricity/water/internet; due item; landlord translation; no payment.  
**Contract / interface:** HousingBillTask simple typed records/actions.  
**Core implementation:** Reuse reminders, saved contact, ActionCard and YISHU.  
**Failure handling:** User enters credential/OTP, stale amount treated verified.  
**References:** R05  
**Do not:** No billing/payment integration platform.

### P5-02 — Connectivity

**Model:** `LOW`  
**Source anchors:** S12  
**Tests first:** Reuse GetConnected tests; add recurring top-up/package guide and provider context.  
**Contract / interface:** No new generic account model.  
**Core implementation:** Compose existing primitives; store non-secret provider/account label only.  
**Failure handling:** Secret/token accidentally persisted.  
**References:** R05  
**Do not:** No provider account automation.

### P5-03 — Local Service / Repair

**Model:** `LOW`  
**Source anchors:** S12,S10  
**Tests first:** Cases for AC/plumbing/internet/appliance; structured problem → nearby service → translate → handoff.  
**Contract / interface:** Service category enum/versioned mapping kept small.  
**Core implementation:** Use CLP nearby + YISHU + saved contacts; deterministic result ordering unless product rule says otherwise.  
**Failure handling:** No results, ambiguous service, stale contact, unsupported category.  
**References:** R06  
**Do not:** No marketplace ranking/review platform.

### P5-04 — Document Reminder

**Model:** `HIGH`  
**Source anchors:** S14,S16  
**Tests first:** Tests reject passport number/scan and credentials; due/expired dates with frozen clock; official-link evidence.  
**Contract / interface:** Freeze allowed fields: document type, label, expiry date only.  
**Core implementation:** Reminder + checklist; no legal determination beyond clearly sourced static checklist.  
**Failure handling:** User attempts to store document id, invalid date, stale legal guidance.  
**References:** R05  
**Do not:** No visa/legal advice engine or government submission.

### P5-05 — Saved Places / Contacts / Due Soon

**Model:** `LOW`  
**Source anchors:** S12  
**Tests first:** Tests for saved LocationRef/contact and Due Soon/This Month/Completed buckets.  
**Contract / interface:** Minimal query contracts only.  
**Core implementation:** Simple persistence/query; compute due buckets deterministically.  
**Failure handling:** Timezone/date boundary, deleted external location, duplicate saved item.  
**References:** R05  
**Do not:** No generic scheduler/address-book system.

### P6-01 — Correction Capture

**Model:** `LOW`  
**Source anchors:** S17  
**Tests first:** Tests for reason enum, note, task/step linkage; unknown reason rejected.  
**Contract / interface:** Correction is evidence, not automatic rule.  
**Core implementation:** Reuse correction queue patterns where semantics fit; persist append-only correction.  
**Failure handling:** Correction overwrites original result, sensitive text leakage.  
**References:** R05  
**Do not:** No Pattern/Rule generation.

### P6-02 — Human Help Handoff

**Model:** `HIGH`  
**Source anchors:** S12,S14  
**Tests first:** Tests explicitly reject secret/document fields and verify minimum handoff payload.  
**Contract / interface:** Freeze HelpRequest allowlist and redaction policy.  
**Core implementation:** Build allowlist DTO; handoff to existing service channel/interface only after validation.  
**Failure handling:** Free-text includes secrets, missing consent/contact method, duplicate request.  
**References:** R02  
**Do not:** Never forward whole UserContext automatically.

### P6-03 — Minimal Operator Review

**Model:** `LOW`  
**Source anchors:** S17,S13  
**Tests first:** Operator list/detail tests for validation failure, stale evidence, correction, unresolved task, help request.  
**Contract / interface:** Read-only/review actions only as required.  
**Core implementation:** Minimal pages/endpoints; reuse task IDs/evidence refs.  
**Failure handling:** Operator UI becomes editing studio or bypasses source records.  
**References:** R04  
**Do not:** No full Harness/Knowledge/Rule Studio.

### P6-04 — Privacy Guard Tests

**Model:** `LOW`  
**Source anchors:** S14,S07  
**Tests first:** Property/table tests post prohibited keys through every normal write API and assert rejection/non-persistence.  
**Contract / interface:** Use central sensitive-field policy/test fixture.  
**Core implementation:** Test schemas and repositories, not string grep only.  
**Failure handling:** Nested secret field, alternative key casing, free-text unavoidable — ensure audit policy handles it.  
**References:** R05,R02  
**Do not:** Do not claim full DLP; enforce explicit v0.2 prohibited structured fields.

### P7-01 — Scenario Fixture Pack

**Model:** `LOW`  
**Source anchors:** S01,S12  
**Tests first:** Implement the 15 prescribed scenario fixtures with deterministic clock and provider fakes.  
**Contract / interface:** Scenario fixture schema stays test-only.  
**Core implementation:** Prefer table-driven fixtures reusable across domain/API where possible.  
**Failure handling:** Fixtures encode implementation details, locale differences change expectations.  
**References:** R05  
**Do not:** No evaluation platform/dashboard.

### P7-02 — External Contract Compatibility Gate

**Model:** `HIGH`  
**Source anchors:** S08,S09  
**Tests first:** Run consumer contracts against declared provider versions/capabilities; produce compatibility matrix.  
**Contract / interface:** External requirements document is normative; decide HARD vs feature-scoped dependency.  
**Core implementation:** Gate dependent feature only when optional capability missing; fail release for hard contract mismatch.  
**Failure handling:** Provider “healthy” but contract incompatible, capability missing, stale fixture.  
**References:** R06  
**Do not:** Do not patch provider deficiency inside xcrossify.

### P7-03 — Dependency Architecture Gate

**Model:** `LOW`  
**Source anchors:** S05  
**Tests first:** Add depcruise rules/tests for life-task/adapters/no DB bypass/no direct provider SDK if config exists.  
**Contract / interface:** Document intended dependency directions.  
**Core implementation:** Update existing dependency config minimally.  
**Failure handling:** Rule accidentally blocks legitimate core imports or allows cross-module bypass.  
**References:** R08  
**Do not:** No wholesale architecture-lint rewrite.

### P7-04 — Project Documentation Update

**Model:** `LOW`  
**Source anchors:** S07,S13  
**Tests first:** Docs validation checklist: version, commands, authoritative links, no stale v0.3.1 product claims.  
**Contract / interface:** README/CLAUDE/AGENTS/docs README point to one v0.2 authority.  
**Core implementation:** Update project docs only; legacy docs marked superseded or archived.  
**Failure handling:** Conflicting instructions between AGENTS and CLAUDE.  
**References:** R10  
**Do not:** Do not ship historical PRDs in active task context.

### P7-05 — Final Verification

**Model:** `HIGH`  
**Source anchors:** S01,S02,S07  
**Tests first:** Run full verification + contract + E2E + privacy + scenarios; inspect failures, do not just rerun.  
**Contract / interface:** Release criteria from PRD/task pack are normative.  
**Core implementation:** Fix only release blockers, record deferred/external blockers and exact commit/status.  
**Failure handling:** Pre-existing failure misclassified, skipped DB tests, external contract fixture stale.  
**References:** R05  
**Do not:** No release sign-off with TODO/BLOCKED hard tasks.


---

## 7. Scheduler Policy

Recommended execution routing:

```text
HIGH: semantic contract / migration / safety / external boundary / final gate
LOW: code generation after those contracts are frozen
```

Current distribution:

```text
LOW  = 31/51
HIGH = 20/51
```

This split is intentional: use higher-quality models only where a wrong decision would create durable architecture/data/safety debt. LOW tasks should be parallelized only when their dependency gates are green.

## 8. Completion Evidence Required from Every Model

Every task completion report must include:

```text
Task ID
Model class used: LOW/HIGH
Files changed
Tests added/changed
Commands run
Acceptance criteria result
External blockers (EXT-*), if any
Known deferred items
```

A LOW model must never silently broaden scope to make a test pass.
