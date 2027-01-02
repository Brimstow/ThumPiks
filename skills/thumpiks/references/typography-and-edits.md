# ThumPiks Typography DNA & Surgical Edit Reference

Complete verified flag and enum catalog for `thumpiks edit <thumbnailId> --scope <scope> [options]`, matching `cli/src/args.ts` and `cli/src/commands/edit.ts`.

## Scope Categories

| Category                 | Scopes                                                          | Image Credits | Behavior                                                                                                                          |
| ------------------------ | --------------------------------------------------------------- | :-----------: | --------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------- |
| **Deterministic Canvas** | `text`, `scrim`, `logo`, `screenshot`, `callout`, `social-card` |     **0**     | Re-composites overlay layers cleanly. Zero diffusion re-run, zero pixel/grain degradation. Supports `--remove` to drop the layer. |
| **Edit-Clean Pixel**     | `expression`, `bg`, `relight`                                   |    **Yes**    | Routes to inpaint model tier (`--tier flash                                                                                       | standard | pro`) and preserves existing overlay layers. Supports `--idempotency-key`. |

> **Always iterate deterministic canvas layers at 0 credits first** (font, emphasis, lane, scrim, callout, social card, geometry) before spending credits on pixel edits.

---

## Critical Unit & Validation Rules

- **Normalized `0..1` coordinates & opacity:** `--x`, `--y`, `--width`, `--height`, and `--scrim-opacity` MUST be decimal ratios between `0` and `1` (e.g., `--x 0.06 --y 0.14 --width 0.42 --height 0.28`), **never** pixel values like `1280` or `720`.
- **Mutual exclusion:** `--verified` and `--no-verified` cannot be passed together on the same edit.
- **Local asset constraints (`logo` / `screenshot`):** `--asset` must be a regular local file (`1 byte` to `5 MiB`) — PNG, JPEG, or WebP (SVG allowed on `--scope logo` only). `http(s)://` URLs are rejected.
- **Safe removal:** Pass `--remove` on `text`, `scrim`, `logo`, `screenshot`, `callout`, or `social-card` to delete that layer cleanly.
- **Output recovery:** Pass `--out <file.png>` to download the updated `1280×720` PNG immediately for visual QA.

---

## `--scope text` — Typography DNA Catalog (0 Credits)

### Placement & Mode

| Flag                                | Values / Range                                               | Notes                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `--text <text>`                     | string                                                       | Headline text content.                                                                                |
| `--lane <lane>`                     | `left-third` \| `right-third` \| `top-band` \| `bottom-band` | Snaps headline to a balanced negative-space lane (avoid bottom-right `12:34` duration stamp).         |
| `--text-mode <mode>`                | `headline` \| `none`                                         | Toggle between rendered headline and zero-text mode.                                                  |
| `--text-depth <depth>`              | `front` \| `behind-subject`                                  | **`behind-subject`** places the headline behind the foreground subject matte for cinematic depth pop. |
| `--x`, `--y`, `--width`, `--height` | `0..1`                                                       | Fine normalized position/box nudges.                                                                  |

### Preset & Font Family

| Flag                   | Values / Range                                                                                                                                                      | Notes                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `--preset <preset>`    | `beast` \| `fire` \| `neon` \| `clean` \| `marker`                                                                                                                  | High-craft starting style presets.                |
| `--font-family <font>` | `auto` \| `Anton` \| `Bebas Neue` \| `Montserrat` \| `Bangers` \| `Playfair Display` \| `Black Ops One` \| `Chakra Petch` \| `JetBrains Mono` \| `Permanent Marker` | All 10 curated display fonts wired in CLI.        |
| `--case-style <style>` | `uppercase` \| `mixed`                                                                                                                                              | Default punchy `uppercase`, or editorial `mixed`. |
| `--italic`             | boolean flag                                                                                                                                                        | Slants headline text.                             |
| `--tilt <deg>`         | `-15..15`                                                                                                                                                           | Degrees of dynamic rotation.                      |

### Emphasis & Accent

| Flag                        | Values / Range                                                                                                                                | Notes                                                |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `--emphasis <strategy>`     | `accent-word-color` \| `accent-word-pill` \| `scale-hierarchy` \| `line-split` \| `weight-hierarchy` \| `multi-line-rhythm` \| `clean-impact` | Maps to `emphasisStrategy` on the backend.           |
| `--accent-word <word>`      | string                                                                                                                                        | Target word to highlight/pill/scale.                 |
| `--accent-color <#RRGGBB>`  | hex color                                                                                                                                     | Color for the accented word or decoration.           |
| `--pill-color <#RRGGBB>`    | hex color                                                                                                                                     | Background pill color when using `accent-word-pill`. |
| `--accent-decoration <dec>` | `none` \| `brush-underline`                                                                                                                   | Optional hand-brushed underline on the accent word.  |

### Fill, Stroke & Shadow

| Flag                       | Values / Range                                                  | Notes                                                      |
| -------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------- |
| `--fill-style <style>`     | `solid` \| `gold-gradient` \| `fire-gradient` \| `ice-gradient` | Metallic/energy gradients or flat solid fill.              |
| `--stroke-weight <weight>` | `none` \| `hairline` \| `thin` \| `bold` \| `heavy`             | Controls outline thickness for `168×94` mobile legibility. |
| `--stroke-style <style>`   | `dark` \| `white-sticker`                                       | Classic dark outline or crisp cutout white sticker rim.    |
| `--shadow-style <style>`   | `hard-sticker` \| `soft-lift` \| `dual` \| `extrude-3d`         | Depth/separation treatment behind lettering.               |
| `--lift-shadow`            | boolean flag                                                    | Extra ambient lift shadow for bright/busy plates.          |

