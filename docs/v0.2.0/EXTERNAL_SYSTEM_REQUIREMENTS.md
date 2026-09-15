# xcrossify v0.2.0 — External System Capability Requirements

This document contains **provider requirements only**.

These capabilities must be implemented/owned in their respective projects.
xcrossify implements only consumer adapters, mocks/fakes, validation, and business use.

Normative words:

```text
MUST     required for dependent v0.2 feature
SHOULD   strongly recommended
MAY      optional
```

---

# 1. Shared Contract Requirements

All required external systems MUST provide:

```text
contract version
request/correlation id
structured error code
health/capability discovery
deterministic machine-readable response
timeout-safe HTTP/API behavior
```

Providers SHOULD support backward-compatible contract evolution within a declared major version.

xcrossify MUST NOT depend on undocumented provider fields.

Recommended generic error envelope:

```ts
interface ProviderError {
  code: string;
  message: string;
  retryable: boolean;
  requestId?: string;
  details?: Record<string, unknown>;
}
```

---

# 2. City Location Platform — EXT-CLP

## 2.1 Ownership

City Location Platform owns:

```text
canonical place/POI identity
address
geometry
administrative hierarchy
location aliases
multilingual place names
search/resolve
location provenance
location freshness
```

xcrossify MUST NOT recreate these.

---

## 2.2 Required Capability CLP-01 — Resolve/Search Location

**MUST**

Input requirement:

```ts
interface ResolveLocationRequest {
  query: string;
  locale: 'zh-CN' | 'en' | 'my';
  near?: {
    locationId?: string;
    lat?: number;
    lng?: number;
  };
  adminHint?: string;
  limit?: number;
}
```

Minimum response:

```ts
interface LocationCandidate {
  locationId: string;
  kind: string;

  displayName: string;
  localName?: string;

  adminPath?: Array<{
    locationId: string;
    displayName: string;
  }>;

  coordinates?: {
    lat: number;
    lng: number;
  };

  confidence?: number;
  provenance: LocationProvenance[];
  freshness?: LocationFreshness;
}
```

Required semantics:

- zero match MUST be explicit;
- multiple plausible matches MUST be explicit;
- provider MUST NOT force a single match when ambiguity is material;
- stable `locationId` is required.

---

## 2.3 CLP-02 — Location Detail

**MUST**

Given `locationId`, return:

```text
canonical identity
localized display names
local-script name if available
address/admin hierarchy
coordinates if available
type/category
provenance
freshness
```

xcrossify may snapshot display text but uses `locationId` as the durable reference.

---

## 2.4 CLP-03 — Nearby/Search by Category

**MUST for Money / Local Service features**

Request:

```ts
interface NearbyRequest {
  center: {
    locationId?: string;
    lat?: number;
    lng?: number;
  };
  categories: string[];
  radiusMeters?: number;
  locale: 'zh-CN' | 'en' | 'my';
  limit?: number;
}
```

Response MUST provide stable `locationId` for each result.

The category vocabulary MUST be documented/versioned.

---

## 2.5 CLP-04 — Multilingual Presentation

**MUST**

For v0.2 dependent tasks:

```text
zh-CN
en
my when available/appropriate
```

The service MUST distinguish:
- canonical/local name;
- translated/display name;
- alias/transliteration if exposed.

No generated translated name should be presented as an authoritative local name without provenance.

---

## 2.6 CLP-05 — Provenance / Freshness

**MUST**

Every material place fact used as current SHOULD expose:

```ts
interface LocationProvenance {
  sourceId: string;
  sourceType?: string;
  observedAt?: string;
  fetchedAt?: string;
}

interface LocationFreshness {
  status: 'CURRENT' | 'AGING' | 'STALE' | 'UNKNOWN';
  evaluatedAt: string;
}
```

If CLP uses a richer internal model, the public contract may map to this minimum.

---

## 2.7 CLP-06 — Contract / Health

**MUST**

Capabilities endpoint or equivalent must expose:
- contract version;
- supported locales;
- supported operations;
- status.

---

## 2.8 CLP-07 — Required Error Semantics

**MUST**

At minimum:

```text
NO_MATCH
AMBIGUOUS
INVALID_REQUEST
UNAVAILABLE
RATE_LIMITED
CONTRACT_VERSION_UNSUPPORTED
```

---

## 2.9 City Location Must NOT implement for xcrossify

```text
foreign-user workflow
foreign-user actionability
TaskPack
translation workflow
news impact
human-help routing
```

---

# 3. YISHU — EXT-YISHU

## 3.1 Ownership

YISHU owns:

