---
name: thumpiks
description: Plan, generate, surgically edit, feed-mock preview, inspect, and export YouTube thumbnails via the ThumPiks CLI (`thumpiks`), using browser-approved device auth, saved face avatars and assets, text-free layered generation, local PNG visual QA, and 1-click studioUrl deep-links.
---

# ThumPiks CLI Skill

Use the local `thumpiks` CLI (`--json` mode) to plan and generate 3 distinct YouTube thumbnail click bets with editable layers, apply 0-credit surgical canvas edits or edit-clean pixel edits, export `168×94` / `320×180` dark+light YouTube feed mocks, visually inspect every PNG locally, and return 1-click `studioUrl` deep-links.

## Environments

- **Production (default):** `https://thumbnail-maker-studio-production.up.railway.app`
- **Staging:** pass `--api-url https://thumbnail-maker-studio-staging.up.railway.app` or set `THUMPIKS_API_URL`
- Always point `THUMPIKS_API_URL` directly at the **Railway API origin** (not the Netlify SPA host) to avoid proxy HTML responses and the 26s proxy timeout.

## Workflow

### 0. Packaging Brief First, Model Second (Anti-Slop Rules)

Before spending credits:

1. **Lock 1 video title × 3 distinct click bets:** Never generate 3 slight paraphrases of one prompt. Pitch 3 orthogonal visual levers (e.g., _emotion-reaction_, _proof-closeup_, _versus-contrast_, _metaphor-scene_). The backend two-stage Planner runs automatically at **0 extra credits** in layered mode (default) and reserves uncluttered negative space for live editable text.
2. **Real assets > hallucinated pixels:**
   - Grab crisp creator expressions or real app UI frames from local video via `ffmpeg` (`ffmpeg -ss 00:01:12 -i video.mp4 -frames:v 1 -q:v 2 frame.png`).
   - Pass real logos (`--logo`) and cropped screenshots (`--screenshot`) as deterministic canvas layers — never ask diffusion to draw UI text or tech brand marks.
   - Pass competitor/reference thumbnails ONLY via `--inspire <youtube-url|path>` (vision-only layout/palette DNA; never copies pixels/faces).
3. **Anti-slop guardrails:**
   - **Ban:** generic sci-fi hologram/space wallpaper, glowing blue AI brains, sterile SaaS icon-card slides, and multi-sentence subtitle essays.
   - **Favor:** curiosity/tension hooks (1–4 punchy ALL-CAPS words), loud committed 2–3 color contrast, closed-mouth natural expressions alongside hype, and clear bottom-right `12:34` duration-stamp clearance.

### 1. Auth Preflight (Always Run First)

```bash
thumpiks auth status --json
```

- **Cross-origin hint:** If `auth status` returns exit `3` (`AUTH_REQUIRED`) because credentials exist for a different origin (e.g., staging vs. prod), the error message and `error.details.configuredOrigins` tell you which origin(s) are already signed in — pass `--api-url <origin>`.
- **Exit `0`:** Ready. `data.source` is `"file"` (device login) or `"env"` (`THUMPIKS_API_KEY`). Never print, log, or request raw API keys.
- **Exit `3` (`AUTH_REQUIRED` / invalid / revoked):**
  - **Non-interactive / agent runners (recommended two-phase flow):**
    1. Run `thumpiks auth login --no-wait --json` (exits `0` immediately; stashes `device_code` locally in a `0600` pending file so it never enters chat).
    2. Show `data.verificationUriComplete` and `data.userCode` to the user and ask them to click **Approve** in their browser.
    3. Run `thumpiks auth login --resume --json` once approved (re-run if it returns `AUTHORIZATION_PENDING`).
  - **Interactive terminal users:** run `thumpiks auth login` (auto-opens the browser and polls automatically).
- **Logout / switch accounts:** `thumpiks auth logout --json` revokes the stored device key first and removes it atomically only if unchanged. On transient remote failure, it keeps the local credential and exits `1` (`LOGOUT_REVOKE_FAILED`) — pass `--force` only to clear locally.

### 2. Optional Brand Kit, Face Avatars & Saved Assets Check

```bash
thumpiks brand-kits list --json
thumpiks avatars list --json
thumpiks assets list --json                    # optional: --type face|background|logo|other
```

- Pass `--brand-kit` (or `--brand-kit <id>`) to enrich prompts with channel styling, or `--no-brand-kit` to skip.
- Prefer saved **Face Avatars** (`--avatar <id|name>` plus optional `--expression <neutral|confident|excited|shocked|skeptical|serious|frustrated>`) and saved asset IDs (`--face-asset`, `--brand-photo`, `--logo-asset`, `--screenshot-asset`) when the creator already has profiles or assets stored in ThumPiks; fall back to local files (`--face`, `--logo`, `--screenshot`) when needed.

### 3. Generate Layered Click Bets & Download Local PNGs

