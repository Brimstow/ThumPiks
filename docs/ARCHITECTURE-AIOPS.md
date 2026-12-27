# ThumPiks AIOps & DevSecOps Architecture

## 1. Control-Loop Overview

ThumPiks operates a three-loop closed-loop control system spanning pre-PR shift-left verification, post-deploy verification, and scheduled runtime drift detection:

```mermaid
flowchart LR
    subgraph L1["Loop 1: Shift-Left Pre-PR Gate"]
        DEV["Feature Branch"] --> GATE["scripts/aiops-pre-pr-gate.mjs"]
        GATE --> CI[".github/workflows/ci.yml"]
    end

    subgraph L2["Loop 2: Post-Deploy Verification"]
        CI --> MERGE["Push to staging"]
        MERGE --> CANARY["scripts/staging-smoke-canary.mjs"]
        CANARY --> SHA["Header-Gated /health buildSha (CWE-200)"]
    end

    subgraph L3["Loop 3: Continuous Drift & Incident Reconciliation"]
        CRON["Cron */6h (17 */6 * * *)"] --> CANARY
        CANARY --> DIAG["Redacted Structured Report (LLM02:2026)"]
        DIAG --> INC["scripts/lib/canary-incident.mjs"]
        INC -->|"Open / Update / Resolve"| ISSUE["GitHub Issue State Machine"]
        ISSUE --> TRIAGE["Human / Agent Triage"]
        TRIAGE -->|"Fix PR"| DEV
    end
```

Every loop enforces **Detect → Diagnose → Gate → Remediate → Verify** with deterministic exit codes and strictly bounded side effects.

---

## 2. Four-Tier Autonomy Matrix

| Tier       | Mode                | Scope                                                                | Examples                                                                                               |
| ---------- | ------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Tier 0** | `auto_execute`      | Read-only probes, deterministic CI gates, idempotent alert lifecycle | Staging smoke canary, secretlint, `tsc`/`eslint`/`jest`, GitHub Issue open/update/auto-close with MTTR |
| **Tier 1** | `suggest`           | Non-blocking advisories & PR review feedback                         | `npm audit --omit=dev` warnings, Qodo review findings, Dependabot PRs (7-day cooldown)                 |
| **Tier 2** | `approval_required` | Mutating infra/config changes & production promotions                | Railway config `apply` (merge-gated), production deploys, secret rotation, schema changes              |
| **Tier 3** | `manual`            | Irreversible or high-blast-radius operations                         | Database restores, billing adjustments/refunds, emergency DNS/WAF cutovers, privilege escalation       |

---

## 3. Security Threat Model

### OWASP LLM 2026 ("Lethal Trifecta")

| Risk                                  | Threat                                                                                             | Concrete Repo Control                                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **LLM01 — Prompt Injection**          | Malicious upstream HTTP response body or error text injected into triage issues/LLM review context | `scripts/lib/canary-incident.mjs` never writes raw HTTP bodies, headers, cookies, or stack traces into GitHub Issues; `scripts/aiops-pre-pr-gate.mjs` strictly validates `--target` git refs via `validateGitRef()` and uses `shell: false`.                                                                           |
| **LLM02 — Sensitive Info Disclosure** | Tokens, JWTs, cookies, API keys, URL credentials, or emails leaking into workflow logs or Issues   | `redactTelemetryText()` strips Bearer tokens, JWTs, `Authorization`/`Cookie`/`Set-Cookie` values, URL userinfo, known API key prefixes (`sk_live_`, `sk-`, `ghp_`, `re_`, `AKIA*`), emails, and truncates strings. `thumpiks/src/utils/canary-token.util.ts` gates `buildSha` behind `CANARY_PROBE_TOKEN` (`CWE-200`). |
| **LLM03 — Excessive Agency**          | Unbounded automated mutations, arbitrary shell execution, or PR/issue spam                         | `reconcileCanaryIncident()` deduplicates via deterministic SHA-256 `failureSignature` (updates in place, 0 comments on repeats), supports `dryRun`, isolates `--force-failure` under `aiops-test`, and runs inside `issues: write` only (no `contents: write`).                                                        |

### OWASP CI/CD Top 10 & Supply-Chain Controls

