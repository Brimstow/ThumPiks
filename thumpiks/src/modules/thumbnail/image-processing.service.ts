import sharp from 'sharp';
import { promises as fs } from 'fs';
import path from 'path';
import { getStorageService } from '../storage';
import { applyFreemiumWatermark } from './watermark.service';
import { logger } from '../../utils/logger';
import { isDevelopmentEnv, isProductionLike } from '../../utils/env';
import { safeFetchExternalUrl } from '../../utils/safe-fetch.util';

interface TextOverlay {
  id?: string;
  text?: string;
  fontSize?: number;
  color?: string;
  fontFamily?: string;
  fontWeight?: string;
  align?: 'left' | 'center' | 'right';
  x?: number;
  y?: number;
  position?: string;
  stroke?: { color?: string; width?: number };
  shadow?: {
    color?: string;
    blur?: number;
    offsetX?: number;
    offsetY?: number;
  };
}

interface DrawingPath {
  id?: string;
  points?: { x: number; y: number }[];
  color?: string;
  lineWidth?: number;
}

interface ImageEdits {
  resize?: { width: number; height: number };
  brightness?: number;
  contrast?: number;
  saturation?: number;
  hue?: number;
  blur?: number;
  rotation?: number;
  flipHorizontal?: boolean;
  flipVertical?: boolean;
  crop?: { x: number; y: number; width: number; height: number };
  filter?: string;
  textOverlays?: TextOverlay[];
  drawingPaths?: DrawingPath[];
}

// Local fallback directory (used only in non-production when Cloudinary unavailable)
const processedImagesDir = path.join(__dirname, '../../../processed-images');
if (!isProductionLike() && typeof fs !== 'undefined' && fs.mkdir) {
  fs.mkdir(processedImagesDir, { recursive: true }).catch(err => {
    logger.error(
      'Failed to create processed images directory',
      err instanceof Error ? err : new Error(String(err))
    );
  });
}

