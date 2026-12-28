/**
 * Deterministic YouTube Feed-Mock Contact Sheet Service (Dogfood Completion PR).
 *
 * Generates a 1280×860 PNG comparing the thumbnail at real YouTube feed sizes
 * (320×180 desktop & 168×94 mobile) on BOTH dark (#0F0F0F) and light (#FFFFFF)
 * surfaces with authentic bottom-right duration pills and truncated titles.
 *
 * Reuses `exportThumbnailForUser` first (so ownership, soft-delete, and
 * free-tier watermarking are identical to `/export`) and wraps only the
 * subsequent contact-sheet render in `withExportSemaphore` to avoid nested
 * semaphore deadlock.
 */

import sharp from 'sharp';
import { Resvg } from '@resvg/resvg-js';
import {
  BUNDLED_FONT_FILES,
  escapeXml,
} from './thumbnail-layered-compositor.service';
import {
  exportThumbnailForUser,
  withExportSemaphore,
} from './thumbnail-export.service';

if (typeof sharp.cache === 'function') {
  sharp.cache(false);
}
if (typeof sharp.concurrency === 'function') {
  sharp.concurrency(1);
}

export const FEED_MOCK_WIDTH = 1280;
export const FEED_MOCK_HEIGHT = 860;

export interface RenderFeedMockParams {
  thumbnailBuffer: Buffer;
  title?: string | undefined;
  duration?: string | undefined;
}

export interface ExportFeedMockResult {
  buffer: Buffer;
  filename: string;
  width: number;
  height: number;
}

export function truncateWithEllipsis(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean || !Number.isFinite(maxChars) || maxChars <= 0) return '';
  const limit = Math.floor(maxChars);
  const chars = Array.from(clean);
  if (chars.length <= limit) return clean;
  if (limit <= 3) return '.'.repeat(limit);
  const budget = limit - 3;
  const slice = chars.slice(0, budget).join('');
  const lastSpace = slice.lastIndexOf(' ');
  const boundary =
    lastSpace >= Math.floor(budget * 0.4) ? slice.slice(0, lastSpace) : slice;
  const trimmed = boundary.replace(/[,.:;\-–—\s]+$/, '').trim();
  return `${trimmed || slice.trimEnd()}...`;
}

function safeTitle(raw: string | undefined): string {
  const clean = (raw ?? 'Your Video Title').replace(/\s+/g, ' ').trim();
  return clean || 'Your Video Title';
}

function safeDuration(raw: string | undefined): string {
  const clean = (raw ?? '12:34').replace(/[^0-9:]/g, '').slice(0, 8);
  return clean || '12:34';
}

