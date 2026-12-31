import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EXIT_CODES, GENERATE_TIMEOUT_MS, type GenerationTier } from '../constants.js';
import { CliError, redactSecrets } from '../errors.js';
import { preflightOutputPath, writeFileAtomic } from '../fs-atomic.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';

export type SurgicalEditScope =
  | 'text'
  | 'scrim'
  | 'logo'
  | 'screenshot'
  | 'callout'
  | 'social-card'
  | 'expression'
  | 'bg'
  | 'relight';

export interface EditOptions {
  id: string;
  scope: SurgicalEditScope;
  text?: string;
  preset?: string;
  lane?: string;
  accentWord?: string;
  accentColor?: string;
  pillColor?: string;
  tilt?: number;
  italic?: boolean;
  liftShadow?: boolean;
  strokeWeight?: string;
  fillStyle?: string;
  emphasisStrategy?: string;
  shadowStyle?: string;
  strokeStyle?: string;
  caseStyle?: string;
  textDepth?: string;
  fontFamily?: string;
  accentDecoration?: string;
  subBadgeStyle?: string;
  frameStyle?: string;
  frameColor?: string;
  theme?: string;
  textMode?: string;
  subBadge?: string;
  quote?: string;
  author?: string;
  handle?: string;
  badgeLabel?: string;
  verified?: boolean;
  scrimOpacity?: number;
  scrimDirection?: string;
  scrimColor?: string;
  asset?: string;
  remove?: boolean;
  calloutStyle?: string;
  color?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  prompt?: string;
  tier?: GenerationTier;
  outPath?: string;
  idempotencyKey?: string;
}

interface SurgicalEditResponse {
  id: string;
  scope: string;
  creditsCharged: number;
  model?: string;
  imageUrl?: string;
  exportUrl?: string;
  studioPath?: string;
  studioUrl?: string;
  warnings?: string[];
  canvasDocument?: unknown;
}

const MAX_LOCAL_ASSET_BYTES = 5 * 1024 * 1024;
const MAX_COMBINED_JSON_BYTES = 8 * 1024 * 1024;

function mimeForEditAsset(filePath: string, scope: SurgicalEditScope): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.svg' && scope === 'logo') return 'image/svg+xml';
  throw new CliError(
    `Unsupported extension "${ext || '(none)'}" for --asset on --scope ${scope}.`,
    { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
  );
}

