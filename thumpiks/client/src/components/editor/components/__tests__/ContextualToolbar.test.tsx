import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import ContextualToolbar from '../ContextualToolbar';
import type { ImageLayer } from '../../types/editor.types';

const mockGetFlatConfig = jest.fn();

jest.mock('../../../../features/ai-tools', () => ({
  useModelTiers: () => ({
    getFlatConfig: mockGetFlatConfig,
  }),
}));

const imageLayer: ImageLayer = {
  id: 'img-1',
  name: 'Background',
  type: 'image',
  visible: true,
  locked: false,
  opacity: 100,
  blendMode: 'normal',
  transform: {
    x: 0,
    y: 0,
    width: 1280,
    height: 720,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    skewX: 0,
    skewY: 0,
  },
  effects: [],
  src: 'https://example.com/img.png',
  originalWidth: 1280,
  originalHeight: 720,
  filters: {
    brightness: 100,
    contrast: 100,
    saturation: 100,
    hue: 0,
    blur: 0,
    sharpen: 0,
    noise: 0,
    sepia: 0,
    grayscale: 0,
    invert: 0,
  },
};

describe('ContextualToolbar', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('transitions cleanly between empty and selected states (Rules of Hooks)', () => {
    mockGetFlatConfig.mockReturnValue(null);

    const { rerender } = render(
      <ContextualToolbar
        selectedLayers={[]}
        layerBounds={null}
        canvasZoom={1}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
      />
    );

    expect(screen.queryByText('Decompose')).not.toBeInTheDocument();

    rerender(
      <ContextualToolbar
        selectedLayers={[imageLayer]}
        layerBounds={{ x: 0, y: 0, width: 640, height: 360 }}
        canvasZoom={1}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
      />
    );

    expect(screen.getByText('Decompose')).toBeInTheDocument();
  });

  it('derives smart decompose, magic grab, and grab text tooltip ranges from server config', () => {
    const prices: Record<string, number> = {
      decompose: 14,
      'decompose-multi': 16,
      'decompose-full': 18,
      'magic-grab-cutout': 3,
      'magic-grab': 12,
      'grab-text-ocr': 2,
      'grab-text': 10,
    };
    mockGetFlatConfig.mockImplementation((id: string) =>
      id in prices ? { credits: prices[id] } : null
    );

    render(
      <ContextualToolbar
        selectedLayers={[imageLayer]}
        layerBounds={{ x: 0, y: 0, width: 640, height: 360 }}
        canvasZoom={1}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
      />
    );

    expect(screen.getByRole('button', { name: 'Decompose' })).toHaveAttribute(
      'title',
      'Smart Decompose into cutouts + clean plate (14-18 credits)'
    );
    expect(screen.getByRole('button', { name: 'Magic Grab' })).toHaveAttribute(
      'title',
      'Grab an object or sub-element onto its own layer (3-12 credits)'
    );
    expect(screen.getByRole('button', { name: 'Grab Text' })).toHaveAttribute(
      'title',
      'Convert baked text into editable TextLayers (2-10 credits)'
    );
  });

  it('omits credit ranges when server config is unavailable', () => {
    mockGetFlatConfig.mockReturnValue(null);

    render(
      <ContextualToolbar
        selectedLayers={[imageLayer]}
        layerBounds={{ x: 0, y: 0, width: 640, height: 360 }}
        canvasZoom={1}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
      />
    );

    expect(screen.getByRole('button', { name: 'Decompose' })).toHaveAttribute(
      'title',
      'Smart Decompose into cutouts + clean plate'
    );
    expect(screen.getByRole('button', { name: 'Magic Grab' })).toHaveAttribute(
      'title',
      'Grab an object or sub-element onto its own layer'
    );
    expect(screen.getByRole('button', { name: 'Grab Text' })).toHaveAttribute(
      'title',
      'Convert baked text into editable TextLayers'
    );
  });
});
