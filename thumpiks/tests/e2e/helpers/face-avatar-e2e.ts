import fs from 'node:fs';
import path from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import {
  createSyntheticPngBuffer,
  mockBaseApiRoutes,
  seedEditorStorage,
  type MockBaseApiOptions,
  type MockSubscription,
} from './e2e-utils';

export type FramingPreset = '85mm_portrait' | '50mm_editorial' | '35mm_vlog';
export type TraitMode = 'auto' | 'keep' | 'remove';
export type PhotoPool = 'reference' | 'gallery';
export type ExpressionPackTier = 'standard' | 'pro';
export type PostGenPassType =
  | 'pore_restore'
  | 'relight'
  | 'glare_fix'
  | 'expression_swap';

export interface FaceAvatarPhotoRecord {
  id: string;
  avatarId: string;
  sourceType:
    | 'upload'
    | 'user_asset'
    | 'brand_photo'
    | 'youtube_import'
    | 'clipboard'
    | 'webcam'
    | 'expression_pack'
    | 'photo_variant';
  sourceAssetRefId?: string | null;
  rawUrl: string;
  bakedUrl?: string | null;
  angle: 'front' | 'three_quarter_left' | 'three_quarter_right' | 'profile';
  expression:
    | 'neutral'
    | 'confident'
    | 'excited'
    | 'shocked'
    | 'skeptical'
    | 'serious'
    | 'frustrated'
    | 'custom';
  qualityScore?: number | null;
  isPrimary: boolean;
  sortOrder: number;
  pool?: PhotoPool;
  isActiveReference?: boolean;
  customLabel?: string | null;
  modelLabel?: string | null;
  createdAt: string;
}

export interface FaceAvatarRecord {
  id: string;
  userId: string;
  name: string;
  isDefault: boolean;
  framingPreset: FramingPreset;
  preserveTraitsJson: Record<string, boolean | TraitMode | undefined>;
  bakedRecipeJson: Record<string, unknown>;
  postGenRecipeJson?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  photos: FaceAvatarPhotoRecord[];
}

export interface ExpressionPackSlot {
  expression: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  photoId?: string | null;
  error?: string | null;
  customLabel?: string | null;
}

export interface ExpressionPackJobRecord {
  id: string;
  avatarId: string;
  status: 'queued' | 'processing' | 'completed' | 'partial' | 'failed';
  slots: ExpressionPackSlot[];
  creditsReserved: number;
  creditsRefunded: number;
  createdAt: string;
  updatedAt: string;
}

export interface PostGenPolishJobRecord {
  id: string;
  avatarId: string | null;
  passType: PostGenPassType;
  tier: ExpressionPackTier;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  modelLabel: string | null;
  resultUrl: string | null;
  resultWidth: number | null;
  resultHeight: number | null;
  creditsReserved: number;
  creditsRefunded: number;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export const FIXTURE_ORIGIN = 'https://e2e-assets.local';
export const FIXTURES_DIR = path.resolve(__dirname, '../fixtures');

export function makeFixtureUrl(filename: string): string {
  return `${FIXTURE_ORIGIN}/fixtures/${filename}`;
}

export function getFixturePath(
  filename: 'face-single.jpg' | 'face-two-people.jpg'
): string {
  return path.join(FIXTURES_DIR, filename);
}

export function loadFixtureBuffer(
  filename: 'face-single.jpg' | 'face-two-people.jpg'
): Buffer {
  return fs.readFileSync(getFixturePath(filename));
}

export async function createTransparentCutoutPngBuffer(
  width = 512,
  height = 512
): Promise<Buffer> {
  const face = await sharp(loadFixtureBuffer('face-single.jpg'))
    .resize(Math.round(width * 0.6), Math.round(height * 0.6), { fit: 'cover' })
    .ensureAlpha()
    .toBuffer();
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: face, gravity: 'centre' }])
    .png()
    .toBuffer();
}

