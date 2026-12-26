# ThumPiks

**AI-powered YouTube thumbnail studio.** Paste a video link, generate a click-worthy thumbnail with AI, then fine-tune it in a full canvas editor with brand kits, A/B testing, and analytics.

<p align="center">
  <a href="https://thumpiks.com"><b>Live at thumpiks.com →</b></a> &nbsp;•&nbsp;
  <a href="#try-it">Try it with a free account</a> &nbsp;•&nbsp;
  <a href="#engineering-highlights">Engineering highlights</a>
</p>

<p align="center">
  <a href="https://github.com/Brimstow/ThumPiks/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Brimstow/ThumPiks/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/Brimstow/ThumPiks/actions/workflows/staging-smoke-canary.yml"><img alt="Staging Smoke Canary" src="https://github.com/Brimstow/ThumPiks/actions/workflows/staging-smoke-canary.yml/badge.svg?branch=staging"></a>
  <img alt="Status: Beta" src="https://img.shields.io/badge/status-beta-blue">
  <img alt="Backend modules" src="https://img.shields.io/badge/backend%20modules-38-6f42c1">
  <img alt="Prisma models" src="https://img.shields.io/badge/prisma%20models-45-2d3748">
</p>

![ThumPiks landing page](docs/screenshots/landing.png)

---

## Why I built this

I started making thumbnails as pieces for my own portfolio. The deeper I got, the more I noticed how big the business of YouTube thumbnails actually is, and how clunky and overpriced most of the tools for making them are. So I decided to build the tool I wished existed, and to do it better: paste a link, get a strong thumbnail in seconds, and still have a real editor underneath when you want full control.

ThumPiks is that product. It is live, in beta, and also the largest thing I have engineered end to end, so this repo doubles as the clearest sample of how I design and build full-stack systems.

## What it does

- **AI thumbnail generation** — drop a YouTube/TikTok/Instagram/Twitter link (or a prompt) and generate thumbnails, with an optional "include my face" mode.
- **Canvas editor** — layered, drag-and-drop design with text, shapes, image layers, zoom/pan, and effects.
- **AI editing tools** — background removal, inpainting, face swap, and upscaling, exposed as selectable model tiers.
- **Brand kits** — reusable colors, fonts, logos, and style presets for consistent channels.
- **Visual search** — vector-based search across your own assets.
- **A/B testing & analytics** — compare thumbnail variants and track engagement.
- **Templates** — browse and reuse thumbnail templates.
- **Video tools** — frame extraction and editing plus YouTube trending insights.
- **Projects & organization** — projects with bulk move and organizing, reusable templates, and curated composition layouts.
- **Billing & credits** — Stripe and Polar subscriptions with a credit system.
- **Auth & security** — email/password, Google + GitHub OAuth, MFA (TOTP), and password reset.

![ThumPiks dashboard](docs/screenshots/dashboard.png)

## Try it

