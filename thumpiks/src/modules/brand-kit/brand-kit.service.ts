import { PrismaClient, Prisma } from '@prisma/client';
import { getPrisma } from '../../utils/prisma-factory';
import { getCloudinaryProvider } from '../storage/cloudinary.provider';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../../utils/logger';
import { sanitizeSvg } from '../../utils/svg-sanitizer.util';
import {
  safeFetchExternalUrl,
  SafeUrlError,
} from '../../utils/safe-fetch.util';
import { validateBrandAssetBuffer } from '../../utils/image-validation.util';
import {
  MAX_CUSTOM_TEXTURES_PER_USER,
  TEXT_TEXTURE_BRAND_GRAPHIC_TYPE,
} from '../thumbnail/text-texture.util';
import { MAX_CUSTOM_FONTS_PER_USER } from '../thumbnail/custom-font-sfnt.util';

export const ALLOWED_LEGACY_GRAPHIC_TYPES = new Set([
  'overlay',
  'shape',
  'pattern',
  'sticker',
  'badge',
  'decorative',
  'custom',
]);

export const CUSTOM_UPLOAD_FONT_ROLE = 'custom-upload';
export const ALLOWED_LEGACY_FONT_ROLES = new Set([
  'heading',
  'subheading',
  'body',
  'custom',
]);

const RASTER_ALLOWED_FORMATS = [
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'avif',
  'ico',
];
const LOGO_ALLOWED_FORMATS = [...RASTER_ALLOWED_FORMATS, 'svg'];

const defaultPrisma = getPrisma();

// ============================================
// TYPES (matching frontend types.ts)
// ============================================

export interface FontWeight {
  weight: number;
  label: string;
  style: 'normal' | 'italic';
}

export interface BrandKitFont {
  weights: FontWeight[];
  [key: string]: unknown;
}

export interface BrandKitBrandVoice {
  keywords: string[];
  dos: string[];
  donts: string[];
  [key: string]: unknown;
}

export interface BrandKitPhoto {
  tags: string[];
  [key: string]: unknown;
}

export interface BrandKitStyle {
  fontPairing: { heading: string; body: string };
  colorScheme: string[];
  [key: string]: unknown;
}

export interface BrandKitState {
  logos: Record<string, unknown>[];
  colorPalettes: Record<string, unknown>[];
  fonts: BrandKitFont[];
  brandVoice: BrandKitBrandVoice | null;
  photos: BrandKitPhoto[];
  graphics: Record<string, unknown>[];
  icons: Record<string, unknown>[];
  styles: BrandKitStyle[];
  customCategories: Record<string, unknown>[];
}

// ============================================
// SERVICE
// ============================================

export class BrandKitService {
  private prisma: PrismaClient;

  constructor(prisma?: PrismaClient) {
    this.prisma = prisma || defaultPrisma;
  }

  // ── GET FULL BRAND KIT ────────────────────────────────────────────────