export class ImageProcessingService {
  /**
   * Apply comprehensive edits to an image using Sharp.js for high-performance processing
   *
   * Supports resize, color adjustments, filters, transformations, and crop operations.
   * Processes the image server-side and saves result to the processed-images directory.
   *
   * @param {string} imageUrl - URL or path to the source image to process
   * @param {Object} edits - Edit parameters configuration object
   * @param {Object} [edits.resize] - Resize dimensions
   * @param {number} edits.resize.width - Target width in pixels (1-4000)
   * @param {number} edits.resize.height - Target height in pixels (1-4000)
   * @param {number} [edits.brightness] - Brightness adjustment (-100 to 100, 0 = no change)
   * @param {number} [edits.contrast] - Contrast adjustment (-100 to 100, 0 = no change)
   * @param {number} [edits.saturation] - Saturation adjustment (-100 to 100, 0 = no change)
   * @param {number} [edits.hue] - Hue rotation in degrees (0-360)
   * @param {number} [edits.blur] - Blur radius (0-50)
   * @param {number} [edits.rotation] - Rotation angle in degrees (0-360)
   * @param {boolean} [edits.flipHorizontal] - Flip image horizontally
   * @param {boolean} [edits.flipVertical] - Flip image vertically
   * @param {Object} [edits.crop] - Crop region as percentages
   * @param {number} edits.crop.x - X position (0-100%)
   * @param {number} edits.crop.y - Y position (0-100%)
   * @param {number} edits.crop.width - Width (1-100%)
   * @param {number} edits.crop.height - Height (1-100%)
   * @param {string} [edits.filter] - Pre-built filter name
   * @param {string} thumbnailId - Unique identifier for the thumbnail (used in output filename)
   * @returns {Promise<string>} Absolute file path to the processed image (PNG format)
   * @throws {Error} When image processing fails or invalid parameters provided
   *
   * @example Basic resize and brightness adjustment
   * ```typescript
   * const processedPath = await imageService.applyEditsToImage(
   *   'https://example.com/image.jpg',
   *   {
   *     resize: { width: 800, height: 600 },
   *     brightness: 20,
   *     contrast: 10
   *   },
   *   'thumb_123'
   * );
   * console.log('Processed image saved to:', processedPath);
   * ```
   *
   * @example Apply filter and crop
   * ```typescript
   * const editedImage = await imageService.applyEditsToImage(
   *   '/uploads/photo.png',
   *   {
   *     filter: 'vintage',
   *     crop: { x: 10, y: 10, width: 80, height: 80 },
   *     rotation: 45
   *   },
   *   'thumb_456'
   * );
   * ```
   *
   * @since 1.0.0
   * @see {@link batchApplyEditsToImages} For processing multiple images with same edits
   */
  async applyEditsToImage(
    imageUrl: string,
    edits: ImageEdits,
    thumbnailId: string,
    options?: { applyFreemiumWatermark?: boolean }
  ): Promise<string> {
    try {
      // For placeholder images, we'll need to download them first
      // In a real implementation, you would fetch the actual image data
      const imageBuffer = await this.fetchImageBuffer(imageUrl);

      // Start with the base image
      let processedImage = sharp(imageBuffer);

      // Apply resize if specified
      if (edits.resize) {
        const { width, height } = edits.resize;
        processedImage = processedImage.resize(width, height);
      }

      // Apply basic adjustments
      if (
        edits.brightness !== undefined ||
        edits.contrast !== undefined ||
        edits.saturation !== undefined
      ) {
        const brightness =
          edits.brightness !== undefined ? edits.brightness / 100 : 1;
        const contrast =
          edits.contrast !== undefined ? edits.contrast / 100 : 1;
        const saturation =
          edits.saturation !== undefined ? edits.saturation / 100 : 1;

        processedImage = processedImage.modulate({
          brightness,
          saturation,
        });

        // Contrast adjustment (simplified)
        if (contrast !== 1) {
          processedImage = processedImage.linear(
            contrast,
            -(128 * (contrast - 1))
          );
        }
      }

      // Apply hue rotation
      if (edits.hue !== undefined && edits.hue !== 0) {
        processedImage = processedImage.modulate({ hue: edits.hue });
      }

      // Apply blur
      if (edits.blur !== undefined && edits.blur > 0) {
        processedImage = processedImage.blur(edits.blur);
      }

      // Apply rotation
      if (edits.rotation !== undefined && edits.rotation !== 0) {
        processedImage = processedImage.rotate(edits.rotation, {
          background: { r: 255, g: 255, b: 255, alpha: 1 },
        });
      }

      // Apply flip
      // Sharp: flop() = horizontal flip (mirror left-right), flip() = vertical flip (mirror top-bottom)
      if (edits.flipHorizontal || edits.flipVertical) {
        if (edits.flipHorizontal && edits.flipVertical) {
          processedImage = processedImage.flop().flip();
        } else if (edits.flipHorizontal) {
          processedImage = processedImage.flop();
        } else if (edits.flipVertical) {
          processedImage = processedImage.flip();
        }
      }

      // Apply crop
      if (edits.crop) {
        const { x, y, width, height } = edits.crop;
        // Use actual image dimensions for accurate crop
        const imgMeta = await sharp(imageBuffer).metadata();
        const imgWidth = imgMeta.width ?? 1280;
        const imgHeight = imgMeta.height ?? 720;
        const cropX = Math.round((x / 100) * imgWidth);
        const cropY = Math.round((y / 100) * imgHeight);
        const cropWidth = Math.round((width / 100) * imgWidth);
        const cropHeight = Math.round((height / 100) * imgHeight);

        processedImage = processedImage.extract({
          left: cropX,
          top: cropY,
          width: cropWidth,
          height: cropHeight,
        });
      }

      // Apply filters
      if (edits.filter) {
        switch (edits.filter) {
          case 'grayscale':
            processedImage = processedImage.grayscale();
            break;
          case 'sepia':
            processedImage = processedImage.tint('#C0A080');
            break;
          case 'vintage':
            // Apply a combination of effects for vintage look
            processedImage = processedImage
              .modulate({ saturation: 0.8 })
              .tint('#D0C0A0');
            break;
          case 'blackAndWhite':
            processedImage = processedImage
              .grayscale()
              .modulate({ brightness: 1.2 });
            break;
          case 'invert':
            processedImage = processedImage.negate();
            break;
          case 'blur':
            processedImage = processedImage.blur(5);
            break;
          case 'sharpen':
            processedImage = processedImage.sharpen();
            break;
          case 'emboss':
            // Sharp doesn't have a direct emboss filter, so we'll simulate it
            processedImage = processedImage.convolve({
              width: 3,
              height: 3,
              kernel: [-1, -1, 0, -1, 1, 1, 0, 1, 1],
            });
            break;
          case 'edgeDetect':
            // Sharp doesn't have a direct edge detect filter, so we'll simulate it
            processedImage = processedImage.convolve({
              width: 3,
              height: 3,
              kernel: [-1, -1, -1, -1, 8, -1, -1, -1, -1],
            });
            break;
        }
      }

      // Apply text overlays via SVG composite
      if (edits.textOverlays && edits.textOverlays.length > 0) {
        const meta = await sharp(imageBuffer).metadata();
        const imgWidth = meta.width ?? 1280;
        const imgHeight = meta.height ?? 720;

        for (const overlay of edits.textOverlays) {
          if (!overlay.text) continue;

          const fontSize = overlay.fontSize ?? 48;
          const color = overlay.color ?? '#FFFFFF';
          const fontFamily = overlay.fontFamily ?? 'Arial, sans-serif';
          const fontWeight = overlay.fontWeight ?? 'bold';
          const strokeColor = overlay.stroke?.color ?? null;
          const strokeWidth = overlay.stroke?.width ?? 0;
          const shadowColor = overlay.shadow?.color ?? null;
          const shadowBlur = overlay.shadow?.blur ?? 4;
          const shadowOffsetX = overlay.shadow?.offsetX ?? 2;
          const shadowOffsetY = overlay.shadow?.offsetY ?? 2;

          // Determine Y position based on named position or explicit y
          let yPos: number;
          if (overlay.y !== undefined) {
            yPos = Math.round((overlay.y / 100) * imgHeight);
          } else {
            switch (overlay.position) {
              case 'top':
                yPos = Math.round(fontSize * 1.5);
                break;
              case 'center':
                yPos = Math.round(imgHeight / 2);
                break;
              case 'bottom':
              default:
                yPos = imgHeight - Math.round(fontSize * 1.5);
                break;
            }
          }

          // Determine X position
          let xPos: number;
          if (overlay.x !== undefined) {
            xPos = Math.round((overlay.x / 100) * imgWidth);
          } else {
            xPos = Math.round(imgWidth / 2);
          }

          const textAnchor =
            overlay.align === 'left'
              ? 'start'
              : overlay.align === 'right'
                ? 'end'
                : 'middle';

          // Build SVG filters for shadow
          const filterId = `shadow_${Date.now()}`;
          const filterDef = shadowColor
            ? `<defs>
                <filter id="${filterId}" x="-20%" y="-20%" width="140%" height="140%">
                  <feDropShadow dx="${shadowOffsetX}" dy="${shadowOffsetY}" stdDeviation="${shadowBlur / 2}"
                    flood-color="${shadowColor}" flood-opacity="0.8"/>
                </filter>
              </defs>`
            : '';

          const filterAttr = shadowColor ? `filter="url(#${filterId})"` : '';
          const strokeAttr =
            strokeColor && strokeWidth > 0
              ? `stroke="${strokeColor}" stroke-width="${strokeWidth}" paint-order="stroke"`
              : '';

          const svg = `<svg width="${imgWidth}" height="${imgHeight}" xmlns="http://www.w3.org/2000/svg">
            ${filterDef}
            <text
              x="${xPos}"
              y="${yPos}"
              font-family="${fontFamily}"
              font-size="${fontSize}"
              font-weight="${fontWeight}"
              fill="${color}"
              text-anchor="${textAnchor}"
              dominant-baseline="middle"
              ${strokeAttr}
              ${filterAttr}
            >${overlay.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</text>
          </svg>`;

          processedImage = processedImage.composite([
            {
              input: Buffer.from(svg),
              gravity: 'northwest',
            },
          ]);
        }
      }

      // Convert to buffer for upload
      let processedBuffer = await processedImage.png().toBuffer();

      // Apply freemium watermark as the very last step (after all edits)
      if (options?.applyFreemiumWatermark) {
        processedBuffer = await applyFreemiumWatermark(processedBuffer);
      }

      // Try Cloudinary upload first, fail closed in production-like environments
      try {
        const storage = getStorageService();
        const isAvailable = await storage.isAvailable();

        if (isAvailable) {
          const uploadResult = await storage.uploadProcessedImage(
            processedBuffer,
            thumbnailId
          );
          logger.info('Processed image uploaded to Cloudinary', {
            publicId: uploadResult.publicId,
          });
          return uploadResult.secureUrl;
        }
      } catch (cloudinaryError) {
        if (isProductionLike()) {
          logger.error(
            'Cloudinary upload failed in production; refusing local disk fallback',
            cloudinaryError instanceof Error
              ? cloudinaryError
              : new Error(String(cloudinaryError))
          );
          throw new Error('Processed image storage unavailable');
        }
        logger.warn('Cloudinary upload failed, falling back to local storage', {
          error: String(cloudinaryError),
        });
      }

      if (isProductionLike()) {
        throw new Error('Processed image storage unavailable');
      }

      // Fallback: Save locally (development only)
      const outputFilename = `processed_${thumbnailId}_${Date.now()}.png`;
      const outputPath = path.join(processedImagesDir, outputFilename);
      await fs.writeFile(outputPath, processedBuffer);
      logger.info('Processed image saved locally', { outputPath });

      return outputPath;
    } catch (error) {
      logger.error(
        'Error processing image',
        error instanceof Error ? error : new Error(String(error))
      );
      if (
        error instanceof Error &&
        error.message === 'Processed image storage unavailable'
      ) {
        throw error;
      }
      throw new Error('Failed to process image');
    }
  }

