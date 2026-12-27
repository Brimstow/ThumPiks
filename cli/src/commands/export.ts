import { EXIT_CODES } from '../constants.js';
import { preflightOutputPath, writeFileAtomic } from '../fs-atomic.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';

export async function runExport(
  client: ThumPiksHttpClient,
  output: OutputWriter,
  options: { id: string; outPath: string; width?: number; height?: number }
): Promise<number> {
  const resolvedPath = await preflightOutputPath(options.outPath, 'file');
  const params = new URLSearchParams();
  if (options.width !== undefined) params.set('width', String(options.width));
  if (options.height !== undefined) params.set('height', String(options.height));
  const qs = params.toString();
  const apiPath = `/api/thumbnails/${encodeURIComponent(options.id)}/export${qs ? `?${qs}` : ''}`;

  const pngBuffer = await client.downloadPng(apiPath);
  await writeFileAtomic(resolvedPath, pngBuffer);

  output.emitSuccess(
    'export',
    {
      thumbnailId: options.id,
      localPath: resolvedPath,
      bytes: pngBuffer.length,
    },
    {
      humanText: `Exported ${options.id} (${pngBuffer.length} bytes) to ${resolvedPath}`,
    }
  );
  return EXIT_CODES.OK;
}
