# DESIGN — v0.2.0 Target Architecture

Authoritative details: `v0.2.0/PRD.md` and `v0.2.0/L2_ARCHITECTURE_EVIDENCE.md`.

```text
Foreign User
  ↓
Task-first Web (zh-CN / en)
  ↓
Hono API / runtime validation
  ↓
packages/life-task
  ├─ First 72 Hours
  ├─ Resident Essentials
  ├─ constraints / validators
  └─ Action Cards / task progress
  ↓                         ↓
packages/core           public-service adapters
truth/evidence/store    City Location / YISHU / CrawlKit / AI Runtime
```

Design rules:
- current monorepo evolves incrementally;
- `core` invariants stay centralized;
- new product logic is vertical-slice/task oriented;
- external systems use anti-corruption adapters;
- no DB transaction spans remote calls;
- no generic workflow/rule/harness platform in v0.2.0;
- static UI localization is local dictionaries; YISHU handles task/user translation;
- L0/L1 Foreign Access only.