export function createSeededPhoto(
  overrides: Partial<FaceAvatarPhotoRecord> = {}
): FaceAvatarPhotoRecord {
  return {
    id: overrides.id ?? 'photo-1',
    avatarId: overrides.avatarId ?? 'av-1',
    sourceType: overrides.sourceType ?? 'upload',
    rawUrl: overrides.rawUrl ?? makeFixtureUrl('face-single.jpg'),
    bakedUrl: overrides.bakedUrl ?? null,
    angle: overrides.angle ?? 'front',
    expression: overrides.expression ?? 'neutral',
    qualityScore: overrides.qualityScore ?? 92,
    isPrimary: overrides.isPrimary ?? true,
    sortOrder: overrides.sortOrder ?? 0,
    pool: overrides.pool ?? 'reference',
    isActiveReference: overrides.isActiveReference ?? true,
    customLabel: overrides.customLabel ?? null,
    modelLabel: overrides.modelLabel ?? null,
    createdAt: overrides.createdAt ?? '2027-01-01T00:00:00.000Z',
  };
}

export function createSeededAvatar(
  overrides: Partial<FaceAvatarRecord> = {}
): FaceAvatarRecord {
  const id = overrides.id ?? 'av-1';
  const photos =
    overrides.photos ?? [createSeededPhoto({ id: `${id}-p1`, avatarId: id })];
  return {
    id,
    userId: overrides.userId ?? 'e2e-user-1',
    name: overrides.name ?? 'Kells',
    isDefault: overrides.isDefault ?? true,
    framingPreset: overrides.framingPreset ?? '85mm_portrait',
    preserveTraitsJson: overrides.preserveTraitsJson ?? {},
    bakedRecipeJson: overrides.bakedRecipeJson ?? {},
    postGenRecipeJson: overrides.postGenRecipeJson ?? {},
    createdAt: overrides.createdAt ?? '2027-01-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2027-01-01T00:00:00.000Z',
    photos,
  };
}

export interface FaceAvatarMockState {
  avatars: FaceAvatarRecord[];
  expressionPollIndex: Map<string, number>;
  polishPollIndex: Map<string, number>;
  bakeRequests: Array<{
    avatarId: string;
    photoId: string;
    contentType: string;
    bytes: number;
  }>;
  patchRequests: Array<{ avatarId: string; body: Record<string, unknown> }>;
  photoPatchRequests: Array<{
    avatarId: string;
    photoId: string;
    body: Record<string, unknown>;
  }>;
  variantRequests: Array<{
    avatarId: string;
    photoId: string;
    idempotencyKey?: string;
    body: Record<string, unknown>;
  }>;
  expressionStartRequests: Array<{
    avatarId: string;
    idempotencyKey?: string;
    body: Record<string, unknown>;
  }>;
  polishStartRequests: Array<{
    idempotencyKey?: string;
    body: Record<string, unknown>;
  }>;
  failNextRecipePatch?: { status: number; error: string };
  failNextVariantPost?: { status: number; error: string };
  failNextPolishPollCount: number;
  failExpressionUpgrade?: boolean;
  expressionJobSequence?: ExpressionPackJobRecord[];
  polishJobSequence?: PostGenPolishJobRecord[];
  holdPolishAtIndex?: number;
  onPolishPoll?: (pollNumber: number) => void;
}

