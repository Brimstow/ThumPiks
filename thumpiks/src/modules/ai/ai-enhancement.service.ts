import sharp from 'sharp';
import { promises as fs } from 'fs';
import path from 'path';
import { logger } from '../../utils/logger';
import { getStorageService } from '../storage';
import { isDevelopmentEnv, isProductionLike } from '../../utils/env';
import { safeFetchExternalUrl } from '../../utils/safe-fetch.util';

// Define type for TensorFlow.js
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TensorFlow = any;

// Try to import TensorFlow.js, but handle if it fails
let tf: TensorFlow | null = null;
try {
  tf = require('@tensorflow/tfjs-node');
} catch (error) {
  logger.warn('TensorFlow.js not available, AI features will be limited', {
    error: String(error),
  });
}

// Define tensor types
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tensor3D = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tensor4D = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tensor2D = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tensor = any;

// Ensure the processed images directory exists in non-production environments
const processedImagesDir = path.join(__dirname, '../../../processed-images');
if (!isProductionLike() && typeof fs !== 'undefined' && fs.mkdir) {
  fs.mkdir(processedImagesDir, { recursive: true }).catch(err => {
    logger.error(
      'Failed to create processed images directory',
      err instanceof Error ? err : new Error(String(err))
    );
  });
}

export class AIEnhancementService {
  private initialized = false;

  constructor() {
    // Initialize TensorFlow.js if available
    if (tf) {
      this.initialize();
    }
  }

  /**
   * Initialize the AI enhancement service
   */
  private async initialize() {
    try {
      // Warm up TensorFlow.js
      if (tf?.ready) {
        await tf.ready();
        logger.info('TensorFlow.js initialized successfully');
        this.initialized = true;
      }
    } catch (error) {
      logger.error(
        'Failed to initialize TensorFlow.js',
        error instanceof Error ? error : new Error(String(error))
      );
    }
  }

