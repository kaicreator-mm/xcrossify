# CODE — v0.2.0 Source Map

## Retain / refactor

- `packages/core` — Store/Archive, provenance, freshness, evidence, deterministic guards. Phase 0 fixes reliability/history/privacy gaps.
- `packages/crawler-client` — evolve into CrawlKit consumer adapter.
- `packages/translation-client` — evolve into YISHU consumer adapter; retain consumer-side integrity checks.
- `packages/translate` — task-scoped translation presentation/review.
- `packages/service` — selectively reuse checklist/task/human-handoff patterns.
- `packages/assistant` — refactor from NL2Query toward optional structured task-input proposal.

## Add

- `packages/life-task` — only new main product package in v0.2.0.
- `packages/city-location-client` — City Location consumer adapter.

## Rewrite/refactor in place

- `apps/web` — rewrite as bilingual task-first UI.
- `apps/api` — refactor to runtime-validated task/context/action APIs.

## Persistence

Keep existing Prisma schema and migrate additively. Do not build a second canonical location store. Full target models and migration constraints are defined in the PRD and Task Pack.
