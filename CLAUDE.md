# CLAUDE.md — xcrossify v0.2.0 Engineering Contract

This repository is evolving from code baseline `0.1.0` to target `0.2.0`.

## Product center

xcrossify is the foreigner-centric **Myanmar Life Task Hub**. v0.2.0 proves the product through `First 72 Hours + Resident Essentials`; it does not build a generic platform first.

## Non-negotiable invariants

1. LLMs only propose. Deterministic code validates and authorizes delivery/action.
2. Provenance cannot be elevated.
3. Stale facts cannot be presented as current.
4. User-facing factual numbers require evidence; no LLM-invented numbers.
5. Protected translation values must survive translation intact.
6. Unknown/NoRecord stays unknown; no inferred fill.
7. Storage access follows the repository Store/repository boundary; no route/UI direct Prisma use.
8. Raw evidence/history required by the contract is not destructively rewritten.
9. Production does not silently fall back to mocks.
10. External capabilities stay external: City Location, YISHU, CrawlKit, and AI Runtime ownership boundaries must be respected.
11. Normal v0.2.0 storage rejects OTP/password/payment credentials/passport number or scan/government credentials.
12. DONE requires tests + typecheck + dependency rules relevant to the task.

## v0.2.0 execution docs

- `docs/v0.2.0/PRD.md`
- `docs/v0.2.0/L2_ARCHITECTURE_EVIDENCE.md`
- `docs/v0.2.0/L3_IMPLEMENTATION_EVIDENCE.md`
- `docs/v0.2.0/EXTERNAL_SYSTEM_REQUIREMENTS.md`
- `docs/tasks/v0.2.0/TASK_PACK.md`
- `docs/tasks/v0.2.0/STATUS.md`

These supersede old product-shape/version guidance for v0.2.0.

## Architecture

```text
apps/web      task-first bilingual UX; rewrite in place
apps/api      Hono composition root; refactor in place
packages/core retain truth/evidence/store invariants; Phase-0 fixes
packages/life-task one new concrete task package
crawler-client → CrawlKit consumer adapter
translation-client → YISHU consumer adapter
city-location-client → City Location consumer adapter
```

Do not create generic `domain`, `harness`, `evaluation`, `workflow-engine`, `rules-engine`, or `tool-platform` packages in v0.2.0.

## Workflow

Before coding a task:

1. read its Task Pack section;
2. read matching L3 section;
3. confirm model class LOW/HIGH;
4. confirm external `EXT-*` dependencies;
5. write/adjust tests first;
6. implement smallest code that satisfies frozen contract;
7. run focused tests, then phase gates.

If the provider lacks a required capability, mark `BLOCKED_EXTERNAL`; do not recreate it here.

## RTK

If RTK is installed in the environment, prefer it for compact command output (`rtk git`, `rtk vitest`, `rtk tsc`, etc.). If it is unavailable, use the normal underlying command; RTK availability is not a product requirement.

<!-- rtk-instructions v2 -->
# RTK (Rust Token Killer) - Token-Optimized Commands

## Golden Rule

**Always prefix commands with `rtk`**. If RTK has a dedicated filter, it uses it. If not, it passes through unchanged. This means RTK is always safe to use.

**Important**: Even in command chains with `&&`, use `rtk`:
```bash
# ❌ Wrong
git add . && git commit -m "msg" && git push

# ✅ Correct
rtk git add . && rtk git commit -m "msg" && rtk git push
```

## RTK Commands by Workflow

### Build & Compile (80-90% savings)
```bash
rtk cargo build         # Cargo build output
rtk cargo check         # Cargo check output
rtk cargo clippy        # Clippy warnings grouped by file (80%)
rtk tsc                 # TypeScript errors grouped by file/code (83%)
rtk lint                # ESLint/Biome violations grouped (84%)
rtk prettier --check    # Files needing format only (70%)
rtk next build          # Next.js build with route metrics (87%)
```

