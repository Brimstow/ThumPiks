import {
  canvasPointToLayerLocal,
  layerLocalToCanvasPoint,
  localBboxToCanvasTransform,
} from '../layerCoordinateMap';
import type { LayerTransform } from '../../types/editor.types';

const baseTransform: LayerTransform = {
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

describe('layerCoordinateMap', () => {
  it('maps scaled 1280x720 source bbox accurately onto 1920x1080 canvas', () => {
    const mapped = localBboxToCanvasTransform(
      { x: 100, y: 200, width: 320, height: 180 },
      baseTransform,
      { width: 1280, height: 720 }
    );

    expect(mapped.x).toBeCloseTo(150, 1);
    expect(mapped.y).toBeCloseTo(300, 1);
    expect(mapped.width).toBeCloseTo(480, 1);
    expect(mapped.height).toBeCloseTo(270, 1);
    expect(mapped.rotation).toBe(0);
  });

  it('round-trips rotated and scaled layers within < 0.5px error', () => {
    const rotated: LayerTransform = {
      x: 420,
      y: 180,
      width: 600,
      height: 400,
      rotation: 33,
      scaleX: 1.2,
      scaleY: 1.2,
      skewX: 0,
      skewY: 0,
    };
    const srcSize = { width: 300, height: 200 };
    const localOrig = { x: 87, y: 143 };

    const canvasPt = layerLocalToCanvasPoint(localOrig, rotated, srcSize);
    const roundTrip = canvasPointToLayerLocal(canvasPt, rotated, srcSize);

    expect(roundTrip.x).toBeCloseTo(localOrig.x, 1);
    expect(roundTrip.y).toBeCloseTo(localOrig.y, 1);
  });

  it('preserves parent rotation and aligns center for recursive sub-grabs', () => {
    const parent: LayerTransform = {
      x: 500,
      y: 250,
      width: 400,
      height: 400,
      rotation: 90,
      scaleX: 1,
      scaleY: 1,
      skewX: 0,
      skewY: 0,
    };
    const child = localBboxToCanvasTransform(
      { x: 0, y: 0, width: 100, height: 100 },
      parent,
      { width: 400, height: 400 }
    );

    expect(child.rotation).toBe(90);
    expect(child.width).toBe(100);
    expect(child.height).toBe(100);
    // Top-left local (50,50) rotated 90° CW around parent center (700,450) lands at (850, 300)
    expect(child.x + child.width / 2).toBeCloseTo(850, 1);
    expect(child.y + child.height / 2).toBeCloseTo(300, 1);
  });

  it('matches CanvasEngine pivot T(x+w/2,y+h/2) * R * S * T(-w/2,-h/2) on scaled & flipped layers', () => {
    const scaled: LayerTransform = {
      x: 200,
      y: 100,
      width: 400,
      height: 300,
      rotation: 35,
      scaleX: 1.5,
      scaleY: 0.75,
      skewX: 0,
      skewY: 0,
    };
    const srcSize = { width: 200, height: 150 };
    const localPt = { x: 40, y: 120 };

    // Reference CanvasEngine forward transform
    const cx = scaled.x + scaled.width / 2;
    const cy = scaled.y + scaled.height / 2;
    const ux = (localPt.x / srcSize.width) * scaled.width - scaled.width / 2;
    const uy = (localPt.y / srcSize.height) * scaled.height - scaled.height / 2;
    const sx = ux * scaled.scaleX;
    const sy = uy * scaled.scaleY;
    const rad = (scaled.rotation * Math.PI) / 180;
    const expectedCanvas = {
      x: cx + sx * Math.cos(rad) - sy * Math.sin(rad),
      y: cy + sx * Math.sin(rad) + sy * Math.cos(rad),
    };

    const actualCanvas = layerLocalToCanvasPoint(localPt, scaled, srcSize);
    expect(actualCanvas.x).toBeCloseTo(expectedCanvas.x, 3);
    expect(actualCanvas.y).toBeCloseTo(expectedCanvas.y, 3);

    const backToLocal = canvasPointToLayerLocal(actualCanvas, scaled, srcSize);
    expect(backToLocal.x).toBeCloseTo(localPt.x, 3);
    expect(backToLocal.y).toBeCloseTo(localPt.y, 3);

    // Negative horizontal flip (scaleX: -1)
    const flipped: LayerTransform = { ...scaled, scaleX: -1, scaleY: 1, rotation: 0 };
    const flippedCanvas = layerLocalToCanvasPoint({ x: 50, y: 75 }, flipped, srcSize);
    // local x=50 is -100px from center -> flipped to +100px -> cx + 100 = 500
    expect(flippedCanvas.x).toBeCloseTo(500, 3);
    const flippedBack = canvasPointToLayerLocal(flippedCanvas, flipped, srcSize);
    expect(flippedBack.x).toBeCloseTo(50, 3);

    // Child bbox center aligns without double-scaling half-dimensions
    const child = localBboxToCanvasTransform({ x: 40, y: 110, width: 20, height: 20 }, scaled, srcSize);
    const childCenter = { x: child.x + child.width / 2, y: child.y + child.height / 2 };
    const expectedChildCenter = layerLocalToCanvasPoint({ x: 50, y: 120 }, scaled, srcSize);
    expect(childCenter.x).toBeCloseTo(expectedChildCenter.x, 1);
    expect(childCenter.y).toBeCloseTo(expectedChildCenter.y, 1);
  });
});
