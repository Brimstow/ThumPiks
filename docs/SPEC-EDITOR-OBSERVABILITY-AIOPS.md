# Spec: Deterministic Editor Observability, Crash Logs & AIOps Loop 3

**Status:** Draft — awaiting approval before implementation  
**Branch:** `feat/editor-observability-aiops` (off `staging` @ `cd92544`)  
**Related Docs:** [`docs/ARCHITECTURE-AIOPS.md`](ARCHITECTURE-AIOPS.md)

---

## 1. Goals & Non-Goals

### Goals

- Provide **fast, deterministic diagnosis** of Thumbnail Studio crashes, unhandled promise rejections, hydration anomalies, and AI tool failures (Remove BG, Enhance, Upscale, Decompose, Save/Hydrate).
- Persist redacted, fingerprinted telemetry in Postgres so Admin views and AIOps Loop 3 automation can query **24h–7d crash and tool-error trends** via SQL.
- Automate Loop 3 GitHub Issue reconciliation for recurring client crashes and tool-error spikes using the existing `scripts/lib/canary-incident.mjs` state machine (`Open → Update → Auto-Close with MTTR`).
- Fix the live staging `prisma:error 42P01: relation "analytics_events" does not exist` error emitted by `thumpiks/src/events/analytics-handlers.ts:115`.

### Non-Goals (100% Deterministic Core)

- **Zero LLM calls** anywhere in collection, redaction, fingerprinting, storage, threshold evaluation, or GitHub Issue reconciliation.
- Any AI summarization or root-cause triage is strictly optional, downstream, and human-invoked (Tier 1 only).
- No third-party crash SaaS dependency or client-side PII/image-blob capture.

---

## 2. Architecture Overview

```mermaid
flowchart LR
    subgraph Client["Browser (Thumbnail Studio)"]
        EB["ErrorBoundary (WeakSet dedupe)"] --> SDK["editorTelemetry.ts\n25-entry FIFO + Storm Breaker"]
        WIN["window error / unhandledrejection"] --> SDK
        TOOLS["AI Tool Hooks\n(Remove BG, Enhance, Upscale, Decompose)"] --> SDK
    end

    subgraph API["Backend (Express + Prisma)"]
        POST["POST /api/telemetry/client-events\n32 KiB cap + Rate Limit + Zod"] --> RED["ReDoS-Safe Redaction\n+ SHA-256 Fingerprint (16 hex)"]
        RED --> DB[("Postgres\nClientTelemetryEvent\n+ analytics_events")]
        RED --> LOG["Structured Logger\n(Railway Logs)"]
        SUM["GET /api/telemetry/summary\nX-Canary-Token (CWE-200)"] --> DB
        ADM["GET /api/admin/system/client-telemetry\n(Admin Auth)"] --> DB
    end

    subgraph AIOps["AIOps Loop 3 (Cron */6h)"]
        CHK["scripts/check-client-crashes.mjs"] --> SUM
        CHK --> INC["scripts/lib/canary-incident.mjs\nlabel: aiops-client-crash"]
        INC --> GH["GitHub Issue State Machine"]
    end

    SDK -->|"fetch keepalive: true\n(sendBeacon fallback <= 32 KiB)"| POST
```

---

## 3. Component 1 — Client Telemetry SDK & ErrorBoundary

**Files:**

- New: `thumpiks/client/src/utils/editorTelemetry.ts`
- Updated: `thumpiks/client/src/components/ErrorBoundary.tsx`
- Updated: Studio bootstrap (`main.tsx`), `ThumbnailStudio.tsx`, `AIToolsPanel.tsx`, `FloatingLayerToolbar.tsx`

### 3.1 Breadcrumb Ring Buffer

- Fixed **25-entry FIFO ring buffer** stored in memory (never written to `localStorage`/`sessionStorage`).
- Allowed event kinds: `tool_start`, `tool_success`, `tool_error`, `hydrate_doc`, `save_doc`, `layer_op`, `zoom_pan`, `route_nav`.
- Shape: `{ ts: number, kind, action, status?: number, durationMs?: number, meta?: Record<string, string | number | boolean> }`.
- Strictly **no** image data URLs, base64 payloads, layer pixel buffers, prompts, auth tokens, cookies, or emails.

### 3.2 Studio State Snapshot

Lightweight structural snapshot attached to crash/error payloads:

- `documentId` (string | null)
- `layerCount` (number)
- `layerTypes` (compact counts, e.g. `{ image: 2, text: 1 }`)
- `selectedCount` (number)
- `zoom` (number)
- `canvasWidth` / `canvasHeight` (number)
- `isModified` (boolean)
- `activeTool` (string)
- `editorMode` (`'simple' | 'pro'`)
- `viewportW` / `viewportH` (number)
- `buildSha` (string | null, when exposed at build time)