### Test (60-99% savings)
```bash
rtk cargo test          # Cargo test failures only (90%)
rtk go test             # Go test failures only (90%)
rtk jest                # Jest failures only (99.5%)
rtk vitest              # Vitest failures only (99.5%)
rtk playwright test     # Playwright failures only (94%)
rtk pytest              # Python test failures only (90%)
rtk rake test           # Ruby test failures only (90%)
rtk rspec               # RSpec test failures only (60%)
rtk test <cmd>          # Generic test wrapper - failures only
```

### Git (59-80% savings)
```bash
rtk git status          # Compact status
rtk git log             # Compact log (works with all git flags)
rtk git diff            # Compact diff (80%)
rtk git show            # Compact show (80%)
rtk git add             # Ultra-compact confirmations (59%)
rtk git commit          # Ultra-compact confirmations (59%)
rtk git push            # Ultra-compact confirmations
rtk git pull            # Ultra-compact confirmations
rtk git branch          # Compact branch list
rtk git fetch           # Compact fetch
rtk git stash           # Compact stash
rtk git worktree        # Compact worktree
```

Note: Git passthrough works for ALL subcommands, even those not explicitly listed.

### GitHub (26-87% savings)
```bash
rtk gh pr view <num>    # Compact PR view (87%)
rtk gh pr checks        # Compact PR checks (79%)
rtk gh run list         # Compact workflow runs (82%)
rtk gh issue list       # Compact issue list (80%)
rtk gh api              # Compact API responses (26%)
```

### JavaScript/TypeScript Tooling (70-90% savings)
```bash
rtk pnpm list           # Compact dependency tree (70%)
rtk pnpm outdated       # Compact outdated packages (80%)
rtk pnpm install        # Compact install output (90%)
rtk npm run <script>    # Compact npm script output
rtk npx <cmd>           # Compact npx command output
rtk prisma              # Prisma without ASCII art (88%)
```

### Files & Search (60-75% savings)
```bash
rtk ls <path>           # Tree format, compact (65%)
rtk read <file>         # Code reading with filtering (60%)
rtk grep <pattern>      # Search grouped by file (75%). Format flags (-c, -l, -L, -o, -Z) run raw.
rtk find <pattern>      # Find grouped by directory (70%)
```

### Analysis & Debug (70-90% savings)
```bash
rtk err <cmd>           # Filter errors only from any command
rtk log <file>          # Deduplicated logs with counts
rtk json <file>         # JSON structure without values
rtk deps                # Dependency overview
rtk env                 # Environment variables compact
rtk summary <cmd>       # Smart summary of command output
rtk diff                # Ultra-compact diffs
```

### Infrastructure (85% savings)
```bash
rtk docker ps           # Compact container list
rtk docker images       # Compact image list
rtk docker logs <c>     # Deduplicated logs
rtk kubectl get         # Compact resource list
rtk kubectl logs        # Deduplicated pod logs
```

### Network (65-70% savings)
```bash
rtk curl <url>          # Compact HTTP responses (70%)
rtk wget <url>          # Compact download output (65%)
```

### Meta Commands
```bash
rtk gain                # View token savings statistics
rtk gain --history      # View command history with savings
rtk discover            # Analyze Claude Code sessions for missed RTK usage
rtk proxy <cmd>         # Run command without filtering (for debugging)
rtk init                # Add RTK instructions to CLAUDE.md
rtk init --global       # Add RTK to ~/.claude/CLAUDE.md
```

## Token Savings Overview

| Category | Commands | Typical Savings |
|----------|----------|-----------------|
| Tests | vitest, playwright, cargo test | 90-99% |
| Build | next, tsc, lint, prettier | 70-87% |
| Git | status, log, diff, add, commit | 59-80% |
| GitHub | gh pr, gh run, gh issue | 26-87% |
| Package Managers | pnpm, npm, npx | 70-90% |
| Files | ls, read, grep, find | 60-75% |
| Infrastructure | docker, kubectl | 85% |
| Network | curl, wget | 65-70% |

Overall average: **60-90% token reduction** on common development operations.
<!-- /rtk-instructions -->