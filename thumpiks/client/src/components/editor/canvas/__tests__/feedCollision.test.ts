import {
  detectFeedCollisions,
  evaluateTitleTruncation,
  getYouTubeDangerZonesScaled,
} from '../feedCollision';
import type { ImageLayer, TextLayer } from '../../types/editor.types';

describe('feedCollision', () => {
  it('scales YouTube duration danger zone accurately for 168x94 worst-case occlusion', () => {
    const zones = getYouTubeDangerZonesScaled(1280, 720, '12:34');
    const badge = zones[0];
    expect(badge.width).toBeGreaterThanOrEqual(180);
    expect(badge.height).toBeGreaterThanOrEqual(105);

    const longZones = getYouTubeDangerZonesScaled(1280, 720, '1:05:22');
    expect(longZones[0].width).toBeGreaterThan(badge.width);
  });

  it('flags text overlapping bottom-right duration badge and ignores safe text', () => {
    const safeText: TextLayer = {
      id: 'safe',
      name: 'Safe Headline',
      type: 'text',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: { x: 40, y: 40, width: 500, height: 150, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
      effects: [],
      content: 'STOP CODING',
      fontFamily: 'Anton',
      fontSize: 96,
      fontWeight: 900,
      fontStyle: 'normal',
      textAlign: 'left',
      verticalAlign: 'top',
      fill: '#FFFFFF',
      letterSpacing: 0,
      lineHeight: 0.95,
      textDecoration: 'none',
      textTransform: 'uppercase',
    };
    const badText: TextLayer = {
      ...safeText,
      id: 'bad',
      name: 'Corner Badge Text',
      transform: { x: 1000, y: 580, width: 260, height: 120, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    };
    const fullBg: ImageLayer = {
      id: 'bg',
      name: 'Background',
      type: 'image',
      visible: true,
      locked: true,
      opacity: 100,
      blendMode: 'normal',
      transform: { x: 0, y: 0, width: 1280, height: 720, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
      effects: [],
      src: 'data:image/png;base64,',
      originalWidth: 1280,
      originalHeight: 720,
      filters: { brightness: 100, contrast: 100, saturation: 100, hue: 0, blur: 0, sharpen: 0, noise: 0, sepia: 0, grayscale: 0, invert: 0 },
    };

    const warnings = detectFeedCollisions([fullBg, safeText, badText], 1280, 720, '12:34');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].layerId).toBe('bad');
    expect(warnings[0].severity).toBe('high');
  });

  it('evaluates title truncation thresholds at 50 and 70 characters', () => {
    expect(evaluateTitleTruncation('Short Punchy Title').level).toBe('ok');
    expect(evaluateTitleTruncation('A'.repeat(58)).level).toBe('sidebar-warning');
    expect(evaluateTitleTruncation('A'.repeat(75)).level).toBe('desktop-truncated');
  });

  it('uses accurate 168x94 badge ratios and catches rotated layer overlap', () => {
    const zones = getYouTubeDangerZonesScaled(1280, 720, '12:34');
    expect(zones[0].width).toBe(Math.round(1280 * (44 / 168)));
    expect(zones[0].height).toBe(Math.round(720 * (24 / 94)));

    const hourZones = getYouTubeDangerZonesScaled(1280, 720, '1:23:45');
    expect(hourZones[0].width).toBe(Math.round(1280 * (52 / 168)));

    // Center placed above badge vertically, but 90deg rotation makes tall arm reach down into badge
    const rotatedLayer: TextLayer = {
      id: 'rot',
      name: 'Rotated Arm',
      type: 'text',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: { x: 850, y: 460, width: 420, height: 80, rotation: 90, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
      effects: [],
      content: 'LONG',
      fontFamily: 'Anton',
      fontSize: 48,
      fontWeight: 900,
      fontStyle: 'normal',
      textAlign: 'center',
      verticalAlign: 'middle',
      fill: '#FFFFFF',
      letterSpacing: 0,
      lineHeight: 1,
      textDecoration: 'none',
      textTransform: 'uppercase',
    };
    const warnings = detectFeedCollisions([rotatedLayer], 1280, 720, '12:34');
    expect(warnings.some((w) => w.layerId === 'rot')).toBe(true);
  });
});
