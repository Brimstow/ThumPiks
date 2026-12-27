import {
  computeResizedLayerUpdates,
  computeRotatedAngle,
  getHandlePositions,
  hitTestHandles,
  hitTestRotatedBox,
  shouldHideSideHandles,
} from '../transformHandles';
import type { TextLayer } from '../../types/editor.types';

const baseTransform = {
  x: 100,
  y: 100,
  width: 200,
  height: 100,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  skewX: 0,
  skewY: 0,
};

describe('transformHandles', () => {
  it('returns 8 resize handles plus 1 top rotate handle', () => {
    const handles = getHandlePositions(baseTransform);
    expect(handles).toHaveLength(9);
    const se = handles.find((h) => h.id === 'se');
    expect(se).toEqual({ id: 'se', x: 300, y: 200 });
    const rot = handles.find((h) => h.id === 'rotate');
    expect(rot?.x).toBeCloseTo(200, 3);
    expect(rot?.y).toBeLessThan(100);
  });

  it('hit-tests handles and rotated bounding box accurately', () => {
    expect(hitTestHandles(302, 198, baseTransform, 10)).toBe('se');
    expect(hitTestHandles(200, 72, baseTransform, 10)).toBe('rotate');
    expect(hitTestHandles(200, 150, baseTransform, 10)).toBeNull();
    expect(hitTestRotatedBox(200, 150, baseTransform)).toBe(true);
    expect(hitTestRotatedBox(50, 50, baseTransform)).toBe(false);
  });

  it('snaps rotation to 15 degree increments when shift is held', () => {
    // Center is (200, 150); pointing straight right = +90 deg
    expect(computeRotatedAngle(baseTransform, 300, 150, false)).toBeCloseTo(90, 1);
    expect(computeRotatedAngle(baseTransform, 298, 158, true) % 15).toBe(0);
  });

  it('scales TextLayer fontSize proportionally on corner resize without distorting scaleX/scaleY', () => {
    const layer: TextLayer = {
      id: 't1',
      name: 'Title',
      type: 'text',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: { ...baseTransform },
      effects: [],
      content: 'BOOM',
      fontFamily: 'Anton',
      fontSize: 50,
      fontWeight: 900,
      fontStyle: 'normal',
      textAlign: 'center',
      verticalAlign: 'top',
      fill: '#fff',
      letterSpacing: 0,
      lineHeight: 1,
      textDecoration: 'none',
      textTransform: 'uppercase',
    };

    const updates = computeResizedLayerUpdates(
      layer,
      baseTransform,
      50,
      'se',
      500,
      300,
      false
    ) as Partial<TextLayer>;

    expect(updates.transform?.width).toBeCloseTo(400, 1);
    expect(updates.transform?.height).toBeCloseTo(200, 1);
    expect(updates.transform?.scaleX).toBe(1);
    expect(updates.transform?.scaleY).toBe(1);
    expect(updates.fontSize).toBe(100);
  });

  it('hides side handles for curved text and keeps 4 corners plus rotate', () => {
    const curvedLayer: TextLayer = {
      id: 't2',
      name: 'Curved',
      type: 'text',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: { ...baseTransform },
      effects: [],
      content: 'ARC',
      fontFamily: 'Anton',
      fontSize: 50,
      fontWeight: 900,
      fontStyle: 'normal',
      textAlign: 'center',
      verticalAlign: 'top',
      fill: '#fff',
      letterSpacing: 0,
      lineHeight: 1,
      textDecoration: 'none',
      textTransform: 'uppercase',
      curve: 45,
      warpType: 'none',
    };

    expect(shouldHideSideHandles(curvedLayer)).toBe(true);
    const handles = getHandlePositions(baseTransform, 28, true);
    expect(handles.map((h) => h.id)).toEqual(['nw', 'ne', 'se', 'sw', 'rotate']);
    expect(hitTestHandles(300, 150, baseTransform, 10, 28, true)).toBeNull();
  });

  it('switches flat TextLayer to fixed-width Area Text when dragging side handle', () => {
    const flatLayer: TextLayer = {
      id: 't3',
      name: 'Flat',
      type: 'text',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: { ...baseTransform },
      effects: [],
      content: 'HELLO',
      fontFamily: 'Anton',
      fontSize: 50,
      fontWeight: 900,
      fontStyle: 'normal',
      textAlign: 'left',
      verticalAlign: 'top',
      fill: '#fff',
      letterSpacing: 0,
      lineHeight: 1,
      textDecoration: 'none',
      textTransform: 'uppercase',
      autoWidth: true,
    };

    const updates = computeResizedLayerUpdates(
      flatLayer,
      baseTransform,
      50,
      'e',
      420,
      150,
      false
    ) as Partial<TextLayer>;

    expect(updates.autoWidth).toBe(false);
    expect(updates.transform?.width).toBeCloseTo(320, 1);
  });
});