### 3.3 Capture Hooks

- **`ErrorBoundary.tsx`:**
  - Add optional `scope?: string` prop (e.g. `scope="studio"`).
  - Add module-level `WeakSet<Error>` dedupe guard in `componentDidCatch` so React 18/StrictMode double-invocation does not double-report the same error object.
  - Forward `{ kind: 'react_crash', error, componentStack, scope, snapshot, breadcrumbs }`.
- **Global listeners (installed once at app bootstrap):**
  - `window.addEventListener('error', ...)` — filter out noisy cross-origin opaque `"Script error."` (when no filename/stack) and benign `ResizeObserver loop` notifications.
  - `window.addEventListener('unhandledrejection', ...)` — normalize `Error` vs non-`Error` rejection reasons safely.
- **Explicit AI tool hooks:**
  - Record `tool_start`, `tool_success`, and `tool_error` with `action` (`remove-bg`, `enhance`, `upscale`, `decompose`, `save`, `hydrate`), `httpStatus`, `requestId` (if returned by backend), and `durationMs`.

### 3.4 Delivery & Storm Protection (bfcache-safe)

- **Flush triggers:** `visibilitychange` when `document.visibilityState === 'hidden'` and `pagehide`. **Never register `unload`** (preserves browser bfcache).
- **Transport:** Primary `fetch('/api/telemetry/client-events', { method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body })`. Fall back to `navigator.sendBeacon` only when serialized payload is `<= 32 KiB`.
- **Storm breaker:**
  - Per-fingerprint power-of-two sampling within the session: emit occurrences `1, 2, 3, 4, 8, 16...`.
  - Hard cap of **25 emitted events per session** so a React render loop or failing polling timer cannot DoS the API.

---

## 4. Component 2 — Backend Ingestion, Redaction & Fingerprinting

**Files:**

- New: `thumpiks/src/modules/telemetry/telemetry.routes.ts`
- New: `thumpiks/src/modules/telemetry/telemetry.controller.ts`
- New: `thumpiks/src/modules/telemetry/telemetry.service.ts`
- New: `thumpiks/src/modules/telemetry/telemetry.schema.ts`
- New: `thumpiks/src/modules/telemetry/telemetry-redactor.util.ts`
- Updated: `thumpiks/src/server.ts` (`app.use('/api/telemetry', telemetryRoutes)`)

### 4.1 `POST /api/telemetry/client-events`

- **Body limit:** Dedicated `express.json({ limit: '32kb' })` mounted on this route.
- **Rate limiting:** Dedicated per-IP + per-user limiter (`30 req / min`).
- **Validation (strict Zod allowlist):**
  - `events`: array, `1..10` items per batch.
  - `kind`: `'react_crash' | 'window_error' | 'unhandled_rejection' | 'tool_error' | 'hydration_anomaly'`.
  - `severity`: `'error' | 'warn' | 'info'`.
  - `action`: optional bounded string (`<= 64` chars, `[a-zA-Z0-9._:-]`).
  - `httpStatus`: optional int `100..599`.
  - `message`: bounded string (`<= 2000` chars).
  - `stack`: optional bounded string (`<= 8000` chars).
  - `breadcrumbs`: optional array `<= 25` entries with strict scalar `meta`.
  - `stateSnapshot`: optional strict allowlisted scalar object.
  - `sessionId`: bounded opaque ID (`<= 64` chars).
  - `documentId` / `route` / `buildSha`: bounded strings.
- **Auth binding:** Optionally attach authenticated `userId` from verified session cookie; allow pre-auth crashes with `userId: null`. **Never trust a client-supplied `userId`.**
- **ReDoS-safe redaction:**
  - Truncate raw strings (`message <= 2000`, `stack <= 8000`, breadcrumb strings `<= 240`) **before** running regex scrubbing.
  - Strip Bearer tokens, JWTs, `Authorization`/`Cookie`/`Set-Cookie`/secret headers, URL userinfo, API key prefixes (`sk_live_`, `sk-`, `ghp_`, `re_`, `AKIA*`, `fal_sk_`), emails, generic `token=`/`secret=`/`password=`/`api_key=` params, and inline `data:image/...;base64,...` URIs.
  - Reuse shared redaction rules compatible with `scripts/lib/canary-incident.mjs`.
- **Deterministic SHA-256 fingerprinting (16-char hex):**
  - **With stack trace:** Filter frames to app code (strip `node_modules`, browser extensions, Vite chunk hashes like `main-CioJFSTC.js` → `main.js`, and `:line:col` suffixes), hash `kind + topFrames(5)`.
  - **Fallback / tool errors:** Hash `kind + (action ?? 'none') + canonicalMessage`, where canonicalization replaces UUIDs, long hex IDs, and `\b\d{4,}\b` while **preserving 3-digit HTTP status codes** (`401`, `403`, `429`, `500`, `502`, `504`).
