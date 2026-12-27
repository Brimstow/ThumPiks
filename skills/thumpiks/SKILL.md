---
name: thumpiks
description: Generate, inspect, and export YouTube thumbnails via the ThumPiks CLI (`thumpiks`), using browser-approved device auth, optional brand kit styling, local PNG visual inspection, and 1-click studioUrl deep-links.
---

# ThumPiks CLI Skill

Use the local `thumpiks` CLI (`--json` mode) to generate multi-variant YouTube thumbnails, download deterministic `1280×720` PNG exports, visually inspect every variant locally, and return 1-click `studioUrl` deep-links for manual canvas tweaks.

## Environments

- **Production (default):** `https://thumbnail-maker-studio-production.up.railway.app`
- **Staging:** pass `--api-url https://thumbnail-maker-studio-staging.up.railway.app` or set `THUMPIKS_API_URL`
- Always point `THUMPIKS_API_URL` directly at the **Railway API origin** (not the Netlify SPA host) to avoid proxy HTML responses and the 26s proxy timeout.

## Workflow

### 1. Auth Preflight (Always Run First)

```bash
thumpiks auth status --json
```

- **Exit `0`:** Ready. `data.source` is `"file"` (device login) or `"env"` (`THUMPIKS_API_KEY`). Never print, log, or request raw API keys.
- **Exit `3` (`AUTH_REQUIRED` / invalid / revoked):**
  - **Non-interactive / agent runners (recommended two-phase flow):**
    1. Run `thumpiks auth login --no-wait --json` (exits `0` immediately; stashes `device_code` locally in a `0600` pending file so it never enters chat).
    2. Show `data.verificationUriComplete` and `data.userCode` to the user and ask them to click **Approve** in their browser.
    3. Run `thumpiks auth login --resume --json` once approved (re-run if it returns `AUTHORIZATION_PENDING`).
  - **Interactive terminal users:** run `thumpiks auth login` (auto-opens the browser and polls automatically).
- **Logout / switch accounts:** `thumpiks auth logout --json` revokes the stored device key first and removes it atomically only if unchanged (preserving any concurrent login). On transient remote failure (anything other than `401`/`404`), it keeps the local credential and exits `1` (`LOGOUT_REVOKE_FAILED`) so you can retry — pass `--force` only if you want to clear locally and revoke manually in Account → Security.

### 2. Optional Brand Kit Check

```bash
thumpiks brand-kits list --json
```

Thumbnails work with or without a brand kit. If the user has a brand kit configured and wants brand consistency, pass `--brand-kit` (or `--brand-kit <id>`). Pass `--no-brand-kit` to explicitly skip brand enrichment.

### 3. Generate Variants & Download Local PNGs

```bash
thumpiks generate \
  --prompt "High-contrast tech desk with glowing monitor and bold expression" \
  --variants 3 \
  --tier standard \
  --style cinematic \
  --out ./thumbnails-out \
  --json
```

- `--variants`: `1` to `4` (default `1`)
- `--tier`: `flash` | `standard` | `pro` (default `standard`)
- `--style`: `bold`, `minimalist`, `dramatic`, `cinematic`, `professional`, `creative`, `gaming`, `vibrant`, `retro`, `neon`, `natural`
- `--out <dir>`: pre-flight validated before spending credits; downloads each variant via `GET /api/thumbnails/:id/export` and populates `data.variants[].localPath`.
- `--idempotency-key <key>`: optional custom key for safe retries.

Key JSON output paths:

- `data.projectId`, `data.projectUrl`
- `data.creditsCharged`, `data.creditsRefunded`, `data.refundPending`
- `data.idempotencyStatus` (`"saved"` | `"unknown"`)
- `data.idempotencyKey`
- `data.variants[].id`, `data.variants[].localPath`, `data.variants[].studioUrl`

> **Critical billing & idempotency rules:**
>
> - If `data.idempotencyStatus === "unknown"` (returned with exit `0` and a warning on `stderr`), do **not** automatically re-run `generate`. Inspect the saved project/variants first.
> - If a variant has `downloadError` set (the paid batch succeeded, only PNG download failed), do **not** re-run `generate` — recover with `thumpiks export <variant.id> --out <file.png>`.
> - On exit `6` or `error.retryable === false` with `error.details.idempotencyKey`, never retry with a new key.

### 4. Standalone Export (Existing Thumbnail)

```bash
thumpiks export <thumbnailId> --out ./final.png --json
```

Optional: `--width <256-3840>` `--height <256-3840>`.

### 5. Mandatory Visual QA & Handoff

1. Call `read_file` on **every** generated `data.variants[].localPath` PNG to visually inspect composition, contrast, text legibility, subject framing, and artifacts.
2. Rank the best variant(s) and report any defects concisely.
3. Return the 1-click `data.variants[].studioUrl` deep-link(s) so the user can open any variant directly in ThumPiks Studio for manual canvas edits.

## Other Commands

```bash
thumpiks projects list --page 1 --limit 20 --json
thumpiks projects get <projectId> --json
thumpiks projects create --name "Episode 12" --json
thumpiks editor-command --prompt "Move headline higher" --context '{"width":1280,"height":720,"layers":[]}' --json
```

## Exit-Code Decision Table

| Exit | Meaning                                             | Agent Action                                                            |
| ---- | --------------------------------------------------- | ----------------------------------------------------------------------- |
| `0`  | Success (incl. partial batch w/ refund)             | Parse `data`; inspect `variants[].localPath`; check `warnings`          |
| `1`  | Unexpected / 5xx / network / non-JSON HTML error    | Inspect `error.code`; retry only if `error.retryable === true`          |
| `2`  | Invalid CLI flags, forbidden flag, or bad `--out`   | Fix arguments before retrying (0 credits spent)                         |
| `3`  | Auth required, revoked, denied, or expired          | Run `thumpiks auth login` and share browser URL + `user_code`           |
| `4`  | Quota / insufficient credits / 10-key limit reached | Do **not** retry; report limit/balance and Account Security link        |
| `5`  | Rate limited (`429`)                                | Stop immediately; honor `error.retryAfterSeconds`                       |
| `6`  | Indeterminate mutation outcome (mid-POST failure)   | Do **not** retry with a new key; check projects or reuse exact same key |

## Security Rules

- Never pass raw API keys via CLI flags (`--api-key` and `--token` are rejected).
- Never echo tokens from `THUMPIKS_API_KEY` or `credentials.json`.
- On Windows, stored credentials live in `%LOCALAPPDATA%\thumpiks\credentials.json`; on macOS/Linux, `$XDG_CONFIG_HOME/thumpiks/credentials.json` (`0600`).