export async function setupFaceAvatarMocks(
  page: Page,
  options: {
    initialAvatars?: FaceAvatarRecord[];
    subscription?: MockSubscription;
    extraFixtures?: Record<string, { buffer: Buffer; contentType: string }>;
    customHandler?: MockBaseApiOptions['customHandler'];
  } = {}
): Promise<FaceAvatarMockState> {
  const singleBuf = loadFixtureBuffer('face-single.jpg');
  const twoPeopleBuf = loadFixtureBuffer('face-two-people.jpg');
  const warmBgBuf = await createSyntheticPngBuffer(960, 540, {
    r: 225,
    g: 165,
    b: 120,
  });

  const fixtures = new Map<string, { buffer: Buffer; contentType: string }>([
    ['face-single.jpg', { buffer: singleBuf, contentType: 'image/jpeg' }],
    ['face-two-people.jpg', { buffer: twoPeopleBuf, contentType: 'image/jpeg' }],
    ['no-face-warm.png', { buffer: warmBgBuf, contentType: 'image/png' }],
    ['baked-out.jpg', { buffer: singleBuf, contentType: 'image/jpeg' }],
    ['polished-out.jpg', { buffer: singleBuf, contentType: 'image/jpeg' }],
    ['variant-out.jpg', { buffer: singleBuf, contentType: 'image/jpeg' }],
    ['expr-shocked.jpg', { buffer: singleBuf, contentType: 'image/jpeg' }],
  ]);
  for (const [name, entry] of Object.entries(options.extraFixtures ?? {})) {
    fixtures.set(name, entry);
  }

  await page.route(`${FIXTURE_ORIGIN}/fixtures/**`, async (route) => {
    const filename = path.basename(new URL(route.request().url()).pathname);
    const asset = fixtures.get(filename);
    if (!asset) {
      await route.fulfill({ status: 404, body: 'Fixture not found' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: asset.contentType,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      },
      body: asset.buffer,
    });
  });

  const state: FaceAvatarMockState = {
    avatars: (options.initialAvatars ?? [createSeededAvatar()]).map((a) => ({
      ...a,
      photos: a.photos.map((p) => ({ ...p })),
    })),
    expressionPollIndex: new Map(),
    polishPollIndex: new Map(),
    bakeRequests: [],
    patchRequests: [],
    photoPatchRequests: [],
    variantRequests: [],
    expressionStartRequests: [],
    polishStartRequests: [],
    failNextPolishPollCount: 0,
  };

  let nextId = 100;

  await mockBaseApiRoutes(page, {
    authenticated: true,
    subscription: options.subscription,
    customHandler: async (url, method, route) => {
      if (options.customHandler) {
        const handled = await options.customHandler(url, method, route);
        if (handled) return true;
      }

      const parsed = new URL(url);
      const pathname = parsed.pathname;

      // Override /api/thumbnails/ai/models so fetchExpressionPackPricing reads tiers.generate
      if (pathname === '/api/thumbnails/ai/models' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            configured: true,
            tieredToolIds: ['generate', 'upscale', 'generate-text'],
            tiers: {
              generate: {
                toolId: 'generate',
                defaultTierId: 'pro',
                tiers: [
                  {
                    id: 'standard',
                    label: 'Standard',
                    modelLabel: 'Seedream 5.5',
                    credits: 10,
                  },
                  {
                    id: 'pro',
                    label: 'Pro',
                    modelLabel: 'Nano Banana 3',
                    credits: 20,
                    isDefault: true,
                  },
                ],
              },
              upscale: {
                toolId: 'upscale',
                defaultTierId: 'standard',
                tiers: [
                  { id: 'standard', label: 'Standard', credits: 8, isDefault: true },
                ],
              },
              'generate-text': {
                toolId: 'generate-text',
                defaultTierId: 'flash',
                tiers: [
                  { id: 'flash', label: 'Flash', credits: 1 },
                  { id: 'pro', label: 'Pro', credits: 4 },
                ],
              },
            },
            flatTools: {},
          }),
        });
        return true;
      }

      // Mock POST /api/user-assets so QuickEditUpload transitions cleanly to QuickEditResult
      if (pathname === '/api/user-assets' && method === 'POST') {
        let body: Record<string, unknown> = {};
        try {
          const parsedBody = route.request().postDataJSON();
          if (parsedBody && typeof parsedBody === 'object') {
            body = parsedBody as Record<string, unknown>;
          }
        } catch {
          body = {};
        }
        const imageData =
          typeof body.imageData === 'string' && body.imageData.startsWith('data:')
            ? body.imageData
            : makeFixtureUrl('face-single.jpg');
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            asset: {
              id: `ua-e2e-${nextId++}`,
              userId: 'e2e-user-1',
              type: String(body.type ?? 'other'),
              name: String(body.name ?? 'fixture.jpg'),
              url: imageData,
              createdAt: new Date().toISOString(),
            },
            warnings: [],
          }),
        });
        return true;
      }

      if (!pathname.startsWith('/api/face-avatars')) {
        return false;
      }

      const req = route.request();
      const headers = req.headers();
      const idempotencyKey = headers['idempotency-key'];
      const jsonBody = (): Record<string, unknown> => {
        try {
          const parsedBody = req.postDataJSON();
          return parsedBody && typeof parsedBody === 'object'
            ? (parsedBody as Record<string, unknown>)
            : {};
        } catch {
          return {};
        }
      };

      // --- Post-gen polish routes MUST match before /:id ---
      if (pathname === '/api/face-avatars/postgen-polish' && method === 'POST') {
        const body = jsonBody();
        state.polishStartRequests.push({ idempotencyKey, body });
        const seq = state.polishJobSequence;
        const job: PostGenPolishJobRecord = seq?.[0] ?? {
          id: `pj-${nextId++}`,
          avatarId: (body.avatarId as string) ?? null,
          passType: (body.passType as PostGenPassType) ?? 'pore_restore',
          tier: (body.tier as ExpressionPackTier) ?? 'pro',
          status: 'queued',
          modelLabel: body.tier === 'standard' ? 'Seedream 5.5' : 'Nano Banana 3',
          resultUrl: null,
          resultWidth: null,
          resultHeight: null,
          creditsReserved: body.tier === 'standard' ? 10 : 20,
          creditsRefunded: 0,
          errorMessage: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        state.polishPollIndex.set(job.id, 0);
        await route.fulfill({
          status: 202,
          contentType: 'application/json',
          body: JSON.stringify({ job }),
        });
        return true;
      }

      const polishGetMatch = pathname.match(
        /^\/api\/face-avatars\/postgen-polish\/([^/]+)$/
      );
      if (polishGetMatch && method === 'GET') {
        const jobId = decodeURIComponent(polishGetMatch[1]);
        const currentCount = (state.polishPollIndex.get(jobId) ?? 0) + 1;
        state.polishPollIndex.set(jobId, currentCount);
        state.onPolishPoll?.(currentCount);

        if (state.failNextPolishPollCount > 0) {
          state.failNextPolishPollCount -= 1;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Temporary polling error' }),
          });
          return true;
        }

        const seq = state.polishJobSequence ?? [];
        if (seq.length === 0) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              job: {
                id: jobId,
                avatarId: null,
                passType: 'pore_restore',
                tier: 'pro',
                status: 'completed',
                modelLabel: 'Nano Banana 3',
                resultUrl: makeFixtureUrl('polished-out.jpg'),
                resultWidth: 512,
                resultHeight: 512,
                creditsReserved: 20,
                creditsRefunded: 0,
                errorMessage: null,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            }),
          });
          return true;
        }
        const effectiveIdx =
          state.holdPolishAtIndex !== undefined
            ? Math.min(currentCount, state.holdPolishAtIndex)
            : Math.min(currentCount, seq.length - 1);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ job: seq[effectiveIdx] }),
        });
        return true;
      }

      // --- List & Create ---
      if (pathname === '/api/face-avatars' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ avatars: state.avatars }),
        });
        return true;
      }

      if (pathname === '/api/face-avatars' && method === 'POST') {
        const body = jsonBody();
        const created = createSeededAvatar({
          id: `av-${nextId++}`,
          name: String(body.name ?? 'New Avatar'),
          isDefault: Boolean(body.isDefault ?? state.avatars.length === 0),
          framingPreset: (body.framingPreset as FramingPreset) ?? '85mm_portrait',
          photos: [],
        });
        state.avatars.push(created);
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({ avatar: created }),
        });
        return true;
      }

      // --- Avatar item routes ---
      const avatarMatch = pathname.match(/^\/api\/face-avatars\/([^/]+)$/);
      if (avatarMatch) {
        const avatarId = decodeURIComponent(avatarMatch[1]);
        const idx = state.avatars.findIndex((a) => a.id === avatarId);
        if (idx === -1) {
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Avatar not found' }),
          });
          return true;
        }
        if (method === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ avatar: state.avatars[idx] }),
          });
          return true;
        }
        if (method === 'PATCH') {
          const body = jsonBody();
          state.patchRequests.push({ avatarId, body });
          if (state.failNextRecipePatch && 'bakedRecipeJson' in body) {
            const fail = state.failNextRecipePatch;
            state.failNextRecipePatch = undefined;
            await route.fulfill({
              status: fail.status,
              contentType: 'application/json',
              body: JSON.stringify({ error: fail.error }),
            });
            return true;
          }
          state.avatars[idx] = {
            ...state.avatars[idx],
            ...body,
            updatedAt: new Date().toISOString(),
          } as FaceAvatarRecord;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ avatar: state.avatars[idx] }),
          });
          return true;
        }
        if (method === 'DELETE') {
          state.avatars.splice(idx, 1);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ deleted: true }),
          });
          return true;
        }
      }

      // --- Photo bake ---
      const bakeMatch = pathname.match(
        /^\/api\/face-avatars\/([^/]+)\/photos\/([^/]+)\/bake$/
      );
      if (bakeMatch && method === 'POST') {
        const avatarId = decodeURIComponent(bakeMatch[1]);
        const photoId = decodeURIComponent(bakeMatch[2]);
        const buf = req.postDataBuffer() ?? Buffer.alloc(0);
        const contentType = headers['content-type'] ?? '';
        state.bakeRequests.push({
          avatarId,
          photoId,
          contentType,
          bytes: buf.length,
        });
        const avatar = state.avatars.find((a) => a.id === avatarId);
        const photo = avatar?.photos.find((p) => p.id === photoId);
        if (!photo) {
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Photo not found' }),
          });
          return true;
        }
        photo.bakedUrl = makeFixtureUrl('baked-out.jpg');
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ photo }),
        });
        return true;
      }

      // --- Photo variant ---
      const variantMatch = pathname.match(
        /^\/api\/face-avatars\/([^/]+)\/photos\/([^/]+)\/variants$/
      );
      if (variantMatch && method === 'POST') {
        const avatarId = decodeURIComponent(variantMatch[1]);
        const photoId = decodeURIComponent(variantMatch[2]);
        const body = jsonBody();
        state.variantRequests.push({ avatarId, photoId, idempotencyKey, body });
        if (state.failNextVariantPost) {
          const fail = state.failNextVariantPost;
          state.failNextVariantPost = undefined;
          await route.fulfill({
            status: fail.status,
            contentType: 'application/json',
            body: JSON.stringify({ error: fail.error }),
          });
          return true;
        }
        const job: ExpressionPackJobRecord = {
          id: `vj-${nextId++}`,
          avatarId,
          status: 'queued',
          slots: [
            {
              expression: 'custom',
              status: 'pending',
              customLabel: String(body.customLabel ?? 'Copper Hair'),
            },
          ],
          creditsReserved: body.tier === 'standard' ? 10 : 20,
          creditsRefunded: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        state.expressionPollIndex.set(job.id, 0);
        await route.fulfill({
          status: 202,
          contentType: 'application/json',
          body: JSON.stringify({ job }),
        });
        return true;
      }

      // --- Photo PATCH ---
      const photoMatch = pathname.match(
        /^\/api\/face-avatars\/([^/]+)\/photos\/([^/]+)$/
      );
      if (photoMatch && method === 'PATCH') {
        const avatarId = decodeURIComponent(photoMatch[1]);
        const photoId = decodeURIComponent(photoMatch[2]);
        const body = jsonBody();
        state.photoPatchRequests.push({ avatarId, photoId, body });
        const avatar = state.avatars.find((a) => a.id === avatarId);
        const photo = avatar?.photos.find((p) => p.id === photoId);
        if (!photo) {
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Photo not found' }),
          });
          return true;
        }
        Object.assign(photo, body);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ photo }),
        });
        return true;
      }

      // --- Expression pack start ---
      const exprStartMatch = pathname.match(
        /^\/api\/face-avatars\/([^/]+)\/expression-pack$/
      );
      if (exprStartMatch && method === 'POST') {
        const avatarId = decodeURIComponent(exprStartMatch[1]);
        const body = jsonBody();
        state.expressionStartRequests.push({ avatarId, idempotencyKey, body });
        if (state.failExpressionUpgrade) {
          await route.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({
              error: 'Upgrade required for Expression Studio',
              code: 'EXPRESSION_PACK_UPGRADE_REQUIRED',
            }),
          });
          return true;
        }
        const job: ExpressionPackJobRecord = state.expressionJobSequence?.[0] ?? {
          id: `ej-${nextId++}`,
          avatarId,
          status: 'queued',
          slots: [
            { expression: 'shocked', status: 'pending' },
            { expression: 'excited', status: 'pending' },
          ],
          creditsReserved: 40,
          creditsRefunded: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        state.expressionPollIndex.set(job.id, 0);
        await route.fulfill({
          status: 202,
          contentType: 'application/json',
          body: JSON.stringify({ job }),
        });
        return true;
      }

      // --- Expression pack poll ---
      const exprPollMatch = pathname.match(
        /^\/api\/face-avatars\/([^/]+)\/expression-pack\/([^/]+)$/
      );
      if (exprPollMatch && method === 'GET') {
        const avatarId = decodeURIComponent(exprPollMatch[1]);
        const jobId = decodeURIComponent(exprPollMatch[2]);
        const count = (state.expressionPollIndex.get(jobId) ?? 0) + 1;
        state.expressionPollIndex.set(jobId, count);
        const seq = state.expressionJobSequence ?? [];
        const avatar = state.avatars.find((a) => a.id === avatarId);
        if (seq.length > 0) {
          const job = seq[Math.min(count, seq.length - 1)];
          // Add synthetic gallery photo when completed slot carries photoId
          if (avatar) {
            for (const slot of job.slots) {
              if (
                slot.status === 'completed' &&
                slot.photoId &&
                !avatar.photos.some((p) => p.id === slot.photoId)
              ) {
                avatar.photos.push(
                  createSeededPhoto({
                    id: slot.photoId,
                    avatarId,
                    sourceType: 'expression_pack',
                    rawUrl: makeFixtureUrl('expr-shocked.jpg'),
                    expression: (slot.expression as FaceAvatarPhotoRecord['expression']) ?? 'shocked',
                    isPrimary: false,
                    pool: 'gallery',
                    isActiveReference: false,
                    sortOrder: avatar.photos.length,
                  })
                );
              }
            }
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ job }),
          });
          return true;
        }
        // Default quick completion (e.g. for photo variant jobs)
        if (avatar && !avatar.photos.some((p) => p.id === `var-photo-${jobId}`)) {
          avatar.photos.push(
            createSeededPhoto({
              id: `var-photo-${jobId}`,
              avatarId,
              sourceType: 'photo_variant',
              rawUrl: makeFixtureUrl('variant-out.jpg'),
              expression: 'neutral',
              customLabel: 'Copper Hair',
              isPrimary: false,
              pool: 'reference',
              isActiveReference: true,
              sortOrder: avatar.photos.length,
            })
          );
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            job: {
              id: jobId,
              avatarId,
              status: 'completed',
              slots: [
                {
                  expression: 'custom',
                  status: 'completed',
                  photoId: `var-photo-${jobId}`,
                  customLabel: 'Copper Hair',
                },
              ],
              creditsReserved: 10,
              creditsRefunded: 0,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          }),
        });
        return true;
      }

      await route.fulfill({
        status: 501,
        contentType: 'application/json',
        body: JSON.stringify({
          error: `Unmocked face-avatar route: ${method} ${pathname}`,
        }),
      });
      return true;
    },
  });

  return state;
}