| Control                                     | Implementation                                                                                                                                                             |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Least-privilege tokens (`CICD-SEC-2`)**   | Top-level `permissions: {}` on `ci.yml`, `railway-config.yml`, and `staging-smoke-canary.yml`; explicit per-job minimum scopes.                                            |
| **Immutable Action pinning (`CICD-SEC-8`)** | All external Actions (`checkout`, `setup-node`, `github-script`, `railwayapp/config`) pinned to full 40-char commit SHAs.                                                  |
| **No script injection (`CICD-SEC-4`)**      | Zero `${{ ... }}` interpolation inside `run:` or `script:` blocks; dynamic inputs passed solely via step `env:`.                                                           |
| **Credential hygiene (`CICD-SEC-6`)**       | `persist-credentials: false` on every `actions/checkout` step.                                                                                                             |
| **Dependency cooldown (`CICD-SEC-3`)**      | `.github/dependabot.yml` enforces weekly cadence with `cooldown: { default-days: 7 }` across `github-actions` and `npm` ecosystems (`/`, `/thumpiks`, `/thumpiks/client`). |
| **Windows command-injection safety**        | `scripts/aiops-pre-pr-gate.mjs` spawns with `shell: false`, `windowsHide: true`, and direct `npm-cli.js` invocation (`CVE-2024-27980` / `DEP0190`).                        |

---

## 4. Live Functional & Security Canary Contract

### Header-Gated `buildSha` (`CWE-200`)

Anonymous `GET /health` responses are unchanged — attackers cannot fingerprint the exact deployed commit SHA. When a caller sends `X-Canary-Token`, `thumpiks/src/utils/canary-token.util.ts` hashes both values with SHA-256 and verifies equality using `crypto.timingSafeEqual()`, failing closed whenever `CANARY_PROBE_TOKEN` is unset/blank or duplicate headers are sent. Only on match does `/health` include the 12-char `buildSha` prefix of `RAILWAY_GIT_COMMIT_SHA`.

### Probe Surface (`scripts/staging-smoke-canary.mjs`)

- **Trigger & Deploy Identity (Deadlock-Free):** `.github/workflows/staging-smoke-canary.yml` triggers on `deployment_status` (filtering `state == 'success'`, `environment == 'divine-wonder / staging'`, `creator.login == 'railway-app[bot]'`) rather than `push`. This breaks the circular deadlock with Railway `checkSuites: true`, works on `staging` before merging to `main`, and reads the exact deployed `deployment.sha` (immune to `--no-ff` merges or trailing client/docs commits). Scheduled/manual runs resolve the latest successful Railway staging SHA via GitHub's Deployments API (`deployments: read`). The job binds `environment: { name: staging-canary, deployment: false }` so `CANARY_PROBE_TOKEN` and `CANARY_SHA_ENFORCED` stay isolated in a dedicated environment **without** creating duplicate GitHub Deployments or triggering recursive `deployment_status` events.
- **API Liveness & Deploy Settlement:** `GET /health` requires `status` (`OK`/`healthy`), `services.database === 'healthy'`, explicit boolean `cache.enabled`, and `cache.redisStatus === 'ready'` when cache is enabled. All requests enforce `redirect: 'manual'` so `X-Canary-Token` can never leak cross-origin. `--expected-sha` is an explicit CLI flag only (no ambient `process.env.EXPECTED_SHA` override in `parseArgs()`, and the workflow passes `RESOLVED_SHA` in step `env:`). Untrusted `/health` fields are allowlisted (`invalid_value` / `invalid_sha`) and Markdown output escapes links, images, HTML comments/tags, and `@mentions` (including entity forms). Once `CANARY_SHA_ENFORCED=true` is enabled alongside `CANARY_PROBE_TOKEN`, missing tokens **fail closed** (`shaVerification: 'missing_token'`).
- **3-Tier Nested Timeouts & Crash Fallback:** Internal wall-clock budget (`--max-duration-ms 240000`) < probe step `timeout-minutes: 5` < job `timeout-minutes: 8`; the reconcile step runs under `if: ${{ !cancelled() }}` and synthesizes a `canary_runner_crash` incident if `canary-report.json` is missing or corrupt.
- **API Security Headers:** HSTS `max-age >= 31536000`, `x-content-type-options: nosniff`, `x-frame-options: SAMEORIGIN/DENY`, CSP `frame-ancestors 'none'`, `referrer-policy` present, `x-powered-by` absent.
- **Public API & CORS Hardening:** `GET /api/templates` with `Origin: https://evil.example` must return `200` without wildcard `*` or origin reflection; `POST /api/auth/logout` returns `200`; `/api/thumbnails/share/nonexistent-canary-probe` and `/image` return `404`.
- **Fail-Closed Auth Gates:** Anonymous `GET /api/thumbnails`, `GET /api/admin/reviews`, `GET /api/performance/metrics`, `GET /api/video/info?url=...`, and `POST /api/subscription/demo-complete` must return `401` on staging (`--expect-demo-unmounted` allows `404` when explicitly probing strict production).
- **Idempotent Recovery & Drills:** On recovery, incidents are closed **first** (`issues.update({ state: 'closed' })`), followed by a best-effort recovery comment (skipping locked issues) so partial failures never spam duplicate comments. `--force-failure` appends a synthetic `force_failure_probe` isolated under `aiops-test`; the workflow **always** reconciles real probe failures against `aiops-canary` in parallel so drills never mask real outages. Dispatching `resolve_test_incident: true` closes open `aiops-test` incidents with MTTR once real probes pass.
- **Concurrency Safety:** `.github/workflows/railway-config.yml` isolates `plan` (`railway-plan-<pr>`) and `apply` (`railway-apply-<base>`) concurrency groups at job level so a PR plan can never cancel a queued merge apply.
- **Deterministic Client Crash & Tool Telemetry (Loop 3):** `POST /api/telemetry/client-events` (32 KiB cap, 30 req/min, strict Zod allowlist, ReDoS-safe redaction, SHA-256 16-char fingerprinting) persists browser crashes and AI tool errors into `ClientTelemetryEvent` (30-day TTL pruning). Scheduled/manual runs of `staging-smoke-canary.yml` execute `scripts/check-client-crashes.mjs` against header-gated `GET /api/telemetry/summary?windowHours=24` (`X-Canary-Token`, `redirect: 'manual'`), reconciling threshold breaches (`react_crash`: `>= 3` across `>= 2` sessions or `>= 5` total; `tool_error`: `>= 10` errors) under the isolated `aiops-client-crash` label without marking API infrastructure canaries red.
- **Verified Live Baseline (`716195a`):** `CANARY_PROBE_TOKEN` and `CANARY_SHA_ENFORCED=true` are active on `staging-canary` (`deployment: false`), `Staging Smoke Canary` run `52002578553` passed **27/27 checks in 17s** with `SHA Verification: matched`, Issue #30 auto-closed cleanly with MTTR recorded, zero duplicate GitHub Deployments were created, and anonymous/wrong-token `/health` omits `buildSha` (`CWE-200`).

