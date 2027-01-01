import { EXIT_CODES } from '../constants.js';
import { CliError } from '../errors.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';
import { isPlainRecord, sanitizeTerminalText } from '../sanitize.js';

export { sanitizeTerminalText };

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
