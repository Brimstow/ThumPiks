import React from 'react';
import type { RailMode } from '../hooks/useRailLayout';

interface RailModeToggleProps {
  railMode: RailMode;
  onChange: (mode: RailMode) => void;
  className?: string;
}

/**
 * Segmented pill control for switching the right tool rail between
 * Adaptive (context-driven micro-panels) and Classic (6-tab sidebar).
 */
export const RailModeToggle: React.FC<RailModeToggleProps> = ({
  railMode,
  onChange,
  className = '',
}) => {
  return (
    <div
      className={`editor-mode-toggle rail-mode-toggle ${className}`}
      role="tablist"
      aria-label="Tool rail mode"
    >
      <button
        type="button"
        role="tab"
        aria-selected={railMode === 'adaptive'}
        className={`editor-mode-toggle__option ${railMode === 'adaptive' ? 'editor-mode-toggle__option--active' : ''}`}
        onClick={() => onChange('adaptive')}
        title="Adaptive rail — Context-aware micro-panels + pinned Layers strip"
        aria-label="Adaptive rail"
      >
        <span className="editor-mode-toggle__indicator" />
        Adaptive
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={railMode === 'classic'}
        className={`editor-mode-toggle__option ${railMode === 'classic' ? 'editor-mode-toggle__option--active' : ''}`}
        onClick={() => onChange('classic')}
        title="Classic rail — Original 6-tab sidebar"
        aria-label="Classic rail"
      >
        <span className="editor-mode-toggle__indicator" />
        Classic
      </button>
    </div>
  );
};

export default RailModeToggle;