export async function assertWebGL2Available(page: Page): Promise<void> {
  const ok = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2'));
  });
  expect(
    ok,
    'Headless Chromium must expose WebGL2 (check SwiftShader ANGLE launch args)'
  ).toBe(true);
}

export async function waitForRafTicks(page: Page, ticks = 3): Promise<void> {
  await page.evaluate(
    (count) =>
      new Promise<void>((resolve) => {
        let remaining = count;
        const step = () => {
          remaining -= 1;
          if (remaining <= 0) {
            resolve();
          } else {
            requestAnimationFrame(step);
          }
        };
        requestAnimationFrame(step);
      }),
    ticks
  );
}

export async function waitForBeautyCanvasReady(
  page: Page,
  canvas: Locator,
  timeoutMs = 30_000
): Promise<void> {
  await expect(
    page.getByText('Loading full-resolution portrait...')
  ).toBeHidden({ timeout: timeoutMs });
  await expect(
    page.getByText('Mapping facial landmarks locally (never uploaded)...')
  ).toBeHidden({ timeout: timeoutMs });
  await expect(canvas).toBeVisible({ timeout: timeoutMs });
  const box = await canvas.boundingBox();
  expect(box && box.width > 50 && box.height > 50).toBe(true);
  await waitForRafTicks(page, 3);
}

