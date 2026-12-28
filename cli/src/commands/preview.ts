import { EXIT_CODES } from '../constants.js';
import { preflightOutputPath, writeFileAtomic } from '../fs-atomic.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';

export interface PreviewOptions {
  id: string;
  outPath: string;
  feedMock: boolean;
  title?: string;
  duration?: string;
}

export async function runPreview(
  client: ThumPiksHttpClient,
  output: OutputWriter,
  options: PreviewOptions
): Promise<number> {
  const resolvedPath = await preflightOutputPath(options.outPath, 'file');
  const params = new URLSearchParams();
  if (options.title) params.set('title', options.title);
  if (options.duration) params.set('duration', options.duration);
  const qs = params.toString();
  const apiPath = `/api/thumbnails/${encodeURIComponent(options.id)}/feed-mock${qs ? `?${qs}` : ''}`;

  const pngBuffer = await client.downloadPng(apiPath);
  await writeFileAtomic(resolvedPath, pngBuffer);

  output.emitSuccess(
    'preview',
    {
      thumbnailId: options.id,
      feedMock: true,
      localPath: resolvedPath,
      bytes: pngBuffer.length,
    },
    {
      humanText: `Saved YouTube feed mock for ${options.id} (${pngBuffer.length} bytes) to ${resolvedPath}`,
    }
  );
  return EXIT_CODES.OK;
}
