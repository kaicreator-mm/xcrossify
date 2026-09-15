# AGENTS.md — xcrossify v0.2.0 Codex Instructions

This file is the root execution contract for Codex.

## 1. Authority order

For v0.2.0 implementation use, in order:

1. explicit user instruction;
2. this `AGENTS.md`;
3. `docs/tasks/v0.2.0/TASK_PACK.md` and matching L3 task section;
4. `docs/v0.2.0/PRD.md`;
5. `docs/v0.2.0/L2_ARCHITECTURE_EVIDENCE.md`;
6. current source/tests.

If an older document conflicts, the v0.2.0 documents above win.

## 2. Repository rule

Work on the current `0.1.0` monorepo. Do not create a parallel v2 app or rewrite the repository.

Preserve existing correctness assets:

```text
provenance
freshness
Unknown/NoRecord
evidence/archive
deterministic validation
Store boundary
translation integrity checks
regression tests
```

## 3. Model routing

Every task in the task pack is labeled `LOW` or `HIGH`.

- `LOW`: execute exactly from L3; do not redesign contracts.
- `HIGH`: own semantic decisions and tests for that task.
- A LOW task with an ambiguous prerequisite becomes `BLOCKED_SPEC`.
- A missing provider capability becomes `BLOCKED_EXTERNAL` with its exact `EXT-*` requirement.

Do not solve an external-system gap inside xcrossify.

## 4. No framework trap

v0.2.0 does not introduce generic:

```text
Workflow Engine
Rules Engine
Domain Harness Platform
Evaluation Platform
Replay Platform
Connector Marketplace
```

New product code starts in one `packages/life-task` package. Extract an abstraction only after at least two real task implementations prove the same need.

## 5. External ownership

Do not implement locally:

```text
canonical location/POI/address → City Location Platform
translation execution/model routing → YISHU
crawling/browser/anti-crawl → CrawlKit
LLM provider/model routing/fallback → AI Runtime
```

Use typed consumer adapters and contract tests.

## 6. Safety / privacy

Normal v0.2.0 business storage must reject:

```text
password
OTP
payment credentials
bank-card secrets
passport number/scan
government account credentials
```

No payment commit, login proxy, OTP handling or government submission automation.

## 7. Implementation discipline

For each task follow:

```text
Tests
→ Contract / Interface
→ Core Implementation
→ Failure Handling
→ Docs only if contract changed
```

Do not hold a DB transaction across a remote service call.
Do not use TypeScript casts as runtime validation.
Production must never silently fall back to mocks.
LLM output is proposal-only; deterministic code decides acceptance/action.

## 8. Verification

At each task/phase run the checks relevant to changed code. At phase gates run:

```bash
pnpm typecheck
pnpm test
pnpm depcruise
```

Final release also requires DB integration, consumer contract, scenario/E2E and privacy suites from the task pack.

## 9. Completion report

For every task report:

```text
Task ID
Model class: LOW/HIGH
Files changed
Tests changed
Commands run
Acceptance criteria
Blockers/deferred items
```

Do not mark DONE when an acceptance criterion is skipped.
