import { EXIT_CODES } from '../constants.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';

export async function runBrandKitsList(
  client: ThumPiksHttpClient,
  output: OutputWriter
): Promise<number> {
  const res = await client.requestJson<Record<string, unknown>>('/api/brand-kit');
  output.emitSuccess('brand-kits list', res.data);
  return EXIT_CODES.OK;
}
