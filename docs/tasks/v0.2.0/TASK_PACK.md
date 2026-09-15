# xcrossify v0.2.0 — Codex Task Pack

**Input baseline:** PRD v0.2.0 Final + L2 Architecture Evidence  
**Execution rule:** current repository only; no greenfield rewrite.  
**External capabilities:** see `EXTERNAL_SYSTEM_REQUIREMENTS_v0.2.0.md`.  
**Model label:** `HIGH` = high-quality reasoning/semantic ownership; `LOW` = lower-cost implementation after dependencies are frozen.

**L3 rule:** Before executing a task, read its matching section in `docs/v0.2.0/L3_IMPLEMENTATION_EVIDENCE.md`. LOW tasks must not invent missing contracts.

---

# 1. Global Execution Rules

1. Work on the current `0.1.0` monorepo.
2. Phase 0 must pass before product feature phases.
3. Every task must preserve current invariants unless the task explicitly changes an invariant.
4. No direct Provider SDK/model routing in xcrossify.
5. No crawler implementation, translation engine, or location master in xcrossify.
6. External system gaps are recorded as `EXT-*` requirements, not implemented locally.
7. Every new HTTP boundary has runtime schema validation.
8. Every external adapter has contract tests and normalized error mapping.
9. No generic workflow/rules/evaluation engine.
10. `pnpm verify` must stay green at every phase gate.

---

# 2. Task DAG

```text
P0 Reliability
   ↓
P1 Life Task Foundation
   ↓
P2 External Adapter Contracts ─────→ EXT readiness
   ↓
P3 First 72 Hours
   ↓
P4 API + Web Product Slice
   ↓
P5 Resident Essentials
   ↓
P6 Corrections / Human Help
   ↓
P7 End-to-End Validation / Docs
```

P1 and P2 may partially run in parallel after P0 contract decisions are frozen.

---

# 3. Phase 0 — Reliability

## P0-01 Durable Processing State — HIGH

**Goal:** prevent work from being marked complete before durable result persistence.

Implement explicit processing states for existing acquisition/processing flow.

Minimum:

```text
RECEIVED
PROCESSING
STORED
SKIPPED
FAILED_RETRYABLE
FAILED_TERMINAL
```

**Acceptance:**
- failure after extraction but before durable card write remains retryable;
- duplicate retry does not create duplicate durable result;
- tests simulate crash/failure boundaries.

**Depends:** none.

---

## P0-02 RawBlob / RawCapture Split — HIGH

Split content identity from observation identity.

```text
RawBlob
  hash
  bytes/objectRef
  contentType

RawCapture
  id
  blobHash
  source/origin
  capturedAt
  metadata
```

**Acceptance:**
- identical bytes captured twice can create two captures;
- one blob may be shared;
- existing archive invariant remains append-only;
- migration preserves existing raw snapshots.

---

## P0-03 Prisma Atomicity / Concurrency — HIGH

Fix:
- find→create races;
- supersede transactionality;
- correction races;
- alias/update conflicts where present.

Use:
- unique constraints;
- transaction;
- retry handling;
- OCC/version token where appropriate.

**Acceptance:**
- concurrent tests cover conflicting writes;
- no partial supersession;
- bounded retry on serialization/write conflict.

---

## P0-04 Historical Supersession Semantics — HIGH

Prevent a later recorded correction from incorrectly leaking into earlier `asOf` semantics.

Choose and implement a history-safe supersession representation.

**Human gate required.**

**Acceptance:**
- historical query before correction does not see future correction metadata;
- current query sees latest valid result;
- regression tests cover bitemporal behavior.

---

## P0-05 Runtime API Validation — LOW

Adopt Hono runtime schemas for current and new endpoints.

**Acceptance:**
- invalid date/body/enum/id returns deterministic 4xx;
- no `ctx.req.json<T>()` used as the only validation mechanism.

---

## P0-06 Production Composition / No Silent Mock — LOW