```bash
thumpiks generate \
  --prompt "Developer stunned by 10x faster build benchmark on warm wooden desk" \
  --variants 3 \
  --tier standard \
  --style bold \
  --headline "10X FASTER?" \
  --face ./face-neutral.png \
  --logo ./brand.svg \
  --screenshot ./benchmark-crop.png \
  --inspire "https://youtu.be/dQw4w9WgXcQ" \
  --out ./thumbnails-out \
  --json
# Or reuse a saved Face Avatar with an expression tag and saved assets:
thumpiks generate \
  --prompt "Developer stunned by 10x faster build benchmark on warm wooden desk" \
  --variants 3 \
  --tier standard \
  --style bold \
  --headline "10X FASTER?" \
  --avatar "My Avatar" \
  --expression shocked \
  --logo-asset <logoAssetId> \
  --screenshot-asset <screenshotAssetId> \
  --out ./thumbnails-out \
  --json
```

- `--prompt <text>`: **1..1000 characters** (validated before credits are spent).
- `--variants <1-4>`: default `1` (use `3` for YouTube Test & Compare distinct click bets).
- `--tier <flash|standard|pro>`: default `standard`.
- `--style <style>`: `bold`, `minimalist`, `dramatic`, `cinematic`, `professional`, `creative`, `gaming`, `vibrant`, `retro`, `neon`, `natural`.
- `--headline <text>`: optional explicit headline override (max `80` chars).
- `--no-text`: zero-text full-frame mode (omits headline & scrim).
- `--avatar <id|name>`: saved face avatar ID or display name.
- `--expression <tag>`: avatar expression (`neutral|confident|excited|shocked|skeptical|serious|frustrated`; requires `--avatar`).
- `--face <path>`, `--face-asset <id>`, `--brand-photo <id>`: repeatable subject/brand face references (max `3` combined).
- `--logo <path>`: crisp PNG/JPG/WebP/SVG brand logo (SVG safely rasterized to PNG server-side; max `5 MiB`).
- `--logo-asset <id>`: saved logo asset ID (mutually exclusive with `--logo`).
- `--screenshot <path>`: crisp UI screenshot card (max `5 MiB`).
- `--screenshot-asset <id>`: saved screenshot asset ID (mutually exclusive with `--screenshot`).
- `--inspire <yt-url|path>`: YouTube URL or local image fed **only** to the Planner VLM for style/layout DNA.
- `--flat`: opt out of layered mode for raw single-shot renders (note: `--logo`, `--screenshot`, and `--inspire` require layered mode).
- Combined JSON payload limit: **`8 MiB`** (checked pre-flight before calling the API).
- `--json` mode keeps `stderr` silent from progress chatter.

Key JSON output paths:

- `data.projectId`, `data.projectUrl`, `data.plannerFallback`, `data.plannerFallbackReason`, `data.plannerModel`, `warnings` (e.g., ultra-wide `--screenshot` > `2.5:1` legibility alerts)
- `data.creditsCharged`, `data.creditsRefunded`, `data.refundPending`
- `data.idempotencyStatus` (`"saved"` | `"unknown"`), `data.idempotencyKey`
- `data.variants[].id`, `data.variants[].localPath`, `data.variants[].studioUrl`, `data.variants[].layered`, `data.variants[].archetype`, `data.variants[].textLane`, `data.variants[].headline`

> **Critical billing & idempotency rules:**
>
> - If `data.idempotencyStatus === "unknown"`, do **not** automatically re-run `generate`. Inspect saved variants first.
> - If `downloadError` is set, recover with `thumpiks export <variant.id> --out <file.png>`.
> - On exit `6` or `error.retryable === false` with `error.details.idempotencyKey`, never retry with a new key.

### 4. Surgical Edit (0-Credit Canvas Edits vs. Edit-Clean Pixel Edits)

```bash
# Deterministic canvas edits (0 image credits, zero grain frying):
thumpiks edit <thumbnailId> --scope text --text "STOP CODING" --preset beast --lane left-third --text-depth front --out ./edited.png --json
thumpiks edit <thumbnailId> --scope scrim --scrim-opacity 0.78 --scrim-direction left --out ./edited.png --json
thumpiks edit <thumbnailId> --scope logo --asset ./logo.svg --out ./edited.png --json
thumpiks edit <thumbnailId> --scope screenshot --asset ./crop.png --out ./edited.png --json
thumpiks edit <thumbnailId> --scope callout --callout-style arrow-bold --color "#EF4444" --out ./edited.png --json
thumpiks edit <thumbnailId> --scope social-card --quote "Shipped in 1 day" --author "Alex" --handle "@alex" --badge-label "LIVE" --verified --out ./edited.png --json

# Edit-clean pixel edits (routes to inpaint model tier, preserves overlay layers):
thumpiks edit <thumbnailId> --scope expression --prompt "confident slight smirk" --tier standard --out ./edited.png --json
thumpiks edit <thumbnailId> --scope bg --prompt "warm moody studio wall with subtle bokeh" --tier standard --out ./edited.png --json
thumpiks edit <thumbnailId> --scope relight --prompt "dramatic amber rim light from right" --tier standard --out ./edited.png --json
```