- **Side effects:** Persist batch to `ClientTelemetryEvent` and emit one concise redacted structured `logger.warn`/`logger.error` line (immediately searchable in Railway logs). Respond `202 Accepted` (`{ accepted: count }`).

### 4.2 `GET /api/telemetry/summary` (Canary / AIOps Probe)

- **Auth:** Fail-closed `401` unless `X-Canary-Token` matches `CANARY_PROBE_TOKEN` via `verifyCanaryProbeToken()` (`thumpiks/src/utils/canary-token.util.ts`) — zero DB credentials needed in GitHub Actions.
- **Query params:** `windowHours` (int `1..168`, default `24`), `limit` (int `1..50`, default `20`).
- **Response (strictly allowlisted, redacted):**
  - `windowHours`, `generatedAt`
  - `totals`: `{ reactCrashes, windowErrors, unhandledRejections, toolErrors, hydrationAnomalies, distinctSessions, distinctUsers }`
  - `topFingerprints[]`: `{ fingerprint, kind, action, sampleMessage, count, affectedSessions, affectedUsers, firstSeenAt, lastSeenAt, latestBuildSha }`
  - `toolErrorRates[]`: `{ action, errorCount, distinctSessions, sampleHttpStatuses }`

### 4.3 `GET /api/admin/system/client-telemetry` (Admin Read API)

- Protected by existing admin authentication middleware (`systemMonitoringRoutes`).
- Returns the same summary plus paginated, redacted recent events filtered by optional `fingerprint`, `kind`, `action`, `windowHours`.

---

## 5. Component 3 — Postgres Schema & Additive Railway-Safe Migration

**Files:**

- Updated: `thumpiks/prisma/schema.prisma`
- New: `thumpiks/prisma/migrations/20261227_editor_observability_and_analytics_events/migration.sql`
- Updated: `thumpiks/src/events/analytics-handlers.ts`

Follows the repo's additive migration pattern (`thumpiks/prisma/migrations/20261227_track_d2_cli_device_auth/migration.sql`): `SET LOCAL lock_timeout = '5s';`, `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, safe for both Railway `npx prisma migrate deploy` and local `npx prisma db push`.

### 5.1 `ClientTelemetryEvent` Table

- Columns:
  - `id` `TEXT PRIMARY KEY` (UUID/CUID)
  - `fingerprint` `TEXT NOT NULL` (`CHECK (char_length("fingerprint") = 16)`)
  - `kind` `TEXT NOT NULL`
  - `severity` `TEXT NOT NULL`
  - `action` `TEXT`
  - `httpStatus` `INTEGER`
  - `message` `TEXT NOT NULL`
  - `stackSummary` `TEXT`
  - `breadcrumbs` `JSONB`
  - `stateSnapshot` `JSONB`
  - `userId` `TEXT`
  - `sessionId` `TEXT`
  - `documentId` `TEXT`
  - `route` `TEXT`
  - `buildSha` `TEXT`
  - `userAgent` `TEXT`
  - `createdAt` `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`
- Indexes:
  - `("createdAt" DESC)` — window scans & retention pruning
  - `("fingerprint", "createdAt" DESC)` — grouped top-crash queries
  - `("kind", "action", "createdAt" DESC)` — per-tool error trends

### 5.2 `analytics_events` Table (`model AnalyticsEvent { @@map("analytics_events") }`)

Fixes live staging `prisma:error 42P01: relation "analytics_events" does not exist` from `thumpiks/src/events/analytics-handlers.ts:115`:

- Columns matching the existing insert contract:
  - `id` `BIGSERIAL PRIMARY KEY`
  - `user_id` `TEXT NOT NULL`
  - `action` `TEXT NOT NULL`
  - `resource` `TEXT NOT NULL`
  - `resource_id` `TEXT NOT NULL`
  - `timestamp` `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`
  - `metadata` `JSONB NOT NULL DEFAULT '{}'::jsonb`
- Indexes:
  - `("timestamp" DESC)`
  - `("user_id", "timestamp" DESC)`
- Update `analytics-handlers.ts` to write via typed Prisma `prisma.analyticsEvent.create(...)` (removing raw SQL string mismatch and ensuring future schema drift is caught by `tsc`).

### 5.3 Retention Policy

- Deterministic **30-day TTL** pruning job executed daily (or bounded batch `DELETE` in existing scheduler): deletes rows older than `30 days` in batches of `1000` so Postgres table size remains bounded without long locks.

---

