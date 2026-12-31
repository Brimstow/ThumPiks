import { EXIT_CODES } from '../constants.js';
import { CliError } from '../errors.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';

export const VALID_ASSET_TYPES = ['face', 'background', 'logo', 'other'] as const;
export type CliAssetType = (typeof VALID_ASSET_TYPES)[number];

export interface AssetsListOptions {
  type?: CliAssetType;
}

export interface UserAssetRow {
  id: string;
  type: string;
  name?: string | null;
  url?: string;
  width?: number | null;
  height?: number | null;
  sizeBytes?: number | null;
  createdAt?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strips ANSI CSI/OSC/DCS/ESC escape sequences and C0/C1 control characters,
 * collapsing linebreaks, tabs, and repeated whitespace to single spaces.
 */
export function sanitizeTerminalText(value: string): string {
  return value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u009d[^\u0007\u009c]*(?:\u0007|\u009c)/g, '')
    .replace(/\u001b[PX^_][^\u001b]*\u001b\\/g, '')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseUserAssetRow(row: unknown): UserAssetRow {
  if (
    !isPlainRecord(row) ||
    typeof row.id !== 'string' ||
    row.id.trim().length === 0 ||
    typeof row.type !== 'string' ||
    row.type.trim().length === 0
  ) {
    throw new CliError(
      'Malformed asset entry in GET /api/user-assets response.',
      {
        code: 'INVALID_RESPONSE',
        exitCode: EXIT_CODES.ERROR,
      }
    );
  }

  return row as unknown as UserAssetRow;
}

function parseAssetsListResponse(data: unknown): UserAssetRow[] {
  if (!isPlainRecord(data) || !Array.isArray(data.assets)) {
    throw new CliError(
      'Malformed response from GET /api/user-assets: expected an object with an assets array.',
      {
        code: 'INVALID_RESPONSE',
        exitCode: EXIT_CODES.ERROR,
      }
    );
  }

  return data.assets.map(parseUserAssetRow);
}

function formatAssetRow(asset: UserAssetRow): string {
  const safeId = sanitizeTerminalText(asset.id);
  const safeType = sanitizeTerminalText(asset.type);
  const rawName = typeof asset.name === 'string' ? sanitizeTerminalText(asset.name) : '';
  const displayName = rawName.length > 0 ? rawName : '(untitled)';
  const dims =
    typeof asset.width === 'number' &&
    typeof asset.height === 'number' &&
    Number.isFinite(asset.width) &&
    Number.isFinite(asset.height) &&
    asset.width > 0 &&
    asset.height > 0
      ? ` (${asset.width}x${asset.height})`
      : '';
  return `${safeId}  [${safeType}]  ${displayName}${dims}`;
}

export async function runAssetsList(
  client: ThumPiksHttpClient,
  output: OutputWriter,
  options: AssetsListOptions
): Promise<number> {
  const query = options.type ? `?type=${encodeURIComponent(options.type)}` : '';
  const res = await client.requestJson<unknown>(`/api/user-assets${query}`, {
    method: 'GET',
  });
  const assets = parseAssetsListResponse(res.data);

  if (output.jsonMode) {
    output.emitSuccess('assets list', { assets, count: assets.length });
    return EXIT_CODES.OK;
  }

  const humanText =
    assets.length === 0
      ? 'No saved assets found.'
      : assets.map(formatAssetRow).join('\n');

  output.emitSuccess(
    'assets list',
    { assets, count: assets.length },
    { humanText }
  );
  return EXIT_CODES.OK;
}