  /**
   * Apply style transfer to an image
   * @param imageUrl The URL of the source image
   * @param styleType The type of style to apply
   * @param thumbnailId The ID of the thumbnail (used for filename)
   * @returns The path to the processed image
   */
  async applyStyleTransfer(
    imageUrl: string,
    styleType: string,
    thumbnailId: string
  ): Promise<string> {
    if (!this.initialized || !tf) {
      // Fallback to simple image processing with Sharp if TensorFlow.js is not available
      return this.applySimpleStyleTransfer(imageUrl, styleType, thumbnailId);
    }

    try {
      // Fetch the image buffer
      const imageBuffer = await this.fetchImageBuffer(imageUrl);

      // Convert to tensor
      const imageTensor = tf.node.decodeImage(imageBuffer, 3) as Tensor3D;

      // Apply style transfer based on type
      let styledTensor: Tensor3D;

      switch (styleType.toLowerCase()) {
        case 'impressionist':
          styledTensor = await this.applyImpressionistStyle(imageTensor);
          break;
        case 'cubist':
          styledTensor = await this.applyCubistStyle(imageTensor);
          break;
        case 'expressionist':
          styledTensor = await this.applyExpressionistStyle(imageTensor);
          break;
        case 'surrealist':
          styledTensor = await this.applySurrealistStyle(imageTensor);
          break;
        case 'pop-art':
          styledTensor = await this.applyPopArtStyle(imageTensor);
          break;
        default:
          // If no specific style, just return the original image
          styledTensor = imageTensor;
      }

      // Convert tensor back to image buffer
      const styledBuffer = await tf.node.encodePng(styledTensor);

      // Clean up tensors
      imageTensor.dispose();
      styledTensor.dispose();

      // Generate output filename
      const outputFilename = `styled_${thumbnailId}_${styleType}_${Date.now()}.png`;
      return await this.saveProcessedOutput(
        Buffer.from(styledBuffer),
        thumbnailId,
        outputFilename
      );
    } catch (error) {
      logger.error(
        'Error applying style transfer',
        error instanceof Error ? error : new Error(String(error))
      );
      throw new Error(
        `Failed to apply style transfer: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Fallback method for style transfer using Sharp when TensorFlow.js is not available
   * @param imageUrl The URL of the source image
   * @param styleType The type of style to apply
   * @param thumbnailId The ID of the thumbnail (used for filename)
   * @returns The path to the processed image
   */
  private async applySimpleStyleTransfer(
    imageUrl: string,
    styleType: string,
    thumbnailId: string
  ): Promise<string> {
    try {
      // Fetch the image buffer
      const imageBuffer = await this.fetchImageBuffer(imageUrl);

      // Apply style transfer based on type using Sharp
      let styledBuffer: Buffer;

      switch (styleType.toLowerCase()) {
        case 'impressionist':
          styledBuffer = await this.applySimpleImpressionistStyle(imageBuffer);
          break;
        case 'cubist':
          styledBuffer = await this.applySimpleCubistStyle(imageBuffer);
          break;
        case 'expressionist':
          styledBuffer = await this.applySimpleExpressionistStyle(imageBuffer);
          break;
        case 'surrealist':
          styledBuffer = await this.applySimpleSurrealistStyle(imageBuffer);
          break;
        case 'pop-art':
          styledBuffer = await this.applySimplePopArtStyle(imageBuffer);
          break;
        default:
          // If no specific style, just return the original image
          styledBuffer = imageBuffer;
      }

      // Generate output filename
      const outputFilename = `styled_${thumbnailId}_${styleType}_${Date.now()}.png`;
      return await this.saveProcessedOutput(
        styledBuffer,
        thumbnailId,
        outputFilename
      );
    } catch (error) {
      logger.error(
        'Error applying simple style transfer',
        error instanceof Error ? error : new Error(String(error))
      );
      throw new Error(
        `Failed to apply simple style transfer: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Enhance image quality using AI techniques
   * @param imageUrl The URL of the source image
   * @param enhancementType The type of enhancement to apply
   * @param thumbnailId The ID of the thumbnail (used for filename)
   * @returns The path to the processed image
   */
  async enhanceImage(
    imageUrl: string,
    enhancementType: string,
    thumbnailId: string
  ): Promise<string> {
    try {
      // Fetch the image buffer
      const imageBuffer = await this.fetchImageBuffer(imageUrl);

      // Apply enhancement based on type
      let enhancedBuffer: Buffer;

      switch (enhancementType.toLowerCase()) {
        case 'super-resolution':
          enhancedBuffer = await this.applySuperResolution(imageBuffer);
          break;
        case 'denoise':
          enhancedBuffer = await this.applyDenoise(imageBuffer);
          break;
        case 'deblur':
          enhancedBuffer = await this.applyDeblur(imageBuffer);
          break;
        case 'color-enhance':
          enhancedBuffer = await this.applyColorEnhance(imageBuffer);
          break;
        case 'sharpen':
          enhancedBuffer = await this.applyAIEnhancedSharpen(imageBuffer);
          break;
        default:
          // If no specific enhancement, just return the original image
          enhancedBuffer = imageBuffer;
      }

      // Generate output filename
      const outputFilename = `enhanced_${thumbnailId}_${enhancementType}_${Date.now()}.png`;
      return await this.saveProcessedOutput(
        enhancedBuffer,
        thumbnailId,
        outputFilename
      );
    } catch (error) {
      logger.error(
        'Error enhancing image',
        error instanceof Error ? error : new Error(String(error))
      );
      throw new Error(
        `Failed to enhance image: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Apply impressionist style using Sharp
   * @param imageBuffer The input image buffer
   * @returns The styled image buffer
   */
  private async applySimpleImpressionistStyle(
    imageBuffer: Buffer
  ): Promise<Buffer> {
    // Apply a soft blur and enhance saturation to simulate brush strokes
    return await sharp(imageBuffer)
      .blur(2)
      .modulate({ saturation: 1.3 })
      .toBuffer();
  }

  /**
   * Apply cubist style using Sharp
   * @param imageBuffer The input image buffer
   * @returns The styled image buffer
   */
  private async applySimpleCubistStyle(imageBuffer: Buffer): Promise<Buffer> {
    // Reduce resolution and apply strong contrast to create geometric effects
    return await sharp(imageBuffer)
      .resize({ width: 320, height: 180 }) // Low resolution
      .resize({ width: 1280, height: 720 }) // Back to original size
      .modulate({ brightness: 1.2 })
      .toBuffer();
  }

  /**
   * Apply expressionist style using Sharp
   * @param imageBuffer The input image buffer
   * @returns The styled image buffer
   */
  private async applySimpleExpressionistStyle(
    imageBuffer: Buffer
  ): Promise<Buffer> {
    // Apply color shifts and contrast enhancements for emotional intensity
    return await sharp(imageBuffer)
      .modulate({ saturation: 1.5, brightness: 1.1, hue: 15 })
      .gamma(1.2)
      .toBuffer();
  }

  /**
   * Apply surrealist style using Sharp
   * @param imageBuffer The input image buffer
   * @returns The styled image buffer
   */
  private async applySimpleSurrealistStyle(
    imageBuffer: Buffer
  ): Promise<Buffer> {
    // Apply dreamy blur and color inversion for fantastical effects
    return await sharp(imageBuffer)
      .blur(3)
      .negate()
      .modulate({ saturation: 0.8 })
      .toBuffer();
  }

  /**
   * Apply pop art style using Sharp
   * @param imageBuffer The input image buffer
   * @returns The styled image buffer
   */
  private async applySimplePopArtStyle(imageBuffer: Buffer): Promise<Buffer> {
    // Enhance colors and apply posterization-like effect for bold, contrasting effects
    return await sharp(imageBuffer)
      .modulate({ saturation: 1.5, brightness: 1.2 })
      .threshold(128) // Simple thresholding to create a high-contrast effect
      .toBuffer();
  }

  /**
   * Apply impressionist style to an image
   * @param imageTensor The input image tensor
   * @returns The styled image tensor
   */
  private async applyImpressionistStyle(
    imageTensor: Tensor3D
  ): Promise<Tensor3D> {
    // For demonstration purposes, we'll apply a combination of effects
    // that approximate an impressionist style

    // Convert to float and normalize
    let styledTensor: Tensor3D = imageTensor.toFloat().div(255) as Tensor3D;

    // Apply a soft blur to simulate brush strokes
    const [height, width] = styledTensor.shape;
    const resized1: Tensor3D = tf.image.resizeBilinear(styledTensor, [
      Math.floor(height / 2),
      Math.floor(width / 2),
    ]) as Tensor3D;
    const resized2: Tensor3D = tf.image.resizeBilinear(resized1, [
      height,
      width,
    ]) as Tensor3D;
    styledTensor = resized2;

    // Enhance saturation to make colors more vibrant
    const mean: Tensor = styledTensor.mean([0, 1], true);
    styledTensor = styledTensor.sub(mean).mul(1.2).add(mean) as Tensor3D;

    // Clamp values to [0, 1] range
    styledTensor = styledTensor.clipByValue(0, 1) as Tensor3D;

    // Convert back to integer format
    styledTensor = styledTensor.mul(255).cast('int32') as Tensor3D;

    return styledTensor;
  }

  /**
   * Apply cubist style to an image
   * @param imageTensor The input image tensor
   * @returns The styled image tensor
   */
  private async applyCubistStyle(imageTensor: Tensor3D): Promise<Tensor3D> {
    // For demonstration purposes, we'll apply a combination of effects
    // that approximate a cubist style

    // Convert to float and normalize
    let styledTensor: Tensor3D = imageTensor.toFloat().div(255) as Tensor3D;

    // Apply a strong contrast enhancement
    styledTensor = tf.pow(styledTensor, 0.7) as Tensor3D;

    // Apply a grid-like effect by reducing resolution and then upsampling
    const [height, width] = styledTensor.shape;
    const resized1: Tensor3D = tf.image.resizeBilinear(styledTensor, [
      Math.floor(height / 4),
      Math.floor(width / 4),
    ]) as Tensor3D;
    const resized2: Tensor3D = tf.image.resizeBilinear(resized1, [
      height,
      width,
    ]) as Tensor3D;
    styledTensor = resized2;

    // Clamp values to [0, 1] range
    styledTensor = styledTensor.clipByValue(0, 1) as Tensor3D;

    // Convert back to integer format
    styledTensor = styledTensor.mul(255).cast('int32') as Tensor3D;

    return styledTensor;
  }

  /**
   * Apply expressionist style to an image
   * @param imageTensor The input image tensor
   * @returns The styled image tensor
   */
  private async applyExpressionistStyle(
    imageTensor: Tensor3D
  ): Promise<Tensor3D> {
    // For demonstration purposes, we'll apply a combination of effects
    // that approximate an expressionist style

    // Convert to float and normalize
    let styledTensor: Tensor3D = imageTensor.toFloat().div(255) as Tensor3D;

    // Apply a strong color shift
    const channels: Tensor[] = tf.split(styledTensor, 3, 2);
    const redChannel: Tensor = channels[0].mul(1.3).clipByValue(0, 1);
    const greenChannel: Tensor = channels[1].mul(0.8).clipByValue(0, 1);
    const blueChannel: Tensor = channels[2].mul(1.1).clipByValue(0, 1);
    const stacked: Tensor = tf.stack(
      [redChannel, greenChannel, blueChannel],
      2
    );
    styledTensor = stacked.squeeze([3]) as Tensor3D;

    // Apply a strong contrast enhancement
    styledTensor = tf.pow(styledTensor, 0.8) as Tensor3D;

    // Clamp values to [0, 1] range
    styledTensor = styledTensor.clipByValue(0, 1) as Tensor3D;

    // Convert back to integer format
    styledTensor = styledTensor.mul(255).cast('int32') as Tensor3D;

    return styledTensor;
  }

  /**
   * Apply surrealist style to an image
   * @param imageTensor The input image tensor
   * @returns The styled image tensor
   */
  private async applySurrealistStyle(imageTensor: Tensor3D): Promise<Tensor3D> {
    // For demonstration purposes, we'll apply a combination of effects
    // that approximate a surrealist style

    // Convert to float and normalize
    let styledTensor: Tensor3D = imageTensor.toFloat().div(255) as Tensor3D;

    // Apply a dreamy blur effect
    const kernel: Tensor2D = tf.tensor2d([
      [1 / 16, 1 / 8, 1 / 16],
      [1 / 8, 1 / 4, 1 / 8],
      [1 / 16, 1 / 8, 1 / 16],
    ]);

    // Apply convolution for blur
    const expandedTensor: Tensor4D = styledTensor.expandDims(0) as Tensor4D;
    const expandedKernel: Tensor4D = kernel
      .expandDims(2)
      .expandDims(3)
      .tile([1, 1, 3, 1]) as Tensor4D;
    const convolved: Tensor4D = tf.conv2d(
      expandedTensor,
      expandedKernel,
      [1, 1],
      'same'
    ) as Tensor4D;
    styledTensor = convolved.squeeze([0]) as Tensor3D;

    // Apply a color inversion effect
    styledTensor = tf.sub(1, styledTensor) as Tensor3D;

    // Clamp values to [0, 1] range
    styledTensor = styledTensor.clipByValue(0, 1) as Tensor3D;

    // Convert back to integer format
    styledTensor = styledTensor.mul(255).cast('int32') as Tensor3D;

    return styledTensor;
  }

  /**
   * Apply pop art style to an image
   * @param imageTensor The input image tensor
   * @returns The styled image tensor
   */
  private async applyPopArtStyle(imageTensor: Tensor3D): Promise<Tensor3D> {
    // For demonstration purposes, we'll apply a combination of effects
    // that approximate a pop art style

    // Convert to float and normalize
    let styledTensor: Tensor3D = imageTensor.toFloat().div(255) as Tensor3D;

    // Apply a strong color enhancement
    const channels: Tensor[] = tf.split(styledTensor, 3, 2);
    const redChannel: Tensor = tf.pow(channels[0], 0.9);
    const greenChannel: Tensor = tf.pow(channels[1], 0.9);
    const blueChannel: Tensor = tf.pow(channels[2], 0.9);
    const stacked: Tensor = tf.stack(
      [redChannel, greenChannel, blueChannel],
      2
    );
    styledTensor = stacked.squeeze([3]) as Tensor3D;

    // Apply a posterization effect by reducing color depth
    styledTensor = tf.round(styledTensor.mul(8)).div(8) as Tensor3D;

    // Clamp values to [0, 1] range
    styledTensor = styledTensor.clipByValue(0, 1) as Tensor3D;

    // Convert back to integer format
    styledTensor = styledTensor.mul(255).cast('int32') as Tensor3D;

    return styledTensor;
  }

  /**
   * Apply super resolution enhancement
   * @param imageBuffer The input image buffer
   * @returns The enhanced image buffer
   */
  private async applySuperResolution(imageBuffer: Buffer): Promise<Buffer> {
    // For demonstration purposes, we'll use Sharp to upscale the image
    // In a real implementation, you would use a trained super-resolution model

    const enhancedImage = await sharp(imageBuffer)
      .resize({ width: 2560, height: 1440 }) // 2x upscale
      .sharpen()
      .toBuffer();

    return enhancedImage;
  }

  /**
   * Apply denoise enhancement
   * @param imageBuffer The input image buffer
   * @returns The enhanced image buffer
   */
  private async applyDenoise(imageBuffer: Buffer): Promise<Buffer> {
    // Use Sharp to apply noise reduction
    const enhancedImage = await sharp(imageBuffer)
      .median(3) // Apply median filter for noise reduction
      .toBuffer();

    return enhancedImage;
  }

  /**
   * Apply deblur enhancement
   * @param imageBuffer The input image buffer
   * @returns The enhanced image buffer
   */
  private async applyDeblur(imageBuffer: Buffer): Promise<Buffer> {
    // Use Sharp to apply unsharp masking for deblurring
    const enhancedImage = await sharp(imageBuffer)
      .sharpen({ sigma: 1.5 }) // Simplified sharpening
      .toBuffer();

    return enhancedImage;
  }

  /**
   * Apply color enhancement
   * @param imageBuffer The input image buffer
   * @returns The enhanced image buffer
   */
  private async applyColorEnhance(imageBuffer: Buffer): Promise<Buffer> {
    // Use Sharp to enhance colors
    const enhancedImage = await sharp(imageBuffer)
      .modulate({ saturation: 1.2, brightness: 1.1 })
      .normalize()
      .toBuffer();

    return enhancedImage;
  }

  /**
   * Apply AI-enhanced sharpening
   * @param imageBuffer The input image buffer
   * @returns The enhanced image buffer
   */
  private async applyAIEnhancedSharpen(imageBuffer: Buffer): Promise<Buffer> {
    // Use Sharp to apply advanced sharpening
    const enhancedImage = await sharp(imageBuffer)
      .sharpen({ sigma: 1.5 }) // Simplified sharpening
      .convolve({
        width: 3,
        height: 3,
        kernel: [-1, -1, -1, -1, 9, -1, -1, -1, -1],
      })
      .toBuffer();

    return enhancedImage;
  }

  /**
   * Persist processed output via Cloudinary when available; fail closed in production.
   */
  private async saveProcessedOutput(
    buffer: Buffer,
    thumbnailId: string,
    outputFilename: string
  ): Promise<string> {
    try {
      const storage = getStorageService();
      const isAvailable = await storage.isAvailable();
      if (isAvailable) {
        const uploadResult = await storage.uploadProcessedImage(
          buffer,
          thumbnailId
        );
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

    const outputPath = path.join(processedImagesDir, outputFilename);
    await fs.writeFile(outputPath, buffer);
    return outputPath;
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
   * Get list of available styles
   * @returns Array of style names
   */
  getAvailableStyles(): string[] {
    return [
      'impressionist',
      'cubist',
      'expressionist',
      'surrealist',
      'pop-art',
    ];
  }

  /**
   * Get list of available enhancements
   * @returns Array of enhancement names
   */
  getAvailableEnhancements(): string[] {
    return [
      'super-resolution',
      'denoise',
      'deblur',
      'color-enhance',
      'sharpen',
    ];
  }
}
