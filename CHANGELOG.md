# Changelog

> Mirrors the public changelog at https://thumpiks.com/changelog.
> The site remains the canonical source; this file is a snapshot for repository readers.

## [Unreleased — Staging] — December 26, 2026

Engineering, reliability, security, and AIOps hardening merged to `staging` (PRs #26–#32, pending `main` promotion).

### AIOps & DevSecOps Control Loop (PRs #29, #31)

- Added three-loop closed-loop verification: shift-left `shell: false` pre-PR gate (`scripts/aiops-pre-pr-gate.mjs`), `deployment_status`-triggered 27-probe post-deploy staging canary (`scripts/staging-smoke-canary.mjs`), and 6-hour drift detection with idempotent `LLM02:2026`-redacted GitHub Issue auto-open/update/auto-close (`scripts/lib/canary-incident.mjs`).
- Added timing-safe SHA-256 `X-Canary-Token` gating on `/health` `buildSha` (`CWE-200`, `thumpiks/src/utils/canary-token.util.ts`) isolated in the `staging-canary` GitHub Environment (`deployment: false`) with explicit `RESOLVED_SHA` wiring.
- Hardened all GitHub Actions workflows to OWASP CI/CD Top 10 standards (40-char SHA pinning, `permissions: {}`, `persist-credentials: false`, zero `${{ }}` script interpolation, job-level concurrency on `railway-config.yml`) and added weekly `.github/dependabot.yml` with a 7-day cooldown.

### Security & Reliability Hardening (PRs #26, #27, #28, #32)

- Upgraded `proxy-addr` (`2.0.7` → `2.0.8`) fixing Critical `CVE-2026-90711` / `GHSA-jqcg-44mw-7w3h` (PR #32).
- Added Prisma 6 global sensitive-field omission, domain-separated HMAC-SHA256 demo checkout tokens, and hardened Brand Kit SVG/AVIF/ICO validation.
- Added runtime reliability, DB indexes, graceful shutdown, Cloudinary health/watermark fixes, O(1) generational project cache with Redis reconnect reconciliation, clean-original AI linking, `BillingTab` empty-state, and `thumpiks/scripts/comp-user.ts`.

## 1.2.0 (MAJOR) — January 20, 2026

### New Pricing Tiers (Feature)

Introduced FREE tier and optimized Creator Pro plan for better value.

### Improved Face Swap (Feature)

More accurate face swapping with better blending and multi-face support. Expression morphing coming soon.

### A/B Testing Dashboard (Improvement, Preview)

Dashboard UI for comparing thumbnail variants. Automatic tracking integration coming soon.

## 1.1.5 (MINOR) — January 10, 2026

### Faster Generation Speed (Improvement)

2x faster thumbnail generation for Pro and Ultra Pro users with priority queue system.

### Fixed Text Rendering (Fix)

Resolved issue where custom text would occasionally appear blurry at high resolutions.

## 1.1.0 (MAJOR) — December 28, 2025

### Trending Insights (Feature, Preview)

Browse trending YouTube thumbnails by category and region. Full live data integration coming soon.

### Mobile App Beta (Improvement)

Released beta version of ThumPiks mobile app for iOS and Android.

## 1.0.5 (MINOR) — December 15, 2025

### Style Presets & Layouts (Improvement)

Added curated style presets and composition layouts across gaming, tech, lifestyle, and education niches.

### Export Quality (Fix)

Fixed 4K export quality issue affecting certain graphics card configurations.

### Face Swap Accuracy (Fix)

Improved face detection accuracy in low-light and side-angle scenarios.

## 1.0.0 (MAJOR) — November 20, 2025

### ThumPiks Launch (Feature)

Official public launch of ThumPiks with AI-powered thumbnail generation.

### Core Features (Feature)

Face swap, style library, text customization, and 1080p exports.

### User Dashboard (Feature)

Complete user dashboard with thumbnail history, analytics, and account management.