Additional supported options: `--text-depth <front|behind-subject>`, `--callout-style <arrow-bold|arrow-curved|arrow-hand-drawn|circle-highlight|strikethrough|marker-box>`, and `--verified|--no-verified` on `social-card`. Pass `--remove` on `text`, `scrim`, `logo`, `screenshot`, `callout`, or `social-card` scopes to drop that layer cleanly.

**Typography DNA & 0-Credit Polish:**

- Always iterate typography, scrims, callouts, social cards, and layer geometry (`--x`, `--y`, `--width`, `--height` in normalized **`0..1` ratios**, never pixel coordinates) at **0 credits** before spending credits on pixel edits (`expression`, `bg`, `relight`).
- Key levers: `--font-family` (10 curated display fonts), `--text-depth behind-subject` (subject-over-text depth pop), `--emphasis` + `--accent-word` + `--fill-style`, `--stroke-weight`/`--stroke-style`/`--shadow-style`, `--sub-badge`, `--frame-style`, and `--scope social-card`.
- Read `references/typography-and-edits.md` (relative to this skill directory) for the full verified flag/enum catalog and genre art-direction recipes.

### 5. YouTube Feed-Mock Contact Sheet (`168×94` + `320×180`, Dark & Light)

```bash
thumpiks preview <thumbnailId> --feed-mock --title "My Video Title" --duration "12:34" --out ./feed-mock.png --json
```

Generates a `1280×860` contact sheet showing your thumbnail at real YouTube Desktop (`320×180`) and Mobile (`168×94`) sizes on both dark (`#0F0F0F`) and light (`#FFFFFF`) feeds with authentic bottom-right duration pills.

### 6. Mandatory Visual QA & Handoff

1. Call `read_file` on **every** generated/edited `1280×720` PNG **and** the generated `feed-mock.png`.
2. Verify all 6 checks:
   - Exact headline spelling & punchiness (readable at **`168×94`** mobile scale)
   - Subject face likeness & natural skin texture (no plastic uncanny smoothing)
   - Key/rim light direction consistency between subject & background
   - **Zero overlap with bottom-right `12:34` duration pill**
   - Crisp real logos/screenshots (zero melted UI text)
   - Honest payoff matching the video's first 30 seconds
3. Rank the winning bet(s) and return 1-click `studioUrl` deep-link(s).

## Other Commands

```bash
thumpiks export <thumbnailId> --out ./final.png [--width 256-3840] [--height 256-3840] --json
thumpiks projects list --page 1 --limit 20 --json
thumpiks projects get <projectId> --json
thumpiks projects create --name "Episode 12" --json
thumpiks editor-command --prompt "Move headline higher" --context '{"width":1280,"height":720,"layers":[]}' --json
```

> **CLI vs. Studio Handoff Boundary:**
>
> - `thumpiks editor-command` returns a **JSON action plan** for the Studio frontend — it does **not** mutate layers or render PNGs server-side.
> - Interactive/session-only Studio features are browser-only today: **Smart Decompose / Magic Grab / Grab Text**, **Face Avatar creation / Beauty Filter Studio / Expression Packs / Post-Gen Polish**, **Wave 3C texture fills & custom uploaded fonts**, and **Vision / Visual Search / YouTube Trending / A/B Testing**. Complete all generation, deterministic layer edits, feed-mock previews, and PNG exports via the CLI first, then return the 1-click `studioUrl` deep-link for those interactive passes.

## Exit-Code Decision Table

| Exit | Meaning                                             | Agent Action                                                            |
| ---- | --------------------------------------------------- | ----------------------------------------------------------------------- |
| `0`  | Success (incl. partial batch w/ refund)             | Parse `data`; inspect `variants[].localPath` & `feed-mock.png`          |
| `1`  | Unexpected / 5xx / network / non-JSON HTML error    | Inspect `error.code`; retry only if `error.retryable === true`          |
| `2`  | Invalid CLI flags, oversized payload (>8 MiB), path | Fix arguments before retrying (0 credits spent)                         |
| `3`  | Auth required, revoked, denied, or expired          | Check `error.details.configuredOrigins` or run `thumpiks auth login`    |
| `4`  | Quota / insufficient credits / 10-key limit reached | Do **not** retry; report limit/balance and Account Security link        |
| `5`  | Rate limited (`429`)                                | Stop immediately; honor `error.retryAfterSeconds`                       |
| `6`  | Indeterminate mutation outcome (mid-POST failure)   | Do **not** retry with a new key; check projects or reuse exact same key |

## Security Rules

- Never pass raw API keys via CLI flags (`--api-key` and `--token` are rejected).
- Never echo tokens from `THUMPIKS_API_KEY` or `credentials.json`.
- Stored credentials live in `%LOCALAPPDATA%\thumpiks\credentials.json` (Windows) or `$XDG_CONFIG_HOME/thumpiks/credentials.json` (`0600`, macOS/Linux).