```text
translation execution
translation provider/model selection
language processing
translation-specific terminology/pattern machinery
translation quality machinery
```

xcrossify owns task scenario and task-specific deliverability decisions.

---

## 3.2 YS-01 — Language Pairs

**MUST**

Support the v0.2 task pairs needed among:

```text
zh-CN
en
my
```

At minimum, the provider capability endpoint MUST state exactly which directions are supported.

Unsupported pair MUST return a machine-readable error, not silent fallback.

---

## 3.3 YS-02 — Contextual Translation Request

**MUST**

Minimum request semantics:

```ts
interface YishuTranslateRequest {
  text: string;
  sourceLang: 'zh-CN' | 'en' | 'my';
  targetLang: 'zh-CN' | 'en' | 'my';

  sceneId?: string;
  tone?: 'DIRECT' | 'FORMAL' | 'POLITE';

  context?: {
    domain?: string;
    taskType?: string;
    audience?: string;
  };

  protectedValues?: Array<{
    id: string;
    value: string;
    type:
      | 'NUMBER'
      | 'UNIT'
      | 'CURRENCY'
      | 'DATE'
      | 'PERCENTAGE'
      | 'STANDARD_CODE'
      | 'PROPER_NOUN'
      | 'CONTACT'
      | 'ADDRESS';
  }>;

  clientRef: string;
}
```

Provider may use an equivalent placeholder protocol.

---

## 3.4 YS-03 — Translation Response / Integrity Metadata

**MUST**

Minimum response:

```ts
interface YishuTranslateResponse {
  requestId: string;
  clientRef: string;

  text?: string;
  segments?: Array<{
    source: string;
    target: string;
    origin?: string;
  }>;

  validation: {
    protectedValuesIntact: boolean;
    numbersIntact: boolean;
  };

  reviewRequired: boolean;
  reviewReason?: string;

  providerVersion?: string;
}
```

xcrossify will independently revalidate critical invariants and MUST NOT trust provider
self-report alone.

---

## 3.5 YS-04 — Scene/Capability Discovery

**SHOULD**

Provide a way to discover:
- active scene IDs;
- supported language pairs;
- tone capabilities;
- contract version.

If scene master remains inside YISHU, scene IDs MUST be stable/versioned.

---

## 3.6 YS-05 — Review / Quality Signal

**MUST**

Provider must be able to indicate:
- unsupported;
- low confidence/coverage where applicable;
- review required;
- integrity failure.

xcrossify decides whether the task can deliver the translation.

---

## 3.7 YS-06 — Errors

**MUST**

At minimum:

```text
UNSUPPORTED_LANGUAGE_PAIR
UNKNOWN_SCENE
INVALID_REQUEST
INTEGRITY_FAILURE
REVIEW_REQUIRED
RATE_LIMITED
UNAVAILABLE
CONTRACT_VERSION_UNSUPPORTED
```

---

## 3.8 YISHU Must NOT implement for xcrossify

```text
TaskPack
foreign-user task decision
task progress
money guidance
location resolution
local-service recommendation
news impact/actionability
```

---

# 4. CrawlKit — EXT-CRAWLKIT

## 4.1 Ownership

CrawlKit owns:

```text
web acquisition
browser/HTTP acquisition
anti-crawl
encoding normalization
generic extraction
raw evidence capture
content hash/dedup primitives
source technical health
```

xcrossify owns foreign-user relevance and actionability.

---

## 4.2 CK-01 — Submit Acquisition

**MUST**

CrawlKit must support acquisition by known source/URL.

Minimum semantics:

```ts
interface CrawlSubmitRequest {
  sourceId?: string;
  url: string;
  clientRef: string;

  options?: {
    detailFollow?: boolean;
    maxItems?: number;
  };
}
```

Response:

```ts
interface CrawlSubmitResponse {
  jobId: string;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED';
}
```

Synchronous equivalent is acceptable if contract semantics remain deterministic.

---

## 4.3 CK-02 — Result

**MUST**

Minimum result:

```ts
interface CrawlResult {
  jobId: string;
  clientRef?: string;

  sourceId?: string;
  url: string;

  status: 'SUCCESS' | 'FAILED' | 'UNCHANGED';

  fetchedAt: string;
  contentType: string;

  rawRef?: string;
  rawHash: string;

  encoding?: {
    detected: 'unicode' | 'zawgyi' | 'mixed' | 'unknown';
    confidence?: number;
  };

  document?: {
    title?: string;
    text?: string;
    publishedAt: string | null;
    canonicalUrl?: string;
  };

  items?: Array<{
    title: string;
    url: string;
    publishedAt: string | null;
    excerpt?: string | null;
  }>;
}
```