function durationPillSvg(
  rightX: number,
  bottomY: number,
  label: string,
  fontSize: number
): string {
  const padX = fontSize >= 12 ? 6 : 4;
  const h = fontSize + 6;
  const w = Math.max(32, Math.round(label.length * fontSize * 0.62 + padX * 2));
  const x = rightX - w;
  const y = bottomY - h;
  return (
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="#000000" fill-opacity="0.86" />` +
    `<text x="${x + w / 2}" y="${y + fontSize + 1}" text-anchor="middle" ` +
    `font-family="Montserrat" font-size="${fontSize}" font-weight="700" fill="#FFFFFF">${escapeXml(label)}</text>`
  );
}

function buildFeedMockSectionSvg(
  yOffset: number,
  isDark: boolean,
  title: string,
  duration: string
): string {
  const bg = isDark ? '#0F0F0F' : '#FFFFFF';
  const fg = isDark ? '#F5F5F5' : '#0F0F0F';
  const muted = isDark ? '#CFCFCF' : '#525252';
  const placeholder = isDark ? '#232323' : '#E5E7EB';
  const border = isDark ? '#303030' : '#D1D5DB';
  const heading = isDark
    ? 'YOUTUBE DARK FEED — 320x180 (DESKTOP) & 168x94 (MOBILE)'
    : 'YOUTUBE LIGHT FEED — 320x180 (DESKTOP) & 168x94 (MOBILE)';

  const parts: string[] = [
    `<rect x="0" y="${yOffset}" width="${FEED_MOCK_WIDTH}" height="430" fill="${bg}" />`,
    `<text x="40" y="${yOffset + 38}" font-family="Montserrat" font-size="15" font-weight="700" fill="${muted}">${escapeXml(heading)}</text>`,
    // Desktop neighbor left placeholder
    `<rect x="40" y="${yOffset + 62}" width="320" height="180" rx="10" fill="${placeholder}" stroke="${border}" stroke-width="1" />`,
    `<text x="200" y="${yOffset + 157}" text-anchor="middle" font-family="Montserrat" font-size="13" fill="${muted}">Neighbor Video</text>`,
    `<rect x="40" y="${yOffset + 256}" width="240" height="14" rx="4" fill="${placeholder}" />`,
    `<rect x="40" y="${yOffset + 278}" width="160" height="12" rx="4" fill="${placeholder}" />`,
    // Center highlight desktop 320x180 label + caption (thumbnail composited separately)
    `<rect x="392" y="${yOffset + 58}" width="328" height="188" rx="12" fill="none" stroke="#3B82F6" stroke-width="3" />`,
    durationPillSvg(712, yOffset + 238, duration, 12),
    `<text x="396" y="${yOffset + 270}" font-family="Montserrat" font-size="14" font-weight="700" fill="${fg}">${escapeXml(truncateWithEllipsis(title, 42))}</text>`,
    `<text x="396" y="${yOffset + 290}" font-family="Montserrat" font-size="12" fill="${muted}">Your Channel • 42K views • 2 hours ago</text>`,
    // Desktop neighbor right placeholder
    `<rect x="744" y="${yOffset + 62}" width="320" height="180" rx="10" fill="${placeholder}" stroke="${border}" stroke-width="1" />`,
    `<text x="904" y="${yOffset + 157}" text-anchor="middle" font-family="Montserrat" font-size="13" fill="${muted}">Neighbor Video</text>`,
    `<rect x="744" y="${yOffset + 256}" width="240" height="14" rx="4" fill="${placeholder}" />`,
    `<rect x="744" y="${yOffset + 278}" width="160" height="12" rx="4" fill="${placeholder}" />`,
    // Mobile 168x94 card on right column
    `<text x="1088" y="${yOffset + 54}" font-family="Montserrat" font-size="12" font-weight="700" fill="${muted}">MOBILE 168x94</text>`,
    `<rect x="1084" y="${yOffset + 62}" width="176" height="102" rx="8" fill="none" stroke="#3B82F6" stroke-width="2" />`,
    durationPillSvg(1252, yOffset + 156, duration, 10),
    `<text x="1088" y="${yOffset + 182}" font-family="Montserrat" font-size="12" font-weight="700" fill="${fg}">${escapeXml(truncateWithEllipsis(title, 22))}</text>`,
    `<text x="1088" y="${yOffset + 198}" font-family="Montserrat" font-size="11" fill="${muted}">Your Channel</text>`,
    // Footer safe-zone cue
    `<text x="40" y="${yOffset + 398}" font-family="Montserrat" font-size="12" fill="${muted}">Verify: text legible at 168x94 • key subject &amp; headline clear of bottom-right ${escapeXml(duration)} pill</text>`,
  ];

  return parts.join('');
}

export async function renderYouTubeFeedMockPng(
  params: RenderFeedMockParams
): Promise<Buffer> {
  const title = safeTitle(params.title);
  const duration = safeDuration(params.duration);

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${FEED_MOCK_WIDTH}" height="${FEED_MOCK_HEIGHT}" viewBox="0 0 ${FEED_MOCK_WIDTH} ${FEED_MOCK_HEIGHT}">` +
    buildFeedMockSectionSvg(0, true, title, duration) +
    buildFeedMockSectionSvg(430, false, title, duration) +
    `</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: FEED_MOCK_WIDTH },
    font: {
      fontFiles: BUNDLED_FONT_FILES,
      loadSystemFonts: false,
      defaultFontFamily: 'Montserrat',
    },
  });
  const baseSheetPng = Buffer.from(resvg.render().asPng());

  const [desktopBuf, mobileBuf] = await Promise.all([
    sharp(params.thumbnailBuffer, {
      failOn: 'error',
      limitInputPixels: 25_000_000,
    })
      .resize(320, 180, { fit: 'cover', position: 'centre' })
      .png()
      .toBuffer(),
    sharp(params.thumbnailBuffer, {
      failOn: 'error',
      limitInputPixels: 25_000_000,
    })
      .resize(168, 94, { fit: 'cover', position: 'centre' })
      .png()
      .toBuffer(),
  ]);

  // Overlay thumbnail cards first, then a tiny pill-only SVG on top so duration badge covers the corner authentically
  const pillsSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${FEED_MOCK_WIDTH}" height="${FEED_MOCK_HEIGHT}">` +
    durationPillSvg(712, 238, duration, 12) +
    durationPillSvg(1252, 156, duration, 10) +
    durationPillSvg(712, 668, duration, 12) +
    durationPillSvg(1252, 586, duration, 10) +
    `</svg>`;
  const pillsPng = Buffer.from(
    new Resvg(pillsSvg, {
      fitTo: { mode: 'width', value: FEED_MOCK_WIDTH },
      font: {
        fontFiles: BUNDLED_FONT_FILES,
        loadSystemFonts: false,
        defaultFontFamily: 'Montserrat',
      },
    })
      .render()
      .asPng()
  );

  return sharp(baseSheetPng)
    .composite([
      { input: desktopBuf, left: 396, top: 62 },
      { input: mobileBuf, left: 1088, top: 66 },
      { input: desktopBuf, left: 396, top: 492 },
      { input: mobileBuf, left: 1088, top: 496 },
      { input: pillsPng, left: 0, top: 0 },
    ])
    .png({ compressionLevel: 6, force: true })
    .toBuffer();
}

export async function exportFeedMockForUser(
  userId: string,
  thumbnailId: string,
  options: { title?: string | undefined; duration?: string | undefined } = {}
): Promise<ExportFeedMockResult> {
  // Reuse exportThumbnailForUser FIRST (acquires & releases semaphore internally)
  const exported = await exportThumbnailForUser(userId, thumbnailId, {
    width: 1280,
    height: 720,
    format: 'png',
  });

  const buffer = await withExportSemaphore(() =>
    renderYouTubeFeedMockPng({
      thumbnailBuffer: exported.buffer,
      title: options.title,
      duration: options.duration,
    })
  );

  const safeId =
    thumbnailId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'mock';
  return {
    buffer,
    filename: `feed-mock-${safeId}.png`,
    width: FEED_MOCK_WIDTH,
    height: FEED_MOCK_HEIGHT,
  };
}