---

## 5. Honest MTTD / MTTR Math & Billing Budget

| Metric                         | Value                       | Notes                                                      |
| ------------------------------ | --------------------------- | ---------------------------------------------------------- |
| **Post-deploy MTTD**           | `~1 min`                    | `deployment_status`-triggered canary after Railway cutover |
| **Drift MTTD (avg / worst)**   | `3h / 6h`                   | Scheduled every 6 hours (`17 */6 * * *`)                   |
| **Scheduled runs / month**     | `120`                       | `4 runs/day × 30 days`                                     |
| **Deploy runs / month (est.)** | `~20`                       | Typical active staging deploy cadence                      |
| **Avg job runtime**            | `~0.8 min` (billed `1 min`) | Zero `npm ci`; native Node 22 `fetch` + `node:test`        |
| **Monthly Actions budget**     | `~120–140 min / mo`         | ~6–7% of GitHub Free tier (2,000 min/mo)                   |

---

## 6. Deterministic Invariants Enforced Across ThumPiks

1. **Global Prisma field omission & DTO allowlists** — sensitive credentials and clean originals never serialize inadvertently.
2. **Shift-left review pipeline** — `scripts/aiops-pre-pr-gate.mjs` + Qodo review + automated TDD red/green suites before merge.
3. **Atomic dual-pool credit locking** — subscription and purchased credits mutate inside transactional guards with idempotency keys.
4. **Fail-closed HMAC demo checkout tokens** — `demo-checkout-token.util.ts` enforces domain-separated HMAC-SHA256, `uid`/`pid` binding, expiry, and `alreadyApplied` reporting.
5. **Proxy-secret IP trust & host-header canonicalization** — prevents spoofed `X-Forwarded-For` and open-redirect `Host` attacks.
6. **Hardened SVG / Brand Kit asset validation** — isolated DOMPurify instance, 3-pass CSS normalization, magic-byte inspection, and RFC 2397 strict base64 decoding.

---

## 7. Completed & Deferred Follow-Up PRs

- **Completed — `proxy-addr` Upgrade (PR #32, `716195a`):** Upgraded `proxy-addr` (`2.0.7` → `2.0.8`) to resolve Critical `CVE-2026-90711` / `GHSA-jqcg-44mw-7w3h`. Remaining production `npm audit --omit=dev` critical finding is unreachable build-time `tar` (tracked under Dependabot's 7-day cooldown).
- **Deferred — Admin UI PR:** Self-service Collective Comp Access toggle backed by `comp-user` transactional logic, Client Crashes & Tool Telemetry panel backed by `GET /api/admin/system/client-telemetry`, and Admin SPA mock/dashboard cleanup. _(Note: HttpOnly `admin_token` cookie migration off `localStorage` is already complete.)_