export interface RegionDeltaResult {
  meanDeltaRgb: number;
  maxChannelDelta: number;
  changedPixelRatio: number;
}

export async function measureCanvasRegionDelta(
  beforePng: Buffer,
  afterPng: Buffer,
  region: { xPct: number; yPct: number; wPct: number; hPct: number } = {
    xPct: 0,
    yPct: 0,
    wPct: 1,
    hPct: 1,
  }
): Promise<RegionDeltaResult> {
  const imgA = await sharp(beforePng).ensureAlpha().raw().toBuffer({
    resolveWithObject: true,
  });
  const imgB = await sharp(afterPng)
    .resize(imgA.info.width, imgA.info.height, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = imgA.info.width;
  const height = imgA.info.height;
  const x0 = Math.max(0, Math.floor(width * region.xPct));
  const y0 = Math.max(0, Math.floor(height * region.yPct));
  const x1 = Math.min(width, Math.ceil(width * (region.xPct + region.wPct)));
  const y1 = Math.min(height, Math.ceil(height * (region.yPct + region.hPct)));

  let totalDelta = 0;
  let maxChannelDelta = 0;
  let changedPixels = 0;
  let pixels = 0;

  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * width + x) * 4;
      const dr = Math.abs(imgA.data[idx] - imgB.data[idx]);
      const dg = Math.abs(imgA.data[idx + 1] - imgB.data[idx + 1]);
      const db = Math.abs(imgA.data[idx + 2] - imgB.data[idx + 2]);
      const pxMean = (dr + dg + db) / 3;
      totalDelta += pxMean;
      maxChannelDelta = Math.max(maxChannelDelta, dr, dg, db);
      if (pxMean > 2) changedPixels += 1;
      pixels += 1;
    }
  }

  return {
    meanDeltaRgb: pixels > 0 ? totalDelta / pixels : 0,
    maxChannelDelta,
    changedPixelRatio: pixels > 0 ? changedPixels / pixels : 0,
  };
}