## 6. Component 4 — AIOps Loop 3 Integration

**Files:**

- New: `scripts/check-client-crashes.mjs` (zero-dep Node 22 ESM)
- Updated: `.github/workflows/staging-smoke-canary.yml`
- Updated: `docs/ARCHITECTURE-AIOPS.md`

### 6.1 Threshold Evaluation (`scripts/check-client-crashes.mjs`)

Fetches `GET ${CANARY_API_URL}/api/telemetry/summary?windowHours=24` with `X-Canary-Token` and `redirect: 'manual'`.

Default deterministic alert thresholds (configurable via CLI flags / env):

- **Crash alert (`react_crash`):** any fingerprint with `count >= 3` across `affectedSessions >= 2` in 24h, **OR** `count >= 5` total in 24h.
- **Tool error alert (`tool_error`):** any `action` with `errorCount >= 10` in 24h (and optional `errorRate >= 0.20` once baseline success/error tracking is wired in a follow-up).

### 6.2 Incident Reconciliation

- Emits a structured JSON report compatible with `reconcileCanaryIncident()` in `scripts/lib/canary-incident.mjs`.
- Uses dedicated label `aiops-client-crash` (isolated from `aiops-canary` API outages and `aiops-test` drills).
- Deduplicates repeat alerts via SHA-256 `failureSignature`, sanitizes all text through `redactTelemetryText()` / `sanitizeMarkdownCell()`, and auto-closes with MTTR once the 24h window drops below threshold.
- Runs inside `.github/workflows/staging-smoke-canary.yml` on the existing `17 */6 * * *` cron and `workflow_dispatch` under `environment: staging-canary` — **reuses `CANARY_PROBE_TOKEN`, zero new secrets required**.

---

## 7. Testing & Verification Plan

### Backend (Jest)

- Zod schema allowlist rejects oversized batches, unknown fields, invalid enums, and strips client-supplied `userId`.
- `POST /api/telemetry/client-events` enforces `32 KiB` body limit and rate limiting.
- Redactor strips tokens, JWTs, cookies, API keys (incl. `fal_sk_`), emails, URL userinfo, and `data:image/...;base64,...` URIs without ReDoS on adversarial input.
- Fingerprinting produces identical 16-char hashes across changing Vite chunk hashes, `:line:col`, UUIDs, and `>=4`-digit IDs while producing distinct hashes for `429` vs `500`.
- `GET /api/telemetry/summary` returns `401` when `X-Canary-Token` is missing/invalid/duplicate and returns aggregate JSON when valid.
- `analytics-handlers.ts` persists via `prisma.analyticsEvent.create` cleanly with zero `42P01` errors.

### Client (Jest)

- 25-entry FIFO ring buffer drops oldest entries accurately and rejects data URIs / non-scalar metadata.
- Storm breaker emits `1, 2, 3, 4, 8, 16` per fingerprint and stops at `25` events/session.
- `ErrorBoundary` `WeakSet` prevents double-reporting the same error instance in StrictMode.
- `visibilitychange` (`hidden`) and `pagehide` flush with `keepalive: true` (no `unload` listener registered).

### AIOps (`node:test`)

- `scripts/check-client-crashes.mjs` threshold boundary tests (`2/1` pass vs `3/2` alert vs `5/1` alert; tool error `9` pass vs `10` alert).
- `reconcileCanaryIncident` open/update/auto-close lifecycle under `aiops-client-crash` label.

### Live Staging Verification (Post-Merge)

- Confirm Railway `prisma migrate deploy` applies cleanly.
- Confirm `prisma:error 42P01` (`analytics_events`) disappears from Railway staging logs after triggering an AI tool action.
- Confirm anonymous `GET /api/telemetry/summary` returns `401`.
- Confirm a synthetic test event round-trips to `GET /api/telemetry/summary` with valid `X-Canary-Token` and never leaks raw tokens/data URIs.

---

## 8. Open Decisions for Sign-Off

1. **Alert thresholds:** Approve defaults (`react_crash`: `>= 3` across `>= 2` sessions OR `>= 5` total in 24h; `tool_error`: `>= 10` errors in 24h) or prefer tighter/looser staging thresholds?
2. **Retention window:** Approve `30 days` TTL pruning for `ClientTelemetryEvent`?
3. **Migration scope:** Confirm bundling the `analytics_events` (`42P01`) fix + typed `prisma.analyticsEvent.create` in this same PR B (recommended).
4. **Canary failure mode:** Should a client-crash alert fail the `staging-smoke-canary.yml` workflow red, or only open/update the `aiops-client-crash` GitHub Issue while keeping the API canary job green (`continue-on-error` for the crash-check step)? _(Recommended: isolate issue reconciliation without marking API infra canary red unless desired.)_
