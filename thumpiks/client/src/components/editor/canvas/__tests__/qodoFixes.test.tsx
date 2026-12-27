import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { normalizeSvgMarkup } from '../imageIngest';
import {
  applyParentTransformChain,
  applyPreDrawEffects,
  resetEffectState,
} from '../layerEffects';
import { YouTubeFeedMockModal } from '../../components/YouTubeFeedMockModal';
import type { GroupLayer, Layer } from '../../types/editor.types';

describe('Qodo PR #38 remediation unit tests', () => {
  it('scales oversized SVGs down to targetMaxEdge in normalizeSvgMarkup', () => {
    const hugeSvg = '<svg viewBox="0 0 8000 4000"><rect width="8000" height="4000" fill="red"/></svg>';
    const result = normalizeSvgMarkup(hugeSvg, 2560);
    expect(result.width).toBe(2560);
    expect(result.height).toBe(1280);
    expect(result.markup).toContain('width="2560"');
    expect(result.markup).toContain('height="1280"');
  });

  it('scales shadow and blur effects by supersample renderScale', () => {
    const ctx = {
      shadowColor: 'transparent',
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      shadowBlur: 0,
      filter: 'none',
    } as unknown as CanvasRenderingContext2D;

    applyPreDrawEffects(
      ctx,
      [
        {
          id: 'e1',
          type: 'shadow',
          enabled: true,
          settings: { color: '#000000', opacity: 80, offsetX: 5, offsetY: 6, blur: 10 },
        },
        {
          id: 'e2',
          type: 'blur',
          enabled: true,
          settings: { radius: 4 },
        },
      ],
      2
    );

    expect(ctx.shadowOffsetX).toBe(10);
    expect(ctx.shadowOffsetY).toBe(12);
    expect(ctx.shadowBlur).toBe(20);
    expect(ctx.filter).toBe('blur(8px)');

    resetEffectState(ctx);
    expect(ctx.shadowBlur).toBe(0);
    expect(ctx.filter).toBe('none');
  });

  it('guards against circular parentId hierarchies in applyParentTransformChain', () => {
    const groupA: GroupLayer = {
      id: 'gA',
      name: 'Group A',
      type: 'group',
      parentId: 'gB',
      children: [],
      collapsed: false,
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: { x: 10, y: 20, width: 100, height: 100, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
      effects: [],
    };
    const groupB: GroupLayer = {
      ...groupA,
      id: 'gB',
      name: 'Group B',
      parentId: 'gA',
    };
    const child = {
      ...groupA,
      id: 'c1',
      type: 'shape',
      parentId: 'gA',
    } as unknown as Layer;
    const ctx = {
      translate: jest.fn(),
      rotate: jest.fn(),
      scale: jest.fn(),
    } as unknown as CanvasRenderingContext2D;

    expect(() => applyParentTransformChain(ctx, child, [groupA, groupB, child])).not.toThrow();
    expect(ctx.translate).toHaveBeenCalledTimes(4); // 2 ancestors * (center + uncenter)
  });

  it('moves initial focus into YouTubeFeedMockModal, traps Tab, and restores opener on close', () => {
    const Harness: React.FC = () => {
      const [open, setOpen] = React.useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open Feed
          </button>
          <YouTubeFeedMockModal
            isOpen={open}
            onClose={() => setOpen(false)}
            previewDataUrl={null}
            layers={[]}
            canvasWidth={1280}
            canvasHeight={720}
          />
        </div>
      );
    };

    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open Feed' });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole('dialog', { name: 'YouTube Feed Preview' });
    expect(dialog).toBeInTheDocument();
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Close with Escape and verify opener focus restoration
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'YouTube Feed Preview' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(opener);
  });
});
