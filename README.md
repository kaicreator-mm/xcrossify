# xcrossify

**Current code baseline:** `0.1.0`  
**Target release:** `0.2.0`

xcrossify is an AI-native **Life Task Hub for Chinese and other foreign users living, working, doing business, and traveling in Myanmar**.

The v0.2.0 product proof is intentionally focused on:

```text
First 72 Hours
+ Resident Essentials
```

Core product flow:

```text
User Goal
→ Task
→ Context / Evidence
→ Deterministic Validation
→ Action Card / External Handoff
→ Progress / Result
```

## Public service boundaries

- **City Location Platform** — canonical places/POI/address/location search, provenance and freshness.
- **YISHU** — translation execution and language-processing capability.
- **CrawlKit** — public web/news acquisition and raw evidence.
- **AI Runtime** — model/provider execution only when an LLM-backed task-input feature is enabled.

xcrossify owns the foreign-user task semantics, evidence requirements, constraints, validation, actionability, task progress and L0/L1 Foreign Access Bridge. It must not duplicate those external services.

## Repository strategy

v0.2.0 evolves the current monorepo; it is **not a greenfield rewrite**.

```text
packages/core      retain + Phase-0 reliability refactor
packages/life-task add one concrete task package
apps/api           refactor in place
apps/web           rewrite product UX in place
Prisma             additive migrations only
```

## Authoritative v0.2.0 docs

Start here:

1. `docs/v0.2.0/PRD.md`
2. `docs/v0.2.0/L2_ARCHITECTURE_EVIDENCE.md`
3. `docs/v0.2.0/L3_IMPLEMENTATION_EVIDENCE.md`
4. `docs/v0.2.0/EXTERNAL_SYSTEM_REQUIREMENTS.md`
5. `docs/tasks/v0.2.0/TASK_PACK.md`
6. `docs/tasks/v0.2.0/STATUS.md`

Old product-shape/version documents are non-authoritative for v0.2.0 unless one of the files above explicitly cites them.

## Verification

```bash
pnpm install
pnpm verify
```

Phase-specific DB/contract/E2E tests defined in the task pack must also pass before release.
