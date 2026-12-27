import { EXIT_CODES } from '../constants.js';
import { CliError } from '../errors.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';

export async function runEditorCommand(
  client: ThumPiksHttpClient,
  output: OutputWriter,
  options: { prompt: string; contextJson: string }
): Promise<number> {
  let canvasContext: unknown;
  try {
    canvasContext = JSON.parse(options.contextJson);
  } catch {
    throw new CliError('--context must be valid JSON.', {
      code: 'INVALID_ARGUMENTS',
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (
    !canvasContext ||
    typeof canvasContext !== 'object' ||
    Array.isArray(canvasContext)
  ) {
    throw new CliError('--context must be a JSON object.', {
      code: 'INVALID_ARGUMENTS',
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const res = await client.requestJson<Record<string, unknown>>(
    '/api/editor-command',
    {
      method: 'POST',
      body: {
        prompt: options.prompt,
        canvasContext,
      },
    }
  );

  output.emitSuccess('editor-command', res.data);
  return EXIT_CODES.OK;
}