export async function assertSolidNonBlankPng(png: Buffer): Promise<void> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({
    resolveWithObject: true,
  });
  let sumAlpha = 0;
  let minLum = 255;
  let maxLum = 0;
  const totalPixels = info.width * info.height;
  const step = Math.max(1, Math.floor(totalPixels / 4000));
  for (let i = 0; i < totalPixels; i += step) {
    const idx = i * 4;
    const lum = (data[idx] + data[idx + 1] + data[idx + 2]) / 3;
    sumAlpha += data[idx + 3];
    if (lum < minLum) minLum = lum;
    if (lum > maxLum) maxLum = lum;
  }
  expect(sumAlpha, 'Canvas screenshot must not be transparent').toBeGreaterThan(0);
  expect(
    maxLum - minLum,
    'Canvas screenshot must have real tonal range (not solid blank)'
  ).toBeGreaterThan(15);
}

export async function openQuickEditWithFixture(
  page: Page,
  input: string | { name: string; mimeType: string; buffer: Buffer }
): Promise<void> {
  await page.goto('/dashboard/quick-edit', { waitUntil: 'domcontentloaded' });
  await expect(
    page.getByRole('heading', { name: 'Upload Image' })
  ).toBeVisible({ timeout: 15_000 });
  await page.getByRole('heading', { name: 'Upload Image' }).click();
  const fileInput = page.locator('input[type="file"]').first();
  await fileInput.setInputFiles(input);
  await expect(
    page.getByRole('button', { name: 'Face Polish' })
  ).toBeVisible({ timeout: 15_000 });
}

export async function seedStudioWithImageLayer(
  page: Page,
  imageUrl: string,
  width = 1280,
  height = 720
): Promise<void> {
  await seedEditorStorage(page, {
    railMode: 'adaptive',
    clearSession: true,
    editorState: {
      state: {
        documentId: 'e2e-face-polish-studio',
        canvasWidth: 1280,
        canvasHeight: 720,
        zoom: 1,
        panX: 0,
        panY: 0,
        selectedLayerIds: ['layer-img-1'],
        layers: [
          {
            id: 'layer-img-1',
            name: 'Hero Portrait',
            type: 'image',
            visible: true,
            locked: false,
            opacity: 1,
            zIndex: 0,
            transform: {
              x: 0,
              y: 0,
              width,
              height,
              rotation: 0,
              scaleX: 1,
              scaleY: 1,
            },
            data: {
              src: imageUrl,
              originalSrc: imageUrl,
              naturalWidth: width,
              naturalHeight: height,
            },
          },
        ],
      },
      version: 0,
    },
  });
}