Critical semantics:

- unknown publication date MUST remain `null`;
- CrawlKit MUST NOT infer foreign-user impact;
- raw evidence must be addressable by stable `rawRef` or equivalent.

---

## 4.4 CK-03 — Content Identity / Unchanged

**MUST**

CrawlKit must expose stable content hash or equivalent generic dedup primitive.

It SHOULD distinguish:
- same content;
- new capture/observation.

xcrossify's own archive may persist task-relevant capture references, but generic acquisition
identity belongs in CrawlKit.

---

## 4.5 CK-04 — Source Health

**MUST**

Expose:
- last success;
- consecutive failure;
- success rate or equivalent;
- current status.

This is technical source health, not editorial trustworthiness.

---

## 4.6 CK-05 — Contract / Health

**MUST**

Expose:
- contract version;
- supported acquisition modes;
- status.

---

## 4.7 CK-06 — Errors

**MUST**

At minimum:

```text
INVALID_REQUEST
ROBOTS_OR_POLICY_BLOCKED
AUTH_REQUIRED
CAPTCHA_OR_HUMAN_REQUIRED
EXTRACTION_FAILED
TIMEOUT
RATE_LIMITED
UNAVAILABLE
CONTRACT_VERSION_UNSUPPORTED
```

Do not hide CAPTCHA/login requirements behind generic `FAILED`.

---

## 4.8 CrawlKit Must NOT implement for xcrossify

```text
foreign-user impact
task warning severity
actionability
TaskPack
publication decision
xcrossify-specific recommendation
```

---

# 5. AI Runtime — EXT-AIRUNTIME

## 5.1 Requirement Status

```text
CONDITIONAL
```

Required only if v0.2 enables LLM-backed:
- natural-language task intent proposal;
- structured input extraction;
- generated task explanation/summarization.

If those features are deterministic/manual in v0.2, this dependency may be deferred.

---

## 5.2 Ownership

AI Runtime owns:

```text
model/provider access
model routing
weak/strong model strategy
fallback
multi-model critic/judge/consensus when configured
operation execution telemetry
```

xcrossify MUST NOT implement these again.

---

## 5.3 AIR-01 — Structured Generation

**MUST if enabled**

xcrossify needs an operation that accepts:
- instruction/context;
- output JSON schema or equivalent typed contract;
- correlation/client reference;
- policy/profile reference if AI Runtime supports it.

It returns:
- structured candidate output;
- operation id;
- execution status;
- error/quality metadata.

The exact transport must follow the authoritative AI Runtime external integration specification.

---

## 5.4 AIR-02 — No Domain Authority

AI Runtime output is always:

```text
PROPOSAL
```

xcrossify deterministically validates:
- task type;
- required fields;
- allowed actions;
- evidence requirements;
- safety constraints.

AI Runtime MUST NOT become the source of truth for Myanmar task rules.

---

## 5.5 AIR-03 — Errors

Required semantic classes:

```text
INVALID_REQUEST
SCHEMA_GENERATION_FAILED
MODEL_UNAVAILABLE
POLICY_REJECTED
TIMEOUT
RATE_LIMITED
UNAVAILABLE
```

---

# 6. city-atlas

## v0.2 Dependency

```text
NO HARD DEPENDENCY
```

xcrossify and city-atlas may consume shared public services, but v0.2.0 tasks must not block
on a new city-atlas capability.

If future workflows need city-level analytical context, define that later as a separate
consumer contract instead of reading city-atlas internals.

---

# 7. Provider Readiness Gates

## EXT-GATE-1 City Location

Ready when:
- CLP-01/02/04/05/06/07 pass consumer contract tests;
- CLP-03 required before nearby money/local-service features are declared complete.

## EXT-GATE-2 YISHU

Ready when:
- YS-01/02/03/05/06 pass consumer contract tests.

## EXT-GATE-3 CrawlKit

Ready when:
- CK-01/02/03/04/05/06 pass consumer contract tests.

## EXT-GATE-4 AI Runtime

Ready only if LLM task-input features are enabled:
- structured-generation contract passes;
- no direct model SDK remains in xcrossify.

---

# 8. Integration Rule

If a required provider capability is absent:

```text
DO NOT implement it inside xcrossify.
```

Instead:

1. mark the dependent xcrossify task `BLOCKED_EXTERNAL`;
2. reference the exact `EXT-*` requirement;
3. implement/upgrade the capability in the owning system;
4. verify provider contract;
5. rerun xcrossify consumer contract tests;
6. unblock the dependent task.

This rule is mandatory for Codex execution.