  async getBrandKit(userId: string): Promise<BrandKitState> {
    const [
      logos,
      colorPalettes,
      fonts,
      brandVoice,
      photos,
      graphics,
      icons,
      styles,
      customCategories,
    ] = await Promise.all([
      this.prisma.brandLogo.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.brandColorPalette.findMany({
        where: { userId },
        include: { colors: true },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.brandFont.findMany({
        where: {
          userId,
          role: { not: CUSTOM_UPLOAD_FONT_ROLE },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.brandVoice.findUnique({
        where: { userId },
      }),
      this.prisma.brandPhoto.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.brandGraphic.findMany({
        where: {
          userId,
          type: { not: TEXT_TEXTURE_BRAND_GRAPHIC_TYPE },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.brandIcon.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.brandStylePreset.findMany({
        where: {
          userId,
          typographyDna: { equals: Prisma.DbNull },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.brandCustomCategory.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      logos,
      colorPalettes: colorPalettes.map(p => ({
        ...p,
        colors: p.colors,
      })),
      fonts: fonts.map(f => ({
        ...f,
        weights: f.weights as unknown as FontWeight[],
      })),
      brandVoice: brandVoice
        ? {
            ...brandVoice,
            keywords: brandVoice.keywords as unknown as string[],
            dos: brandVoice.dos as unknown as string[],
            donts: brandVoice.donts as unknown as string[],
          }
        : null,
      photos: photos.map(p => ({
        ...p,
        tags: p.tags as unknown as string[],
      })),
      graphics,
      icons,
      styles: styles.map(s => ({
        ...s,
        fontPairing: s.fontPairing as unknown as {
          heading: string;
          body: string;
        },
        colorScheme: s.colorScheme as unknown as string[],
      })),
      customCategories,
    };
  }

  private async validateAndUploadBrandAsset(params: {
    buffer: Buffer;
    declaredMime: string;
    folder: string;
    tags: string[];
    allowSvg: boolean;
  }) {
    const validated = validateBrandAssetBuffer(
      params.buffer,
      params.declaredMime,
      { allowSvg: params.allowSvg }
    );
    const cloudinary = getCloudinaryProvider();
    return cloudinary.uploadFromBuffer(validated.buffer, {
      folder: params.folder,
      tags: params.tags,
      allowedFormats: params.allowSvg
        ? LOGO_ALLOWED_FORMATS
        : RASTER_ALLOWED_FORMATS,
    });
  }

  private parseBase64DataUri(input: string): {
    buffer: Buffer;
    declaredMime: string;
  } {
    const commaIdx = input.indexOf(',');
    if (commaIdx <= 5 || input.slice(0, 5).toLowerCase() !== 'data:') {
      throw new SafeUrlError('Invalid image data URI');
    }

    const headerParts = input.slice(5, commaIdx).split(';');
    const encoding = headerParts.pop()?.trim().toLowerCase();
    if (encoding !== 'base64') {
      throw new SafeUrlError('Image data URI must be base64-encoded');
    }

    const declaredMime =
      headerParts
        .map(part => part.trim())
        .find(part => part.length > 0 && !part.includes('='))
        ?.toLowerCase() || '';

    const cleaned = input.slice(commaIdx + 1).replace(/\s+/g, '');
    const maxBytes = 10 * 1024 * 1024;
    if (
      cleaned.length === 0 ||
      cleaned.length % 4 !== 0 ||
      Math.ceil((cleaned.length * 3) / 4) > maxBytes ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)
    ) {
      throw new SafeUrlError('Invalid base64 image payload');
    }

    return {
      buffer: Buffer.from(cleaned, 'base64'),
      declaredMime,
    };
  }

  private async uploadBrandImageSource(params: {
    imageData?: string | undefined;
    imageUrl?: string | undefined;
    folder: string;
    tags: string[];
    allowSvg: boolean;
  }) {
    if (params.imageData) {
      const { buffer, declaredMime } = this.parseBase64DataUri(
        params.imageData
      );
      return this.validateAndUploadBrandAsset({
        buffer,
        declaredMime,
        folder: params.folder,
        tags: params.tags,
        allowSvg: params.allowSvg,
      });
    }

    if (params.imageUrl) {
      const { buffer, contentType } = await safeFetchExternalUrl(
        params.imageUrl,
        {
          maxBytes: 10 * 1024 * 1024,
          timeoutMs: 15_000,
        }
      );
      return this.validateAndUploadBrandAsset({
        buffer,
        declaredMime: contentType || '',
        folder: params.folder,
        tags: params.tags,
        allowSvg: params.allowSvg,
      });
    }

    return null;
  }

  // ── LOGOS ─────────────────────────────────────────────────────────────

  async addLogo(data: {
    userId: string;
    name: string;
    variant: string;
    isPrimary: boolean;
    fileType: string;
    imageData?: string;
    imageUrl?: string;
  }) {
    let url = '';
    let publicId: string | null = null;

    // Upload to Cloudinary if image data provided (logos allow sanitized SVG)
    if (data.imageData || data.imageUrl) {
      const result = await this.uploadBrandImageSource({
        imageData: data.imageData,
        imageUrl: data.imageUrl,
        folder: `brand-kit/${data.userId}/logos`,
        tags: ['brand-logo', data.userId],
        allowSvg: true,
      });
      if (result) {
        url = result.secureUrl;
        publicId = result.publicId;
      }
    }

    // If first logo, set as primary
    const existingCount = await this.prisma.brandLogo.count({
      where: { userId: data.userId },
    });

    const logo = await this.prisma.brandLogo.create({
      data: {
        id: uuidv4(),
        userId: data.userId,
        name: data.name,
        url,
        publicId,
        variant: data.variant,
        isPrimary: existingCount === 0 || data.isPrimary,
        fileType: data.fileType,
      },
    });

    // If this is set as primary, unset others
    if (logo.isPrimary) {
      await this.prisma.brandLogo.updateMany({
        where: { userId: data.userId, id: { not: logo.id } },
        data: { isPrimary: false },
      });
    }

    return logo;
  }

  async updateLogo(
    id: string,
    userId: string,
    updates: Partial<{ name: string; variant: string; isPrimary: boolean }>
  ) {
    const logo = await this.prisma.brandLogo.findUnique({ where: { id } });
    if (logo?.userId !== userId) throw new Error('Logo not found');

    const updated = await this.prisma.brandLogo.update({
      where: { id },
      data: updates,
    });

    if (updates.isPrimary) {
      await this.prisma.brandLogo.updateMany({
        where: { userId, id: { not: id } },
        data: { isPrimary: false },
      });
    }

    return updated;
  }

  async deleteLogo(id: string, userId: string) {
    const logo = await this.prisma.brandLogo.findUnique({ where: { id } });
    if (logo?.userId !== userId) throw new Error('Logo not found');

    // Delete from Cloudinary
    if (logo.publicId) {
      try {
        const cloudinary = getCloudinaryProvider();
        await cloudinary.delete(logo.publicId);
      } catch (err) {
        logger.warn('Cloudinary delete failed', { error: String(err) });
      }
    }

    await this.prisma.brandLogo.delete({ where: { id } });
    return { success: true };
  }

  async setPrimaryLogo(id: string, userId: string) {
    return this.updateLogo(id, userId, { isPrimary: true });
  }

  // ── COLOR PALETTES ────────────────────────────────────────────────────

  async addColorPalette(data: {
    userId: string;
    name: string;
    isPrimary: boolean;
  }) {
    const existingCount = await this.prisma.brandColorPalette.count({
      where: { userId: data.userId },
    });

    const palette = await this.prisma.brandColorPalette.create({
      data: {
        id: uuidv4(),
        userId: data.userId,
        name: data.name,
        isPrimary: existingCount === 0 || data.isPrimary,
      },
      include: { colors: true },
    });

    return palette;
  }

  async updateColorPalette(
    id: string,
    userId: string,
    updates: Partial<{ name: string; isPrimary: boolean }>
  ) {
    const palette = await this.prisma.brandColorPalette.findUnique({
      where: { id },
    });
    if (palette?.userId !== userId) throw new Error('Palette not found');

    return this.prisma.brandColorPalette.update({
      where: { id },
      data: updates,
      include: { colors: true },
    });
  }

  async deleteColorPalette(id: string, userId: string) {
    const palette = await this.prisma.brandColorPalette.findUnique({
      where: { id },
    });
    if (palette?.userId !== userId) throw new Error('Palette not found');

    await this.prisma.brandColorPalette.delete({ where: { id } });
    return { success: true };
  }

  async addColorToPalette(
    paletteId: string,
    userId: string,
    color: { hex: string; name: string; role: string }
  ) {
    const palette = await this.prisma.brandColorPalette.findUnique({
      where: { id: paletteId },
    });
    if (palette?.userId !== userId) throw new Error('Palette not found');

    return this.prisma.brandColorSwatch.create({
      data: {
        id: uuidv4(),
        paletteId,
        hex: color.hex,
        name: color.name,
        role: color.role,
      },
    });
  }

  async removeColorFromPalette(colorId: string, userId: string) {
    const color = await this.prisma.brandColorSwatch.findUnique({
      where: { id: colorId },
      include: { Palette: true },
    });
    if (!color || color.Palette.userId !== userId)
      throw new Error('Color not found');

    await this.prisma.brandColorSwatch.delete({ where: { id: colorId } });
    return { success: true };
  }

  // ── FONTS ─────────────────────────────────────────────────────────────

  async addFont(data: {
    userId: string;
    name: string;
    fontFamily: string;
    weights: FontWeight[];
    role: string;
    previewText?: string;
  }) {
    if (
      typeof data.role !== 'string' ||
      !ALLOWED_LEGACY_FONT_ROLES.has(data.role)
    ) {
      const err = new Error('INVALID_FONT_ROLE') as Error & { code: string };
      err.code = 'INVALID_FONT_ROLE';
      throw err;
    }
    return this.prisma.brandFont.create({
      data: {
        id: uuidv4(),
        userId: data.userId,
        name: data.name,
        fontFamily: data.fontFamily,
        weights: data.weights as unknown as Prisma.InputJsonValue,
        role: data.role,
        previewText: data.previewText || 'Aa',
      },
    });
  }

  async updateFont(
    id: string,
    userId: string,
    updates: Partial<{
      name: string;
      fontFamily: string;
      weights: FontWeight[];
      role: string;
    }>
  ) {
    const font = await this.prisma.brandFont.findUnique({ where: { id } });
    if (font?.userId !== userId || font.role === CUSTOM_UPLOAD_FONT_ROLE) {
      throw new Error('Font not found');
    }

    const prismaUpdates: Record<string, unknown> = {};
    if (updates.name !== undefined) prismaUpdates.name = updates.name;
    if (updates.fontFamily !== undefined)
      prismaUpdates.fontFamily = updates.fontFamily;
    if (updates.weights !== undefined)
      prismaUpdates.weights =
        updates.weights as unknown as Prisma.InputJsonValue;
    if (updates.role !== undefined) {
      if (
        typeof updates.role !== 'string' ||
        !ALLOWED_LEGACY_FONT_ROLES.has(updates.role)
      ) {
        const err = new Error('INVALID_FONT_ROLE') as Error & { code: string };
        err.code = 'INVALID_FONT_ROLE';
        throw err;
      }
      prismaUpdates.role = updates.role;
    }

    return this.prisma.brandFont.update({
      where: { id },
      data: prismaUpdates,
    });
  }

  async deleteFont(id: string, userId: string) {
    const font = await this.prisma.brandFont.findUnique({ where: { id } });
    if (font?.userId !== userId || font.role === CUSTOM_UPLOAD_FONT_ROLE) {
      throw new Error('Font not found');
    }

    await this.prisma.brandFont.delete({ where: { id } });
    return { success: true };
  }

  // ── WAVE 3C-3: SANDBOXED CUSTOM FONT UPLOADS (ULTRA PRO) ──────────────

  async listCustomFonts(userId: string) {
    const rows = await this.prisma.brandFont.findMany({
      where: { userId, role: CUSTOM_UPLOAD_FONT_ROLE },
      select: {
        id: true,
        name: true,
        fontAlias: true,
        fontFormat: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(row => ({
      id: row.id,
      name: row.name,
      alias: row.fontAlias ?? '',
      format: (row.fontFormat === 'otf' ? 'otf' : 'ttf') as 'ttf' | 'otf',
      createdAt: row.createdAt,
    }));
  }

  async countCustomFonts(userId: string): Promise<number> {
    return this.prisma.brandFont.count({
      where: { userId, role: CUSTOM_UPLOAD_FONT_ROLE },
    });
  }

  async getCustomFontForUser(id: string, userId: string) {
    const font = await this.prisma.brandFont.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        name: true,
        role: true,
        fontAlias: true,
        fontFormat: true,
        fileUrl: true,
        publicId: true,
        fileHash: true,
        createdAt: true,
      },
    });
    if (font?.userId !== userId || font.role !== CUSTOM_UPLOAD_FONT_ROLE) {
      return null;
    }
    return font;
  }

  async getCustomFontByAliasForUser(alias: string, userId: string) {
    const font = await this.prisma.brandFont.findFirst({
      where: {
        userId,
        fontAlias: alias,
        role: CUSTOM_UPLOAD_FONT_ROLE,
      },
      select: {
        id: true,
        userId: true,
        name: true,
        fontAlias: true,
        fontFormat: true,
        fileUrl: true,
        publicId: true,
      },
    });
    return font ?? null;
  }

  async verifyUserOwnsCustomFontAlias(
    userId: string,
    alias: string
  ): Promise<boolean> {
    const count = await this.prisma.brandFont.count({
      where: {
        userId,
        fontAlias: alias,
        role: CUSTOM_UPLOAD_FONT_ROLE,
      },
    });
    return count > 0;
  }

  resolveCustomFontDownloadUrl(record: {
    fileUrl?: string | null;
    publicId?: string | null;
  }): string | null {
    if (record.publicId) {
      const cloudinary = getCloudinaryProvider();
      if (typeof cloudinary.getPrivateDownloadUrl === 'function') {
        return cloudinary.getPrivateDownloadUrl(record.publicId, {
          resourceType: 'raw',
          deliveryType: 'authenticated',
          expiresInSeconds: 120,
        });
      }
    }
    return record.fileUrl ?? null;
  }

  async createCustomFontWithCap(params: {
    userId: string;
    name: string;
    alias: string;
    sanitizedBuffer: Buffer;
    format: 'ttf' | 'otf';
    sha256: string;
    limit?: number;
  }) {
    const limit = params.limit ?? MAX_CUSTOM_FONTS_PER_USER;
    if (limit >= 0) {
      const existing = await this.countCustomFonts(params.userId);
      if (existing >= limit) {
        const err = new Error('FONT_LIMIT_REACHED') as Error & { code: string };
        err.code = 'FONT_LIMIT_REACHED';
        throw err;
      }
    }

    const cloudinary = getCloudinaryProvider();
    const uploadResult = await cloudinary.uploadFromBuffer(
      params.sanitizedBuffer,
      {
        resourceType: 'raw',
        deliveryType: 'authenticated',
        folder: `brand-kit/${params.userId}/custom-fonts`,
        publicId: `${params.alias}.${params.format}`,
        tags: ['custom-font', params.userId],
      }
    );

    try {
      const created = await this.prisma.$transaction(async tx => {
        if (limit >= 0) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('brand_custom_font'), hashtext(${params.userId}))`;
          const count = await tx.brandFont.count({
            where: { userId: params.userId, role: CUSTOM_UPLOAD_FONT_ROLE },
          });
          if (count >= limit) {
            const err = new Error('FONT_LIMIT_REACHED') as Error & {
              code: string;
            };
            err.code = 'FONT_LIMIT_REACHED';
            throw err;
          }
        }
        return tx.brandFont.create({
          data: {
            id: uuidv4(),
            userId: params.userId,
            name: params.name,
            fontFamily: params.alias,
            fontAlias: params.alias,
            fileUrl: uploadResult.secureUrl,
            publicId: uploadResult.publicId,
            fileHash: params.sha256,
            fontFormat: params.format,
            weights: [
              { weight: 700, label: 'Bold', style: 'normal' },
            ] as unknown as Prisma.InputJsonValue,
            role: CUSTOM_UPLOAD_FONT_ROLE,
            previewText: 'Aa',
          },
          select: {
            id: true,
            name: true,
            fontAlias: true,
            fontFormat: true,
            createdAt: true,
          },
        });
      });

      return {
        id: created.id,
        name: created.name,
        alias: created.fontAlias ?? params.alias,
        format: (created.fontFormat === 'otf' ? 'otf' : 'ttf') as 'ttf' | 'otf',
        createdAt: created.createdAt,
      };
    } catch (err) {
      if (uploadResult.publicId) {
        try {
          const delRes = await cloudinary.delete(uploadResult.publicId, {
            resourceType: 'raw',
            deliveryType: 'authenticated',
          });
          if (!delRes?.success) {
            logger.warn(
              'Cloudinary rollback delete returned failure for custom font',
              {
                publicId: uploadResult.publicId,
                userId: params.userId,
              }
            );
          }
        } catch (cleanupErr) {
          logger.warn('Cloudinary cleanup failed for rejected custom font', {
            publicId: uploadResult.publicId,
            userId: params.userId,
            error: String(cleanupErr),
          });
        }
      }
      throw err;
    }
  }

  async deleteCustomFont(id: string, userId: string) {
    const font = await this.prisma.brandFont.findUnique({ where: { id } });
    if (font?.userId !== userId || font.role !== CUSTOM_UPLOAD_FONT_ROLE) {
      throw new Error('Font not found');
    }

    if (font.publicId) {
      const cloudinary = getCloudinaryProvider();
      let delRes: { success?: boolean } | undefined;
      try {
        delRes = await cloudinary.delete(font.publicId, {
          resourceType: 'raw',
          deliveryType: 'authenticated',
        });
      } catch (err) {
        logger.warn('Cloudinary delete failed for custom font', {
          publicId: font.publicId,
          userId,
          error: String(err),
        });
        const storageErr = new Error('FONT_STORAGE_DELETE_FAILED') as Error & {
          code: string;
        };
        storageErr.code = 'FONT_STORAGE_DELETE_FAILED';
        throw storageErr;
      }
      if (!delRes?.success) {
        logger.warn('Cloudinary delete returned failure for custom font', {
          publicId: font.publicId,
          userId,
        });
        const storageErr = new Error('FONT_STORAGE_DELETE_FAILED') as Error & {
          code: string;
        };
        storageErr.code = 'FONT_STORAGE_DELETE_FAILED';
        throw storageErr;
      }
    }

    await this.prisma.brandFont.delete({ where: { id } });
    return { success: true };
  }

  // ── BRAND VOICE ───────────────────────────────────────────────────────

  async updateBrandVoice(
    userId: string,
    data: {
      tone?: string;
      description?: string;
      keywords?: string[];
      dos?: string[];
      donts?: string[];
    }
  ) {
    const updateData: Record<string, unknown> = {};
    if (data.tone !== undefined) updateData.tone = data.tone;
    if (data.description !== undefined)
      updateData.description = data.description;
    if (data.keywords !== undefined) updateData.keywords = data.keywords;
    if (data.dos !== undefined) updateData.dos = data.dos;
    if (data.donts !== undefined) updateData.donts = data.donts;

    return this.prisma.brandVoice.upsert({
      where: { userId },
      update: updateData,
      create: {
        id: uuidv4(),
        userId,
        tone: data.tone || '',
        description: data.description || '',
        keywords: data.keywords || [],
        dos: data.dos || [],
        donts: data.donts || [],
      },
    });
  }

  async resetBrandVoice(userId: string) {
    await this.prisma.brandVoice.deleteMany({ where: { userId } });
    return { success: true };
  }

  // ── PHOTOS ────────────────────────────────────────────────────────────

  async addPhoto(data: {
    userId: string;
    name: string;
    category: string;
    tags?: string[];
    imageData?: string;
    imageUrl?: string;
  }) {
    let url = '';
    let publicId: string | null = null;
    let thumbnailUrl: string | null = null;

    if (data.imageData || data.imageUrl) {
      const result = await this.uploadBrandImageSource({
        imageData: data.imageData,
        imageUrl: data.imageUrl,
        folder: `brand-kit/${data.userId}/photos`,
        tags: ['brand-photo', data.userId],
        allowSvg: false,
      });
      if (result) {
        url = result.secureUrl;
        publicId = result.publicId;
        thumbnailUrl = url.replace('/upload/', '/upload/c_fill,h_150,w_150/');
      }
    }

    return this.prisma.brandPhoto.create({
      data: {
        id: uuidv4(),
        userId: data.userId,
        name: data.name,
        url,
        publicId,
        thumbnailUrl,
        tags: data.tags || [],
        category: data.category,
      },
    });
  }

  async updatePhoto(
    id: string,
    userId: string,
    updates: Partial<{ name: string; category: string; tags: string[] }>
  ) {
    const photo = await this.prisma.brandPhoto.findUnique({ where: { id } });
    if (photo?.userId !== userId) throw new Error('Photo not found');

    return this.prisma.brandPhoto.update({
      where: { id },
      data: updates,
    });
  }

  async deletePhoto(id: string, userId: string) {
    const photo = await this.prisma.brandPhoto.findUnique({ where: { id } });
    if (photo?.userId !== userId) throw new Error('Photo not found');

    if (photo.publicId) {
      try {
        const cloudinary = getCloudinaryProvider();
        await cloudinary.delete(photo.publicId);
      } catch (err) {
        logger.warn('Cloudinary delete failed', { error: String(err) });
      }
    }

    await this.prisma.brandPhoto.delete({ where: { id } });
    return { success: true };
  }

  // ── GRAPHICS ──────────────────────────────────────────────────────────

  async addGraphic(data: {
    userId: string;
    name: string;
    type: string;
    imageData?: string;
    imageUrl?: string;
  }) {
    if (
      typeof data.type !== 'string' ||
      !ALLOWED_LEGACY_GRAPHIC_TYPES.has(data.type)
    ) {
      throw new SafeUrlError(
        'Invalid graphic type. Allowed types: overlay, shape, pattern, sticker, badge, custom.'
      );
    }
    let url = '';
    let publicId: string | null = null;
    let thumbnailUrl: string | null = null;

    if (data.imageData || data.imageUrl) {
      const result = await this.uploadBrandImageSource({
        imageData: data.imageData,
        imageUrl: data.imageUrl,
        folder: `brand-kit/${data.userId}/graphics`,
        tags: ['brand-graphic', data.userId],
        allowSvg: false,
      });
      if (result) {
        url = result.secureUrl;
        publicId = result.publicId;
        thumbnailUrl = url.replace('/upload/', '/upload/c_fill,h_150,w_150/');
      }
    }

    return this.prisma.brandGraphic.create({
      data: {
        id: uuidv4(),
        userId: data.userId,
        name: data.name,
        url,
        publicId,
        thumbnailUrl,
        type: data.type,
      },
    });
  }

  async updateGraphic(
    id: string,
    userId: string,
    updates: Partial<{ name: string; type: string }>
  ) {
    const safeUpdates: { name?: string; type?: string } = {};
    if (updates.name !== undefined) {
      if (typeof updates.name !== 'string' || !updates.name.trim()) {
        throw new SafeUrlError('Graphic name must be a non-empty string');
      }
      safeUpdates.name = updates.name.trim();
    }
    if (updates.type !== undefined) {
      if (
        typeof updates.type !== 'string' ||
        !ALLOWED_LEGACY_GRAPHIC_TYPES.has(updates.type)
      ) {
        throw new SafeUrlError(
          'Invalid graphic type. Allowed types: overlay, shape, pattern, sticker, badge, custom.'
        );
      }
      safeUpdates.type = updates.type;
    }

    const graphic = await this.prisma.brandGraphic.findUnique({
      where: { id },
    });
    if (
      graphic?.userId !== userId ||
      graphic.type === TEXT_TEXTURE_BRAND_GRAPHIC_TYPE
    ) {
      throw new Error('Graphic not found');
    }

    return this.prisma.brandGraphic.update({
      where: { id },
      data: safeUpdates,
    });
  }

  async deleteGraphic(id: string, userId: string) {
    const graphic = await this.prisma.brandGraphic.findUnique({
      where: { id },
    });
    if (
      graphic?.userId !== userId ||
      graphic.type === TEXT_TEXTURE_BRAND_GRAPHIC_TYPE
    ) {
      throw new Error('Graphic not found');
    }

    if (graphic.publicId) {
      try {
        const cloudinary = getCloudinaryProvider();
        await cloudinary.delete(graphic.publicId);
      } catch (err) {
        logger.warn('Cloudinary delete failed', { error: String(err) });
      }
    }

    await this.prisma.brandGraphic.delete({ where: { id } });
    return { success: true };
  }

  // ── WAVE 3C-2: CUSTOM TEXT TEXTURES (isolated via type='text-texture') ─

  async listTextTextures(userId: string) {
    return this.prisma.brandGraphic.findMany({
      where: {
        userId,
        type: TEXT_TEXTURE_BRAND_GRAPHIC_TYPE,
      },
      select: {
        id: true,
        name: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createTextTextureWithCap(
    userId: string,
    name: string,
    sanitizedPngBuffer: Buffer,
    limit = MAX_CUSTOM_TEXTURES_PER_USER
  ) {
    // Fast pre-check before uploading to Cloudinary so over-cap callers don't churn storage
    if (limit >= 0) {
      const existing = await this.prisma.brandGraphic.count({
        where: { userId, type: TEXT_TEXTURE_BRAND_GRAPHIC_TYPE },
      });
      if (existing >= limit) {
        const err = new Error('TEXTURE_LIMIT_REACHED') as Error & {
          code: string;
        };
        err.code = 'TEXTURE_LIMIT_REACHED';
        throw err;
      }
    }

    const cloudinary = getCloudinaryProvider();
    const uploadResult = await cloudinary.uploadFromBuffer(sanitizedPngBuffer, {
      folder: `brand-kit/${userId}/text-textures`,
      tags: ['text-texture', userId],
      allowedFormats: ['png'],
    });

    try {
      return await this.prisma.$transaction(async tx => {
        if (limit >= 0) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('brand_text_texture'), hashtext(${userId}))`;
          const count = await tx.brandGraphic.count({
            where: { userId, type: TEXT_TEXTURE_BRAND_GRAPHIC_TYPE },
          });
          if (count >= limit) {
            const err = new Error('TEXTURE_LIMIT_REACHED') as Error & {
              code: string;
            };
            err.code = 'TEXTURE_LIMIT_REACHED';
            throw err;
          }
        }
        return tx.brandGraphic.create({
          data: {
            id: uuidv4(),
            userId,
            name,
            url: uploadResult.secureUrl,
            publicId: uploadResult.publicId,
            thumbnailUrl: null,
            type: TEXT_TEXTURE_BRAND_GRAPHIC_TYPE,
          },
          select: {
            id: true,
            name: true,
            createdAt: true,
          },
        });
      });
    } catch (err) {
      if (uploadResult.publicId) {
        try {
          const delRes = await cloudinary.delete(uploadResult.publicId);
          if (!delRes?.success) {
            logger.warn(
              'Cloudinary rollback delete returned failure for text texture',
              {
                publicId: uploadResult.publicId,
                userId,
              }
            );
          }
        } catch (cleanupErr) {
          logger.warn('Cloudinary cleanup failed for rejected text texture', {
            publicId: uploadResult.publicId,
            userId,
            error: String(cleanupErr),
          });
        }
      }
      throw err;
    }
  }

  async getTextTextureForUser(id: string, userId: string) {
    const graphic = await this.prisma.brandGraphic.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        name: true,
        url: true,
        type: true,
      },
    });
    if (
      graphic?.userId !== userId ||
      graphic.type !== TEXT_TEXTURE_BRAND_GRAPHIC_TYPE
    ) {
      return null;
    }
    return graphic;
  }

  async verifyUserOwnsTextTextures(
    userId: string,
    assetIds: string[]
  ): Promise<boolean> {
    const uniqueIds = Array.from(new Set(assetIds));
    if (uniqueIds.length === 0) return true;
    const count = await this.prisma.brandGraphic.count({
      where: {
        userId,
        type: TEXT_TEXTURE_BRAND_GRAPHIC_TYPE,
        id: { in: uniqueIds },
      },
    });
    return count === uniqueIds.length;
  }

  async deleteTextTexture(id: string, userId: string) {
    const graphic = await this.prisma.brandGraphic.findUnique({
      where: { id },
    });
    if (
      graphic?.userId !== userId ||
      graphic.type !== TEXT_TEXTURE_BRAND_GRAPHIC_TYPE
    ) {
      throw new Error('Texture not found');
    }

    if (graphic.publicId) {
      const cloudinary = getCloudinaryProvider();
      let delRes: { success?: boolean } | undefined;
      try {
        delRes = await cloudinary.delete(graphic.publicId);
      } catch (err) {
        logger.warn('Cloudinary delete failed for text texture', {
          publicId: graphic.publicId,
          userId,
          error: String(err),
        });
        const storageErr = new Error(
          'TEXTURE_STORAGE_DELETE_FAILED'
        ) as Error & { code: string };
        storageErr.code = 'TEXTURE_STORAGE_DELETE_FAILED';
        throw storageErr;
      }
      if (!delRes?.success) {
        logger.warn('Cloudinary delete returned failure for text texture', {
          publicId: graphic.publicId,
          userId,
        });
        const storageErr = new Error(
          'TEXTURE_STORAGE_DELETE_FAILED'
        ) as Error & { code: string };
        storageErr.code = 'TEXTURE_STORAGE_DELETE_FAILED';
        throw storageErr;
      }
    }

    await this.prisma.brandGraphic.delete({ where: { id } });
    return { success: true };
  }

  // ── ICONS ─────────────────────────────────────────────────────────────

  async addIcon(data: {
    userId: string;
    name: string;
    svg: string;
    category: string;
  }) {
    return this.prisma.brandIcon.create({
      data: {
        id: uuidv4(),
        userId: data.userId,
        name: data.name,
        svg: sanitizeSvg(data.svg),
        category: data.category,
      },
    });
  }

  async updateIcon(
    id: string,
    userId: string,
    updates: Partial<{ name: string; svg: string; category: string }>
  ) {
    const icon = await this.prisma.brandIcon.findUnique({ where: { id } });
    if (icon?.userId !== userId) throw new Error('Icon not found');

    const safeUpdates: Partial<{
      name: string;
      svg: string;
      category: string;
    }> = {
      ...updates,
    };
    if (updates.svg !== undefined) {
      safeUpdates.svg = sanitizeSvg(updates.svg);
    }

    return this.prisma.brandIcon.update({
      where: { id },
      data: safeUpdates,
    });
  }

  async deleteIcon(id: string, userId: string) {
    const icon = await this.prisma.brandIcon.findUnique({ where: { id } });
    if (icon?.userId !== userId) throw new Error('Icon not found');

    await this.prisma.brandIcon.delete({ where: { id } });
    return { success: true };
  }

  // ── STYLE PRESETS ─────────────────────────────────────────────────────

  async listTypographyStyles(userId: string) {
    return this.prisma.brandStylePreset.findMany({
      where: {
        userId,
        typographyDna: { not: Prisma.AnyNull },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createTypographyStyleWithCap(
    userId: string,
    name: string,
    typographyDna: Record<string, unknown>,
    limit: number
  ) {
    return this.prisma.$transaction(async tx => {
      if (limit >= 0) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('brand_style_preset'), hashtext(${userId}))`;
        const count = await tx.brandStylePreset.count({
          where: {
            userId,
            typographyDna: { not: Prisma.AnyNull },
          },
        });
        if (count >= limit) {
          const err = new Error('STYLE_LIMIT_REACHED') as Error & {
            code: string;
          };
          err.code = 'STYLE_LIMIT_REACHED';
          throw err;
        }
      }
      return tx.brandStylePreset.create({
        data: {
          id: uuidv4(),
          userId,
          name,
          previewUrl: null,
          textPlacement: 'center',
          overlayColor: '#000000',
          overlayOpacity: 0.5,
          fontPairing: {} as unknown as Prisma.InputJsonValue,
          colorScheme: [],
          typographyDna: typographyDna as unknown as Prisma.InputJsonValue,
        },
      });
    });
  }

  async addStyle(data: {
    userId: string;
    name: string;
    previewUrl?: string;
    textPlacement?: string;
    overlayColor?: string;
    overlayOpacity?: number;
    fontPairing?: { heading: string; body: string };
    colorScheme?: string[];
  }) {
    return this.prisma.brandStylePreset.create({
      data: {
        id: uuidv4(),
        userId: data.userId,
        name: data.name,
        previewUrl: data.previewUrl ?? null,
        textPlacement: data.textPlacement || 'center',
        overlayColor: data.overlayColor || '#000000',
        overlayOpacity: data.overlayOpacity ?? 0.5,
        fontPairing: (data.fontPairing ||
          {}) as unknown as Prisma.InputJsonValue,
        colorScheme: data.colorScheme || [],
      },
    });
  }

  async updateStyle(
    id: string,
    userId: string,
    updates: Partial<{
      name: string;
      previewUrl: string;
      textPlacement: string;
      overlayColor: string;
      overlayOpacity: number;
      fontPairing: { heading: string; body: string };
      colorScheme: string[];
    }>
  ) {
    const style = await this.prisma.brandStylePreset.findUnique({
      where: { id },
    });
    if (style?.userId !== userId || style.typographyDna != null) {
      throw new Error('Style not found');
    }

    return this.prisma.brandStylePreset.update({
      where: { id },
      data: updates,
    });
  }

  async deleteStyle(id: string, userId: string) {
    const style = await this.prisma.brandStylePreset.findUnique({
      where: { id },
    });
    if (style?.userId !== userId || style.typographyDna != null) {
      throw new Error('Style not found');
    }

    await this.prisma.brandStylePreset.delete({ where: { id } });
    return { success: true };
  }

  async deleteTypographyStyle(id: string, userId: string) {
    const style = await this.prisma.brandStylePreset.findUnique({
      where: { id },
    });
    if (style?.userId !== userId || style.typographyDna == null) {
      throw new Error('Style not found');
    }

    await this.prisma.brandStylePreset.delete({ where: { id } });
    return { success: true };
  }

  // ── CUSTOM CATEGORIES ─────────────────────────────────────────────────

  async addCustomCategory(data: {
    userId: string;
    name: string;
    icon?: string;
    color?: string;
    bgColor?: string;
    borderColor?: string;
    textColor?: string;
    hoverColor?: string;
  }) {
    return this.prisma.brandCustomCategory.create({
      data: {
        id: uuidv4(),
        userId: data.userId,
        name: data.name,
        icon: data.icon || 'Folder',
        color: data.color || 'slate',
        bgColor: data.bgColor || 'bg-slate-500/10',
        borderColor: data.borderColor || 'border-slate-500/20',
        textColor: data.textColor || 'text-slate-400',
        hoverColor: data.hoverColor || 'group-hover:text-slate-300',
      },
    });
  }

  async deleteCustomCategory(id: string, userId: string) {
    const category = await this.prisma.brandCustomCategory.findUnique({
      where: { id },
    });
    if (category?.userId !== userId) throw new Error('Category not found');

    await this.prisma.brandCustomCategory.delete({ where: { id } });
    return { success: true };
  }
}

// Singleton
let instance: BrandKitService | null = null;

export function getBrandKitService(): BrandKitService {
  if (!instance) {
    instance = new BrandKitService();
  }
  return instance;
}