Production startup must fail fast when required public services are missing.

Mocks allowed only in explicit test/dev mode.

**Acceptance:**
- production cannot instantiate MockCrawler/MockTranslation silently;
- configuration errors are actionable.

---

## P0-07 Telemetry / Operational Audit Split — HIGH

Separate:
- deidentified product analytics;
- restricted operational audit.

**Acceptance:**
- analytics excludes raw user text/client identity trajectory;
- operational log has explicit retention/access boundary;
- existing telemetry tests updated.

**Human privacy gate required.**

---

## P0-08 API Integration Test Harness — LOW

Add app-level API tests against:
- runtime validation;
- in-memory store;
- test DB when configured;
- adapter fakes.

**Acceptance:** core routes and failure paths are exercised through `app.fetch`.

---

## P0-09 Phase-0 Gate — LOW

Run:
```text
typecheck
unit tests
DB contract tests
API integration tests
dependency rules
```

No product feature phase may close while Phase 0 has unresolved P0 defects.

---

# 4. Phase 1 — Life Task Foundation

## P1-01 Create `packages/life-task` — LOW

Create only one new product package.

Initial folders:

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

No generic engine.

---

## P1-02 User Context Model — LOW

Implement minimal `UserContext`.

Include:
- preferredLanguage;
- nationality optional;
- arrivalDate optional;
- current/home/office LocationRef;
- SIM readiness;
- payment readiness.

Exclude sensitive identity data.

---

## P1-03 TaskPack / TaskStep State Contract — HIGH

Implement typed states and legal transition function.

```text
TODO
IN_PROGRESS
DONE
BLOCKED
```

**Acceptance:**
- illegal transitions rejected deterministically;
- transitions idempotent where expected;
- blocking reason supported.

---

## P1-04 Action Card Contract — LOW

Implement language-neutral action primitives:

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

Action Card supports evidence/freshness/warning metadata.

---

## P1-05 Evidence Requirement + Validator Primitive — HIGH

Implement the minimum Harness primitives:
- Constraint;
- EvidenceRequirement;
- Validator;
- simple typed decision table.

Do not introduce a generic rules engine.

---

## P1-06 Additive Prisma Task Models — HIGH

Add:
- UserContext;
- TaskPack;
- TaskStep;
- SavedPlace;
- SavedContact;
- Reminder;
- TaskCorrection;
- HelpRequest;
- TaskEvidenceRef.

**Acceptance:**
- additive migration;
- no duplicate canonical location tables;
- LocationRef only.

---

## P1-07 Task Repository / Store Mapping — LOW

Use existing storage boundary conventions.

Task persistence must not bypass established DB access rules.

---

## P1-08 Foundation Unit Tests — LOW

Cover:
- task state;
- action cards;
- evidence requirements;
- user context;
- persistence mapping.

---

# 5. Phase 2 — External Adapter Contracts

External provider implementation work belongs in the external projects.
xcrossify only implements consumer adapters and tests.

## P2-01 City Location Consumer Adapter — HIGH

Create `packages/city-location-client`.

Implement the consumer contract defined by `EXT-CLP-*`.

Must provide:
- real HTTP client;
- test fake;
- error normalization;
- version/capability check;
- contract tests.

**External dependency:** EXT-CLP.

---

## P2-02 YISHU Adapter Refactor — HIGH

Refactor existing `translation-client` to the YISHU consumer contract.

Keep consumer-side integrity verification.

Remove assumptions that xcrossify owns translation execution/master data.

**External dependency:** EXT-YISHU.

---

## P2-03 CrawlKit Adapter Refactor — HIGH

Refactor `crawler-client` to CrawlKit consumer contract.

Retain only xcrossify-side source/evidence policies that are genuinely domain policy.

Move generic crawl execution/scheduling/extraction capability requirements to EXT-CRAWLKIT.

---

## P2-04 AI Runtime Boundary for LLM Features — HIGH