### Sub-Badge, Frame & Theme

| Flag                        | Values / Range                                               | Notes                                                   |
| --------------------------- | ------------------------------------------------------------ | ------------------------------------------------------- |
| `--sub-badge <text>`        | string                                                       | Short secondary kicker/tag (e.g., `2027 TEST`, `LIVE`). |
| `--sub-badge-style <style>` | `pill` \| `jagged-brush` \| `editorial-card`                 | Visual container for `--sub-badge`.                     |
| `--frame-style <style>`     | `none` \| `outer-border` \| `header-bar` \| `editorial-card` | Framing chrome around the thumbnail or headline block.  |
| `--frame-color <#RRGGBB>`   | hex color                                                    | Color for `--frame-style`.                              |
| `--theme <theme>`           | `dark` \| `light`                                            | Overall palette contrast mode (`dark` or `light`).      |

---

## Other 0-Credit Deterministic Scopes

| Scope         | Key Flags                                                                                                                                                                            | Notes                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `scrim`       | `--scrim-opacity <0-1>`, `--scrim-direction <left\|right\|top\|bottom>`, `--scrim-color <#RRGGBB>`, `--remove`                                                                       | Adds readable gradient contrast under headlines without darkening the subject.               |
| `callout`     | `--callout-style <arrow-bold\|arrow-curved\|arrow-hand-drawn\|circle-highlight\|strikethrough\|marker-box>`, `--color <#RRGGBB>`, `--x/--y/--width/--height`, `--remove`             | Guides eye to proof/detail. Prefer `arrow-curved` or `arrow-hand-drawn` over stiff defaults. |
| `social-card` | `--quote <text>`, `--author <name>`, `--handle <@handle>`, `--badge-label <label>`, `--verified` \| `--no-verified`, `--theme <dark\|light>`, `--x/--y/--width/--height`, `--remove` | Trademark-safe quote/post proof card overlay.                                                |
| `logo`        | `--asset <path>` (PNG/JPG/WebP/SVG, ≤5 MiB), `--x/--y/--width/--height`, `--remove`                                                                                                  | Crisp deterministic brand mark (SVG rasterized server-side).                                 |
| `screenshot`  | `--asset <path>` (PNG/JPG/WebP, ≤5 MiB), `--x/--y/--width/--height`, `--remove`                                                                                                      | Crisp real UI screenshot card (zero melted diffusion text).                                  |

---

## Edit-Clean Pixel Scopes (Spends Image Credits)

| Scope        | Key Flags                                                                                         | Notes                                                             |
| ------------ | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `expression` | `--prompt <text>`, `--tier <flash\|standard\|pro>`, `--idempotency-key <key>`, `--out <file.png>` | Tweaks subject facial expression while preserving overlay layers. |
| `bg`         | `--prompt <text>`, `--tier <flash\|standard\|pro>`, `--idempotency-key <key>`, `--out <file.png>` | Replaces or cleans background behind subject and overlays.        |
| `relight`    | `--prompt <text>`, `--tier <flash\|standard\|pro>`, `--idempotency-key <key>`, `--out <file.png>` | Shifts key/rim lighting mood while preserving overlay layers.     |

---

## Genre Art-Direction Recipes (0 Credits Each)

### 1. Tech / Dev Benchmark

```bash
thumpiks edit <thumbnailId> --scope text \
  --text "10X FASTER?" \
  --font-family "Chakra Petch" \
  --lane left-third \
  --emphasis accent-word-pill \
  --accent-word "10X" \
  --pill-color "#22C55E" \
  --stroke-weight bold \
  --shadow-style hard-sticker \
  --theme dark \
  --sub-badge "BENCHMARK" \
  --sub-badge-style pill \
  --out ./tech-text.png --json
```

### 2. Documentary / Video Essay

```bash
thumpiks edit <thumbnailId> --scope text \
  --text "The Quiet Collapse" \
  --font-family "Playfair Display" \
  --case-style mixed \
  --lane left-third \
  --shadow-style soft-lift \
  --sub-badge "DEEP DIVE" \
  --sub-badge-style editorial-card \
  --frame-style editorial-card \
  --frame-color "#E5E7EB" \
  --theme dark \
  --out ./essay-text.png --json
```

### 3. High-Energy Creator (Depth Pop Behind Subject)

```bash
thumpiks edit <thumbnailId> --scope text \
  --text "BIG MISTAKE" \
  --font-family "Anton" \
  --lane top-band \
  --text-depth behind-subject \
  --fill-style gold-gradient \
  --stroke-weight heavy \
  --stroke-style dark \
  --shadow-style extrude-3d \
  --tilt -3 \
  --out ./creator-depth.png --json
```

### 4. Proof / Social Quote + Curved Pointer Callout

```bash
thumpiks edit <thumbnailId> --scope social-card \
  --quote "Doubled CTR overnight" \
  --author "Alex" \
  --handle "@alex" \
  --badge-label "RESULT" \
  --verified \
  --theme dark \
  --x 0.05 --y 0.56 --width 0.42 --height 0.28 \
  --out ./proof-card.png --json

thumpiks edit <thumbnailId> --scope callout \
  --callout-style arrow-curved \
  --color "#EF4444" \
  --x 0.44 --y 0.36 --width 0.16 --height 0.22 \
  --out ./proof-with-arrow.png --json
```

_(Studio-only typography extras like custom uploaded fonts and texture fills are not CLI flags yet — hand off the `studioUrl` deep-link for those browser-only tweaks.)_