Live at **[thumpiks.com](https://thumpiks.com)** (public beta), also reachable via `thumbnail-maker-studio.netlify.app`.

The Free plan needs no credit card and includes 150 AI thumbnail credits/month and 1 watermark-free export/month, so you can create a real thumbnail without signing up for anything paid.

## Engineering highlights

These are the parts I am most proud of and the decisions behind them.

### Multi-provider AI load balancer

AI image generation runs behind a purpose-built load balancer (`thumpiks/src/modules/thumbnail/ai-provider-load-balancer.ts`) instead of a single hardcoded provider. It supports:

- **Five selection strategies**: `round-robin`, `least-loaded`, `fastest`, `weighted`, and `failover-only`.
- **Multi-provider failover** across OpenRouter, Comet, Zenmux, OpenAI, and Replicate.
- **Rate-limit detection** with automatic cooldown and reset tracking per provider.
- **Health monitoring** with configurable unhealthy/healthy thresholds and periodic health checks.
- **A priority queue** (`ai-priority-queue.service.ts`) so paid tiers get scheduling priority under load.

Why: image providers are flaky, rate-limited, and priced differently. Treating them as an interchangeable pool keeps generation working when any one provider degrades, and lets me tune cost vs. speed without touching call sites.

### Provider-agnostic billing (Stripe **and** Polar)

Billing is built against one interface (`billing-provider.interface.ts`) with a factory (`billing-provider.factory.ts`) selecting the active provider, plus concrete `stripe`, `polar`, and `demo` implementations and dedicated Polar webhooks. Swapping or running dual providers is a config change, not a rewrite.

### Server-driven model tiers (single source of truth)

Model IDs, credit costs, and labels live only on the backend (`model-tiers.config.ts`) and are served over an API; the frontend fetches them and holds zero hardcoded model data. Swapping a model is a one-line backend change with no client deploy. (Pattern inspired by LibreChat, the Vercel AI SDK provider registry, and Open WebUI.)

### Modular backend

38 feature modules under `thumpiks/src/modules/`, each following a route → controller → service layering with a defined dependency direction. Cross-cutting security middleware (Helmet, rate limiting, input sanitization, secret scanning) is applied across the stack.

### Data model

A 45-model Prisma/PostgreSQL schema covering users, sessions, thumbnails, projects, teams, brand kits, A/B tests, subscriptions, credits, notifications, and audit logs.

### Security posture

Dual-token auth with same-origin cookie proxying (no tokens in the client bundle), MFA (TOTP), OAuth, circuit breakers (Opossum), secretlint pre-commit scanning, and dedicated security config tests. Additional defenses across the staging hardening wave (PRs #26–#32) include Prisma 6 global sensitive-field omission, domain-separated HMAC-SHA256 demo checkout tokens, hardened Brand Kit SVG/AVIF/ICO validation (isolated DOMPurify + magic-byte checks), timing-safe `X-Canary-Token` gating on `/health` `buildSha` (`CWE-200`), OWASP LLM 2026 (`LLM01`–`LLM03`) telemetry redaction, and `proxy-addr` `2.0.8` (`CVE-2026-90711`).

### AIOps & DevSecOps control loop

ThumPiks runs a three-loop closed-loop verification and incident system documented in [docs/ARCHITECTURE-AIOPS.md](docs/ARCHITECTURE-AIOPS.md):

- **Loop 1 — Shift-left pre-PR gate:** Cross-platform `shell: false` CLI (`scripts/aiops-pre-pr-gate.mjs` / `npm run aiops:gate`) checks secretlint, `tsc`, ESLint, tests, advisory production `npm audit --omit=dev`, and Qodo code review before PRs open.
- **Loop 2 — Post-deploy verification:** `.github/workflows/staging-smoke-canary.yml` triggers on `deployment_status` (avoiding Railway `checkSuites: true` deadlocks) inside a dedicated `staging-canary` GitHub Environment (`deployment: false`), running 27 functional + security probes (`scripts/staging-smoke-canary.mjs`) with header-gated `buildSha` verification (`X-Canary-Token`, SHA-256 + `crypto.timingSafeEqual`, fail-closed).
- **Loop 3 — Continuous drift & incident reconciliation:** Every 6 hours (`17 */6 * * *`), the canary checks staging drift and feeds `LLM02:2026`-redacted reports into `scripts/lib/canary-incident.mjs`, which opens, deduplicates (SHA-256 `failureSignature`), and auto-closes GitHub Issues with MTTR tracking.
- **OWASP CI/CD Top 10 supply-chain hardening:** Full 40-char commit-SHA Action pinning, top-level `permissions: {}`, `persist-credentials: false`, zero `${{ }}` script interpolation, and weekly `.github/dependabot.yml` updates with a 7-day cooldown.

### Testing & quality

Jest unit/integration tests, Playwright E2E flows (including thumbnail-operation and billing specs), and zero-dependency `node:test` AIOps unit suites (`npm run test:aiops`), paired with Husky + lint-staged, secretlint, Commitizen, the `shell: false` pre-PR gate (`npm run aiops:gate`), and automated Qodo CLI review.

## Architecture

Monorepo with a clear front/back split plus root AIOps automation:

```
ThumPiks/
├── .github/
│   ├── dependabot.yml      # Weekly updates with 7-day cooldown
│   └── workflows/          # SHA-pinned CI, railway-config, staging-smoke-canary
├── docs/
│   └── ARCHITECTURE-AIOPS.md
├── scripts/
│   ├── aiops-pre-pr-gate.mjs
│   ├── staging-smoke-canary.mjs
│   ├── lib/
│   │   └── canary-incident.mjs
│   └── __tests__/          # node:test AIOps unit suites
└── thumpiks/
    ├── src/                # Express 5 backend
    │   ├── modules/        # 38 feature modules (auth, thumbnail, billing, ai, admin, ...)
    │   ├── middleware/     # Security, auth, error handling
    │   ├── config/         # Security & app config
    │   ├── utils/          # Includes CWE-200 timing-safe canary-token.util.ts
    │   └── events/         # Event registry
    ├── client/             # React 19 frontend
    │   └── src/
    │       ├── features/   # Feature UIs (ai-chat, ai-tools, editor-mode, ...)
    │       └── components/ # Shared UI + editor
    ├── prisma/             # 45-model schema, migrations, seed
    ├── scripts/            # Ops helpers (including comp-user.ts)
    └── tests/e2e/          # Playwright specs
```

## Roadmap

Planned features (not yet shipped on production):

- **Agent & CLI Ecosystem (V2)** — scoped personal API keys, `thumpiks --json` CLI, `SKILL.md` pack, remote Streamable HTTP OAuth 2.1 MCP, and an intent-driven Adaptive Side Tool Rail inside Studio (planned)
- **Video-to-Thumbnail AI** — upload a video and let AI suggest the perfect thumbnail moments (planned)
- **Browser Extension** — generate thumbnails from YouTube Studio in one click (planned)
- **Competitor Analysis** — analyze competitor thumbnails with AI recommendations (planned)

## Tech stack

**Frontend:** React 19, TypeScript, Vite, Tailwind CSS, Radix UI, Zustand, TanStack Query, React Router, Framer Motion, TensorFlow.js / MediaPipe, Zod.

**Backend:** Node.js, Express 5, TypeScript, Prisma (PostgreSQL), Redis + BullMQ, Passport (OAuth), JWT, Sharp, Cloudinary, Stripe, Polar, Winston / Axiom, Opossum (circuit breakers), Zod.

**Tooling & deploy:** Jest, Playwright, `node:test`, ESLint, Husky, lint-staged, secretlint, Commitizen, Qodo CLI, GitHub Actions AIOps Canary, Dependabot (7-day cooldown); Netlify (frontend) and Railway (backend).

## Status & roadmap

ThumPiks is in **public beta / early access**. Plans range from a free tier up to Creator and Ultra Pro, with higher resolution, more face swaps, analytics, and (rolling out) brand kits and A/B testing.

## Contact

Crafted by **Brimstow** of **Augment Required** — questions or feedback: **150487688+davisk360@users.noreply.github.com**

<sub>© 2026 ThumPiks</sub>
