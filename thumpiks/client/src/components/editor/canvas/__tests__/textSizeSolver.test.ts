import { solveGrabbedTextLayer } from '../textSizeSolver';
import type { LayerTransform } from '../../types/editor.types';

const canvasTransform: LayerTransform = {
  x: 0,
  y: 0,
  width: 1920,
  height: 1080,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  skewX: 0,
  skewY: 0,
};

describe('textSizeSolver', () => {
  it('converts an OCR block into a native PR #38 TextLayer with outerStroke and hardShadow', () => {
    const layer = solveGrabbedTextLayer(
      {
        text: 'stop paying',
        bounds: { x: 80, y: 120, width: 520, height: 140 },
        fontFamily: 'Anton',
        fontWeight: 900,
        fontStyle: 'normal',
        textAlign: 'left',
        isUppercase: true,
        rotationDeg: -3,
        fill: '#ffe600',
        stroke: '#000000',
        strokeWidth: 8,
        hasShadow: true,
        confidence: 0.97,
      },
      canvasTransform,
      { width: 1280, height: 720 }
    );

    expect(layer.type).toBe('text');
    expect(layer.content).toBe('STOP PAYING');
    expect(layer.fontFamily).toBe('Anton');
    expect(layer.outerStroke).toBe(true);
    expect(layer.fill).toBe('#ffe600');
    expect(layer.stroke).toBe('#000000');
    expect(layer.strokeWidth).toBe(12); // 8 * 1.5 scale
    expect(layer.hardShadow).toBeTruthy();
    expect(layer.transform.x).toBeCloseTo(120, 1);
    expect(layer.transform.y).toBeCloseTo(180, 1);
    expect(layer.transform.width).toBeCloseTo(780, 1);
    expect(layer.transform.rotation).toBe(-3);
    expect(layer.fontSize).toBeGreaterThanOrEqual(48);
  });
});