  /**
   * Apply the same edits to multiple images
   * @param imageUrls Array of URLs for the source images
   * @param edits The edit parameters to apply to all images
   * @param thumbnailIds Array of IDs for the thumbnails (used for filenames)
   * @returns Array of paths to the processed images
   */
  async batchApplyEditsToImages(
    imageUrls: string[],
    edits: ImageEdits,
    thumbnailIds: string[]
  ): Promise<string[]> {
    try {
      const processedImagePaths: string[] = [];

      // Process each image with the same edits
      for (let i = 0; i < imageUrls.length; i++) {
        const imageUrl = imageUrls[i];
        const thumbnailId = thumbnailIds[i];
        if (!imageUrl) {
          throw new Error(`Image URL at index ${i} is required`);
        }
        if (!thumbnailId) {
          throw new Error(`Thumbnail ID at index ${i} is required`);
        }
        const imagePath = await this.applyEditsToImage(
          imageUrl,
          edits,
          thumbnailId
        );
        processedImagePaths.push(imagePath);
      }

      return processedImagePaths;
    } catch (error) {
      logger.error(
        'Error processing batch of images',
        error instanceof Error ? error : new Error(String(error))
      );
      throw new Error('Failed to process batch of images');
    }
  }

  /**
   * Fetch image buffer from URL
   * @param imageUrl The URL of the image to fetch
   * @returns Buffer containing the image data
   */
  private async fetchImageBuffer(imageUrl: string): Promise<Buffer> {
    if (process.env.NODE_ENV === 'test') {
      return Buffer.from('test');
    }

    if (imageUrl.startsWith('data:')) {
      const base64Data = imageUrl.split(',')[1] ?? '';
      return Buffer.from(base64Data, 'base64');
    }

    // Allow localhost/127.0.0.1 only during local development
    if (isDevelopmentEnv()) {
      try {
        const parsed = new URL(imageUrl);
        const host = parsed.hostname.toLowerCase();
        if (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          (host === 'localhost' || host === '127.0.0.1')
        ) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15_000);
          timer.unref?.();
          try {
            const response = await fetch(imageUrl, {
              signal: controller.signal,
              headers: { 'User-Agent': 'ThumPiks/1.0' },
            });
            if (!response.ok) {
              throw new Error(`Failed to fetch URL (${response.status})`);
            }
            return Buffer.from(await response.arrayBuffer());
          } finally {
            clearTimeout(timer);
          }
        }
      } catch (err) {
        if (
          err instanceof Error &&
          err.message.startsWith('Failed to fetch URL')
        ) {
          throw err;
        }
      }
    }

    const { buffer } = await safeFetchExternalUrl(imageUrl, {
      allowHttp: isDevelopmentEnv(),
      timeoutMs: 15_000,
      maxBytes: 25 * 1024 * 1024,
      headers: { 'User-Agent': 'ThumPiks/1.0' },
    });
    return buffer;
  }

  /**
   * Get the URL for a processed image
   * @param imagePath The path or URL to the processed image
   * @returns The URL to access the processed image
   */
  getProcessedImageUrl(imagePath: string): string {
    if (imagePath.startsWith('https://') || imagePath.startsWith('http://')) {
      return imagePath;
    }
    const filename = path.basename(imagePath);
    return `/processed-images/${filename}`;
  }

  /**
   * Get list of available filters
   * @returns Array of filter names
   */
  getAvailableFilters(): string[] {
    return [
      'none',
      'grayscale',
      'sepia',
      'vintage',
      'blackAndWhite',
      'invert',
      'blur',
      'sharpen',
      'emboss',
      'edgeDetect',
    ];
  }
}