If NL task input or LLM-generated structured proposals are enabled:

- add a thin AI Runtime client/adapter;
- remove/direct-provider paths if any;
- xcrossify provides task schema/context;
- AI Runtime provides model execution/routing;
- deterministic validation remains local.

**External dependency:** EXT-AIRUNTIME.

If v0.2 runs without LLM task parsing, this task may be `NOT_REQUIRED`.

---

## P2-05 Adapter Resilience / Error Mapping — LOW

Normalize external failures to:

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

Add:
- timeout;
- safe bounded retry;
- correlation id;
- no fabricated fallback.

---

## P2-06 Consumer Contract Test Suite — LOW

Run actual client code against contract fixtures/fakes.

Cover only interactions xcrossify consumes.

Do not test provider internal functionality.

---

# 6. Phase 3 — First 72 Hours Vertical Slice

## P3-01 First72 TaskPack Definition — HIGH

Define one concrete workflow with five task steps:

```text
GET_CONNECTED
GET_TO_DESTINATION
MONEY
COMMUNICATE
CURRENT_SITUATION
```

No DSL.

---

## P3-02 Get Connected — LOW

Implement:
- guide;
- provider handoff;
- translate/copy/open actions;
- completion state.

No telecom account automation.

---

## P3-03 Get to Destination — LOW

Use City Location adapter.

Implement:
- resolve destination;
- multilingual address display;
- evidence/freshness;
- map/open/copy actions;
- ambiguity handling.

No local location master.

---

## P3-04 Money — HIGH

Implement:
- payment readiness;
- cash/exchange guidance;
- relevant location references;
- freshness checks.

Explicitly prevent:
- payment commit;
- credential storage;
- stale rate presented as current.

---

## P3-05 Communicate — LOW

Implement task-scoped YISHU translation for:
- taxi;
- hotel;
- landlord;
- merchant;
- repair/service.

Consumer-side protected-value/integrity validation remains mandatory.

---

## P3-06 Current Situation — HIGH

Use CrawlKit evidence.

Implement:
```text
Evidence
→ foreign-user relevance
→ affected task/location
→ severity/actionability
→ task warning Action Card
```

No general news feed.

---

## P3-07 First72 End-to-End Gate — LOW

Create end-to-end scenarios for Chinese and English users.

**Acceptance:**
- same task semantics;
- provider failures handled;
- ambiguous location handled;
- stale evidence cannot become confident current advice;
- task can resume.

---

# 7. Phase 4 — API + Web Product Slice

## P4-01 Task/Context API — LOW

Add runtime-validated endpoints for:
- context;
- task packs;
- task state transition;
- saved places/contacts;
- reminders;
- corrections;
- help requests.

---

## P4-02 Integration API Composition — LOW

Expose task-level operations rather than raw provider passthrough where possible.

Provider-specific payloads do not leak into Web.

---

## P4-03 Bilingual Web Shell — LOW

Rewrite Web in place with:
- `zh-CN`;
- `en`;
- locale-aware routing/dictionaries;
- language-neutral task/action keys.

Static UI localization does not call YISHU.

---

## P4-04 Task-first Home + Resume — LOW

Implement:
- Quick Actions;
- search/input;
- current task progress;
- resume.

---

## P4-05 Task Workspace / Action Cards — LOW

Implement reusable:
- Context;
- Current Step;
- Important Facts;
- Evidence/Freshness;
- Action Cards;
- Complete / Need Help.

---

## P4-06 Chat + Contextual Forms — HIGH

Natural language is a helper, not the only UI.

If AI Runtime is enabled:
- LLM only proposes structured task/input;
- schema + task validator decides acceptance.

Forms appear only when required fields are missing.

---

## P4-07 Web/API E2E — LOW

Cover the complete First72 UI/API path with adapter fakes.

---

# 8. Phase 5 — Resident Essentials

## P5-01 Housing & Bills — LOW

