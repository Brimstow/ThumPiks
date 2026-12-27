import { EXIT_CODES } from '../constants.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';

export async function runProjectsList(
  client: ThumPiksHttpClient,
  output: OutputWriter,
  options: { page?: number; limit?: number; search?: string }
): Promise<number> {
  const params = new URLSearchParams();
  if (options.page !== undefined) params.set('page', String(options.page));
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.search) params.set('search', options.search);
  const qs = params.toString();
  const path = qs ? `/api/projects?${qs}` : '/api/projects';
  const res = await client.requestJson<Record<string, unknown>>(path);
  output.emitSuccess('projects list', res.data);
  return EXIT_CODES.OK;
}

export async function runProjectsGet(
  client: ThumPiksHttpClient,
  output: OutputWriter,
  options: { id: string }
): Promise<number> {
  const res = await client.requestJson<Record<string, unknown>>(
    `/api/projects/${encodeURIComponent(options.id)}`
  );
  output.emitSuccess('projects get', res.data);
  return EXIT_CODES.OK;
}

export async function runProjectsCreate(
  client: ThumPiksHttpClient,
  output: OutputWriter,
  options: { name: string; description?: string; parentProjectId?: string }
): Promise<number> {
  const res = await client.requestJson<Record<string, unknown>>('/api/projects', {
    method: 'POST',
    body: {
      name: options.name,
      ...(options.description ? { description: options.description } : {}),
      ...(options.parentProjectId
        ? { parentProjectId: options.parentProjectId }
        : {}),
    },
  });
  output.emitSuccess('projects create', res.data);
  return EXIT_CODES.OK;
}
