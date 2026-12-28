import fs from 'fs';
import path from 'path';

const clientSrc = path.resolve(__dirname, '..', '..');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(clientSrc, relPath), 'utf8');
}

describe('Accessibility contrast & reduced-motion tokens', () => {
  it('defines a global prefers-reduced-motion rule inside @layer base in index.css', () => {
    const css = readSrc('index.css');
    const layerBaseIdx = css.indexOf('@layer base');
    expect(layerBaseIdx).toBeGreaterThanOrEqual(0);

    const layerBaseBlock = css.slice(layerBaseIdx);
    const reducedIdx = layerBaseBlock.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedIdx).toBeGreaterThanOrEqual(0);

    // Ensure the media query sits inside the @layer base block (before its closing brace at depth 0)
    let depth = 0;
    let closingIdx = -1;
    for (let i = layerBaseBlock.indexOf('{'); i < layerBaseBlock.length; i++) {
      if (layerBaseBlock[i] === '{') depth++;
      else if (layerBaseBlock[i] === '}') {
        depth--;
        if (depth === 0) {
          closingIdx = i;
          break;
        }
      }
    }
    expect(closingIdx).toBeGreaterThan(reducedIdx);

    const reducedSection = layerBaseBlock.slice(reducedIdx, closingIdx);
    expect(reducedSection).toContain('*');
    expect(reducedSection).toContain('*::before');
    expect(reducedSection).toContain('*::after');
    expect(reducedSection).toContain('animation-duration: 0.01ms !important');
    expect(reducedSection).toContain('animation-delay: 0ms !important');
    expect(reducedSection).toContain('animation-iteration-count: 1 !important');
    expect(reducedSection).toContain('transition-duration: 0.01ms !important');
    expect(reducedSection).toContain('transition-delay: 0ms !important');
    expect(reducedSection).toContain('scroll-behavior: auto !important');
  });

  it('wraps App in Framer Motion MotionConfig reducedMotion="user"', () => {
    const appTsx = readSrc('App.tsx');
    expect(appTsx).toMatch(/import\s*\{[^}]*\bMotionConfig\b[^}]*\}\s*from\s*['"]framer-motion['"]/);
    expect(appTsx).toContain('<MotionConfig reducedMotion="user">');
    expect(appTsx).toContain('</MotionConfig>');
  });

  it('raises ThumbnailStudio muted/secondary text tokens and defines AA accent bg/text tokens', () => {
    const css = readSrc('components/editor/ThumbnailStudio.css');

    const mutedMatch = css.match(/--editor-text-muted:\s*oklch\(([0-9.]+)/);
    expect(mutedMatch).not.toBeNull();
    expect(parseFloat(mutedMatch![1])).toBeGreaterThanOrEqual(0.68);

    const secondaryMatch = css.match(/--editor-text-secondary:\s*oklch\(([0-9.]+)/);
    expect(secondaryMatch).not.toBeNull();
    expect(parseFloat(secondaryMatch![1])).toBeGreaterThanOrEqual(0.78);

    expect(css).toContain('--editor-accent-bg: #1d4ed8;');
    expect(css).toMatch(/--editor-accent-text:\s*oklch\(0\.78\s+0\.14\s+250\)/);
  });

  it('uses AA contrast backgrounds/foregrounds in EditorModeToggle.css, AICommandBar.css, and ChatPanel.css', () => {
    const modeCss = readSrc('features/editor-mode/components/EditorModeToggle.css');
    expect(modeCss).toMatch(/\.editor-mode-toggle__option--active\s*\{[^}]*#1d4ed8/);

    const cmdCss = readSrc('components/editor/components/AICommandBar.css');
    expect(cmdCss).toMatch(/\.ai-command-trigger-shortcut\s*\{[^}]*var\(--editor-text-muted/);

    const chatCss = readSrc('features/ai-chat/components/ChatPanel.css');
    expect(chatCss).not.toMatch(/(?:^|[\s;{])color:\s*var\(--editor-accent\)\s*;/m);
    expect(chatCss).not.toMatch(/\.chat-section__empty-hint\s*\{[^}]*opacity\s*:/);
  });
});
