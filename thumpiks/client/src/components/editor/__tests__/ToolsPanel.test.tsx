import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { TooltipProvider } from '@radix-ui/react-tooltip';
import '@testing-library/jest-dom';
import ToolsPanel from '../panels/ToolsPanel';
import { useEditorStore } from '../../../stores/editorStore';
import type { ToolSettings, ToolType } from '../types/editor.types';

const defaultSettings: ToolSettings = {
  brush: { size: 10, color: '#ffffff', opacity: 100, hardness: 100 },
  eraser: { size: 20, opacity: 100, hardness: 100 },
  clone: { size: 20, opacity: 100, hardness: 100, aligned: true },
  gradient: { type: 'linear', colorStart: '#000000', colorEnd: '#ffffff', opacity: 100 },
  shape: { fill: '#3b82f6', stroke: '#ffffff', strokeWidth: 2, cornerRadius: 0 },
  text: {
    fontFamily: 'Inter',
    fontSize: 48,
    fontWeight: 700,
    fontStyle: 'normal',
    color: '#ffffff',
    align: 'center',
  },
  eyedropper: { sampleSize: 1 },
  crop: { aspectRatio: null },
};

function renderTools(activeTool: ToolType = 'select') {
  const onToolSelect = jest.fn();
  const onSettingsChange = jest.fn();
  const result = render(
    <TooltipProvider>
      <ToolsPanel
        activeTool={activeTool}
        toolSettings={defaultSettings}
        onToolSelect={onToolSelect}
        onSettingsChange={onSettingsChange}
      />
    </TooltipProvider>
  );
  return { ...result, onToolSelect, onSettingsChange };
}

describe('ToolsPanel', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useEditorStore.setState({ editorMode: 'pro' });
  });

  it('shows Eraser in Simple mode', () => {
    useEditorStore.setState({ editorMode: 'simple' });
    renderTools('select');

    expect(screen.getByRole('button', { name: /Eraser/i })).toBeInTheDocument();
  });

  it('shows Rectangle as an essential tool in Pro mode and unmounts advanced tools when collapsed', () => {
    renderTools('select');

    expect(screen.getByRole('button', { name: /Rectangle/i })).toBeInTheDocument();
    // Advanced tools should not be mounted (no hidden focusable tab stops)
    expect(screen.queryByRole('button', { name: /Ellipse/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Brush/i })).not.toBeInTheDocument();

    const moreToggle = screen.getByRole('button', { name: /Show \d+ more tools/i });
    expect(moreToggle).toHaveAttribute('type', 'button');
    expect(moreToggle).toHaveAttribute('aria-controls', 'tools-panel-advanced');
    expect(moreToggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(moreToggle);
    expect(moreToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: /Hide more tools/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ellipse/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Brush/i })).toBeInTheDocument();
  });

  it('auto-expands drawer when a shape drawer tool like ellipse is active in Pro mode', () => {
    renderTools('ellipse');

    expect(screen.getByRole('button', { name: /Ellipse/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Hide more tools/i })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
  });

  it('associates labels with settings inputs via htmlFor/id', () => {
    renderTools('rectangle');

    expect(screen.getByLabelText('Color')).toHaveAttribute('type', 'color');
    expect(screen.getByLabelText('Size')).toHaveAttribute('type', 'range');
    expect(screen.getByLabelText('Stroke')).toHaveAttribute('type', 'color');
  });

  it('marks inline CSS tooltip spans aria-hidden="true" in both Pro and Simple modes', () => {
    const { container, rerender } = renderTools('select');
    const proTooltips = container.querySelectorAll('.tool-button__tooltip');
    expect(proTooltips.length).toBeGreaterThan(0);
    proTooltips.forEach((el) => expect(el).toHaveAttribute('aria-hidden', 'true'));

    useEditorStore.setState({ editorMode: 'simple' });
    rerender(
      <TooltipProvider>
        <ToolsPanel
          activeTool="select"
          toolSettings={defaultSettings}
          onToolSelect={jest.fn()}
          onSettingsChange={jest.fn()}
        />
      </TooltipProvider>
    );
    const simpleTooltips = container.querySelectorAll('.tool-button__tooltip');
    expect(simpleTooltips.length).toBeGreaterThan(0);
    simpleTooltips.forEach((el) => expect(el).toHaveAttribute('aria-hidden', 'true'));
  });
});