Support:
- rent;
- electricity;
- water;
- internet;
- landlord communication.

Actions:
```text
VIEW
PREPARE
COPY
TRANSLATE
OPEN
COMPLETE
```

No payment automation.

---

## P5-02 Connectivity — LOW

Reuse First72 connectivity components.

Add recurring provider/account context without storing secrets.

---

## P5-03 Local Service / Repair — LOW

Implement:
```text
Problem
→ structured description
→ relevant service/location
→ YISHU communication support
→ contact/open/copy
→ outcome
```

No marketplace ranking platform.

---

## P5-04 Document Reminder — HIGH

Store only:
- document type;
- user label;
- expiry date.

No document number/scan.

Provide:
- reminder;
- checklist;
- evidence/official link.

---

## P5-05 Saved Places / Contacts / Due Soon — LOW

Implement minimal recurring-life dashboard.

No generic scheduler engine.

---

# 9. Phase 6 — Corrections / Human Help / Minimal Operator

## P6-01 Correction Capture — LOW

Persist:
- task run/step;
- reason code;
- note/correction;
- timestamp.

No Pattern/Rule generation.

---

## P6-02 Human Help Handoff — HIGH

Carry minimum:
- task;
- location ref;
- language;
- problem summary;
- contact preference.

Sensitive fields are rejected.

---

## P6-03 Minimal Operator Review — LOW

Show:
- failed validation;
- stale evidence;
- correction;
- unresolved task;
- help request.

No full Harness Studio.

---

## P6-04 Privacy Guard Tests — LOW

Assert prohibited data cannot be persisted through normal APIs:
- password;
- OTP;
- payment credentials;
- passport number/scan;
- government credentials.

---

# 10. Phase 7 — Validation / Release

## P7-01 Scenario Fixture Pack — LOW

Implement approximately 15 scenarios from the PRD.

---

## P7-02 External Contract Compatibility Gate — HIGH

Verify all required provider capabilities/versions.

Missing hard capability blocks only the dependent feature, not unrelated product areas.

---

## P7-03 Dependency Architecture Gate — LOW

Update dependency-cruiser rules for:
- `life-task`;
- new adapters;
- no direct provider implementation;
- no DB bypass.

---

## P7-04 Project Documentation Update — LOW

Update only current authoritative docs:
- README;
- CLAUDE/AGENTS if present;
- architecture/current version docs.

Remove stale product wording where it conflicts with v0.2.0.

---

## P7-05 Final Verification — HIGH

Required:

```text
pnpm verify
API integration
DB integration
consumer contracts
First72 E2E
Resident Essentials E2E
privacy tests
scenario suite
```

Produce final closeout with known deferred items.

---

# 11. External Dependency Matrix

| mm task | External requirement |
|---|---|
| P2-01 / P3-03 | EXT-CLP |
| P2-02 / P3-05 / P5-01/P5-03 translation | EXT-YISHU |
| P2-03 / P3-06 | EXT-CRAWLKIT |
| P2-04 / P4-06 | EXT-AIRUNTIME when LLM NL input enabled |

Provider-side implementation tasks are **not part of this Task Pack**.

---

# 12. Human / High-Reasoning Gates

Do not auto-merge without explicit review:

```text
P0-03 Prisma concurrency
P0-04 bitemporal supersession
P0-07 privacy split
P1-03 task transition contract
P1-05 evidence/validator semantics
P1-06 schema migration
P2-* public service contracts
P3-04 money safety
P3-06 current-situation actionability
P5-04 document reminder safety
P6-02 human help privacy
P7-02 external compatibility
```

---

# 13. Definition of Task Completion

A task is DONE only when:

1. implementation exists;
2. relevant tests exist;
3. no new unrelated abstraction was introduced;
4. external provider gaps were not implemented locally;
5. `pnpm typecheck` passes;
6. relevant tests pass;
7. dependency rules pass for changed modules;
8. task acceptance criteria are explicitly recorded.