async function resolveEditAsset(raw: string, scope: SurgicalEditScope): Promise<string> {
  const trimmed = raw.trim();
  if (trimmed.startsWith('data:image/')) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    throw new CliError(
      '--asset must be a local file path (PNG, JPEG, WebP, or SVG for --scope logo).',
      { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
    );
  }
  const resolved = path.resolve(trimmed);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new CliError(`Asset file not found: "${trimmed}".`, {
      code: 'ASSET_NOT_FOUND',
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_LOCAL_ASSET_BYTES) {
    throw new CliError(
      `Asset file must be a regular file between 1 byte and 5 MiB (got ${stat.size} bytes).`,
      { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
    );
  }
  const mime = mimeForEditAsset(resolved, scope);
  const buf = await fs.readFile(resolved);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export async function runEdit(
  client: ThumPiksHttpClient,
  output: OutputWriter,
  options: EditOptions
): Promise<number> {
  const resolvedOutPath = options.outPath
    ? await preflightOutputPath(options.outPath, 'file')
    : undefined;

  const assetDataUri = options.asset
    ? await resolveEditAsset(options.asset, options.scope)
    : undefined;

  const payload: Record<string, unknown> = {
    scope: options.scope,
    ...(options.text !== undefined ? { text: options.text } : {}),
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(options.lane !== undefined ? { lane: options.lane } : {}),
    ...(options.accentWord !== undefined ? { accentWord: options.accentWord } : {}),
    ...(options.accentColor !== undefined ? { accentColor: options.accentColor } : {}),
    ...(options.pillColor !== undefined ? { pillColor: options.pillColor } : {}),
    ...(options.tilt !== undefined ? { tilt: options.tilt } : {}),
    ...(options.italic !== undefined ? { italic: options.italic } : {}),
    ...(options.liftShadow !== undefined ? { liftShadow: options.liftShadow } : {}),
    ...(options.strokeWeight !== undefined ? { strokeWeight: options.strokeWeight } : {}),
    ...(options.fillStyle !== undefined ? { fillStyle: options.fillStyle } : {}),
    ...(options.emphasisStrategy !== undefined ? { emphasisStrategy: options.emphasisStrategy } : {}),
    ...(options.shadowStyle !== undefined ? { shadowStyle: options.shadowStyle } : {}),
    ...(options.strokeStyle !== undefined ? { strokeStyle: options.strokeStyle } : {}),
    ...(options.caseStyle !== undefined ? { caseStyle: options.caseStyle } : {}),
    ...(options.textDepth !== undefined ? { textDepth: options.textDepth } : {}),
    ...(options.fontFamily !== undefined ? { fontFamily: options.fontFamily } : {}),
    ...(options.accentDecoration !== undefined ? { accentDecoration: options.accentDecoration } : {}),
    ...(options.subBadgeStyle !== undefined ? { subBadgeStyle: options.subBadgeStyle } : {}),
    ...(options.frameStyle !== undefined ? { frameStyle: options.frameStyle } : {}),
    ...(options.frameColor !== undefined ? { frameColor: options.frameColor } : {}),
    ...(options.theme !== undefined ? { theme: options.theme } : {}),
    ...(options.textMode !== undefined ? { textMode: options.textMode } : {}),
    ...(options.subBadge !== undefined ? { subBadge: options.subBadge } : {}),
    ...(options.quote !== undefined ? { quote: options.quote } : {}),
    ...(options.author !== undefined ? { author: options.author } : {}),
    ...(options.handle !== undefined ? { handle: options.handle } : {}),
    ...(options.badgeLabel !== undefined ? { badgeLabel: options.badgeLabel } : {}),
    ...(options.verified !== undefined ? { verified: options.verified } : {}),
    ...(options.scrimOpacity !== undefined ? { scrimOpacity: options.scrimOpacity } : {}),
    ...(options.scrimDirection !== undefined ? { scrimDirection: options.scrimDirection } : {}),
    ...(options.scrimColor !== undefined ? { scrimColor: options.scrimColor } : {}),
    ...(assetDataUri !== undefined ? { asset: assetDataUri } : {}),
    ...(options.remove ? { remove: true } : {}),
    ...(options.calloutStyle !== undefined ? { calloutStyle: options.calloutStyle } : {}),
    ...(options.color !== undefined ? { color: options.color } : {}),
    ...(options.x !== undefined ? { x: options.x } : {}),
    ...(options.y !== undefined ? { y: options.y } : {}),
    ...(options.width !== undefined ? { width: options.width } : {}),
    ...(options.height !== undefined ? { height: options.height } : {}),
    ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
    ...(options.tier !== undefined ? { tier: options.tier } : {}),
  };

  const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (payloadBytes > MAX_COMBINED_JSON_BYTES) {
    throw new CliError(
      `Edit payload (${(payloadBytes / (1024 * 1024)).toFixed(1)} MiB) exceeds the 8 MiB limit. Compress the asset before retrying.`,
      { code: 'PAYLOAD_TOO_LARGE', exitCode: EXIT_CODES.USAGE }
    );
  }

  const idempotencyKey = options.idempotencyKey?.trim() || randomUUID();

  if (!output.jsonMode) {
    output.info(`Applying surgical ${options.scope} edit to ${options.id}...`);
  }

  const res = await client.requestJson<SurgicalEditResponse>(
    `/api/thumbnails/${encodeURIComponent(options.id)}/surgical-edit`,
    {
      method: 'POST',
      body: payload,
      idempotencyKey,
      timeoutMs: GENERATE_TIMEOUT_MS,
    }
  );

  const { warnings: _rawServerWarnings, ...resRest } = res.data;
  const serverWarnings: string[] = [];
  if (Array.isArray(_rawServerWarnings)) {
    for (const w of _rawServerWarnings) {
      if (typeof w === 'string' && w.trim()) {
        serverWarnings.push(redactSecrets(w.trim()));
      }
    }
  }
  const warnings = [...serverWarnings];
  const data: SurgicalEditResponse & {
    idempotencyKey: string;
    localPath?: string;
    downloadError?: string;
  } = {
    ...resRest,
    ...(serverWarnings.length > 0 ? { warnings: serverWarnings } : {}),
    idempotencyKey,
  };

  if (resolvedOutPath) {
    const exportPath =
      typeof data.exportUrl === 'string' && data.exportUrl.startsWith('/')
        ? data.exportUrl
        : `/api/thumbnails/${encodeURIComponent(options.id)}/export`;
    try {
      const pngBuffer = await client.downloadPng(exportPath);
      await writeFileAtomic(resolvedOutPath, pngBuffer);
      data.localPath = resolvedOutPath;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      data.downloadError = msg;
      warnings.push(
        `Edit succeeded but PNG download failed: ${msg}. Retry export via: thumpiks export ${options.id} --out <file.png>`
      );
    }
  }

  output.emitSuccess('edit', data, {
    warnings,
    humanText: `Updated ${data.id} (scope: ${data.scope}, credits: ${data.creditsCharged})${data.localPath ? ` -> ${data.localPath}` : ''}`,
  });
  return EXIT_CODES.OK;
}
