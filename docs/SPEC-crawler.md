# SPEC-crawler.md — v0.2.0 Ownership Notice

Generic crawl/browser/anti-crawl/extraction capability is owned by **CrawlKit**.

The normative xcrossify consumer requirements are in:

`docs/v0.2.0/EXTERNAL_SYSTEM_REQUIREMENTS.md` → `EXT-CRAWLKIT`.

xcrossify may keep source/evidence policies that are specific to foreign-user tasks, but must not implement a second crawler runtime.

## Frozen consumer subset (P2-03)

The xcrossify side of the contract is frozen in `packages/crawler-client/src/`:

```text
contract.ts   EXT-CRAWLKIT subset (CK-01..CK-06) + P2-05 normalized failures
wire.ts       runtime response validation (response shape is the consumer's expectation)
policy.ts     xcrossify domain policy only: source tier / evidence strength
client.ts     correlation id, bounded retry, version/capability check, failure limiter
```

Consumer expectations that CrawlKit must satisfy (recorded as EXT-CRAWLKIT gaps in the
P2-03 task report, not implemented here):

```text
POST /v1/crawl/submissions         submit; idempotent by clientRef
GET  /v1/crawl/submissions/{jobId} result; 202 or status QUEUED/RUNNING = not ready yet
GET  /v1/crawl/sources/health      technical source health
GET  /v1/capabilities              contract version + acquisition modes + status
x-correlation-id                   echoed/used for cross-side correlation
x-crawlkit-contract-version        response header, checked per call when present
```

Not owned by xcrossify: crawl execution/scheduling, anti-crawl, encoding normalization,
generic extraction, raw evidence capture, content hash computation, technical source health.
