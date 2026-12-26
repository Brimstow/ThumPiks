import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';

const svgWindow = new JSDOM('').window;
const svgPurify = createDOMPurify(
  svgWindow as unknown as Parameters<typeof createDOMPurify>[0]
);

const SVG_SANITIZE_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: [
    'script',
    'foreignObject',
    'iframe',
    'object',
    'embed',
    'audio',
    'video',
    'animate',
    'set',
    'animateTransform',
    'animateMotion',
  ],
  FORBID_ATTR: [
    'onload',
    'onerror',
    'onclick',
    'onmouseover',
    'onmouseout',
    'onfocus',
    'onblur',
    'onbegin',
    'onend',
    'onrepeat',
  ],
  ALLOW_UNKNOWN_PROTOCOLS: false,
};

const SAFE_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/;

const FUNCIRI_ATTRS = new Set([
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
]);

const DANGEROUS_CSS_RE =
  /@import|expression\s*\(|-moz-binding|behavior\s*:|javascript\s*:|vbscript\s*:/i;

/**
 * 3-pass CSS normalizer per CSS Syntax Level 3 §4.3.7:
 * 1. Strip CSS comments.
 * 2. Decode backslash escapes (with safe Unicode code-point clamping).
 * 3. Strip CSS comments again and ASCII control characters.
 */
function normalizeCssForInspection(css: string): string {
  const withoutComments1 = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const decoded = withoutComments1
    .replace(/\\(?:\r\n|[\r\n\f])/g, '')
    .replace(
      /\\([0-9a-fA-F]{1,6})(?:\r\n|[\t\n\f\r ])?/g,
      (_match, hex: string) => {
        const cp = parseInt(hex, 16);
        if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return '\uFFFD';
        }
        return String.fromCodePoint(cp);
      }
    )
    .replace(/\\([^\r\n\f])/g, '$1');
  return decoded
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/[\u0000-\u001f]/g, ''); // eslint-disable-line no-control-regex
}

function sanitizeCssValue(
  css: string,
  mode: 'style' | 'funciri'
): string | null {
  const normalized = normalizeCssForInspection(css);
  if (DANGEROUS_CSS_RE.test(normalized)) {
    return null;
  }

  // Detect unclosed url( tokens after normalization
  const urlOpenCount = (normalized.match(/url\s*\(/gi) || []).length;
  const urlClosedCount = (normalized.match(/url\s*\([^)]*\)/gi) || []).length;
  if (urlOpenCount !== urlClosedCount) {
    return null;
  }

  let keptSafeUrl = false;
  const sanitized = normalized.replace(
    /url\s*\(([^)]*)\)/gi,
    (_match, rawTarget: string) => {
      let target = rawTarget.trim();
      if (
        (target.startsWith("'") && target.endsWith("'")) ||
        (target.startsWith('"') && target.endsWith('"'))
      ) {
        target = target.slice(1, -1).trim();
      }
      if (SAFE_FRAGMENT_RE.test(target)) {
        keptSafeUrl = true;
        return `url(${target})`;
      }
      return 'none';
    }
  );

  if (mode === 'funciri' && urlClosedCount > 0 && !keptSafeUrl) {
    return null;
  }

  const trimmed = sanitized.trim();
  return trimmed || null;
}

// Register hooks ONCE on the isolated svgPurify instance (never mutates global DOMPurify).
svgPurify.addHook('uponSanitizeAttribute', (_node, data) => {
  const attrName = data.attrName.toLowerCase();
  if (attrName === 'href' || attrName === 'xlink:href') {
    const val = (data.attrValue || '').trim();
    if (!SAFE_FRAGMENT_RE.test(val)) {
      data.keepAttr = false;
    }
    return;
  }

  if (attrName === 'style' && data.attrValue) {
    const cleaned = sanitizeCssValue(data.attrValue, 'style');
    if (!cleaned) {
      data.keepAttr = false;
    } else {
      data.attrValue = cleaned;
    }
    return;
  }

  if (FUNCIRI_ATTRS.has(attrName) && data.attrValue) {
    const normalized = normalizeCssForInspection(data.attrValue);
    if (/url\s*\(/i.test(normalized) || DANGEROUS_CSS_RE.test(normalized)) {
      const cleaned = sanitizeCssValue(data.attrValue, 'funciri');
      if (!cleaned) {
        data.keepAttr = false;
      } else {
        data.attrValue = cleaned;
      }
    }
  }
});

svgPurify.addHook('uponSanitizeElement', node => {
  if (node.nodeName?.toLowerCase() === 'style' && node.textContent) {
    node.textContent = sanitizeCssValue(node.textContent, 'style') ?? '';
  }
});

function hasDisallowedSvgConstruct(rawSvg: string): boolean {
  return (
    rawSvg.includes('\0') ||
    /<!ENTITY/i.test(rawSvg) ||
    /<!DOCTYPE\b[^>]*\[/i.test(rawSvg)
  );
}

/**
 * Strip safe leading SVG prologues (UTF-8 BOM, whitespace, XML declarations,
 * comments, and DTD-free `<!DOCTYPE svg ...>` declarations).
 */
export function stripLeadingSvgPrologue(rawSvg: string): string {
  let cursor = rawSvg.replace(/^\uFEFF/, '');
  let changed = true;
  while (changed) {
    changed = false;
    const trimmed = cursor.trimStart();
    if (trimmed.length !== cursor.length) {
      cursor = trimmed;
      changed = true;
    }
    const next = cursor
      .replace(/^<\?xml[^>]*\?>/i, '')
      .replace(/^<!--[\s\S]*?-->/, '')
      .replace(/^<!DOCTYPE\s+svg\b[^>]*>/i, '');
    if (next.length !== cursor.length) {
      cursor = next;
      changed = true;
    }
  }
  return cursor;
}

/**
 * Sanitize untrusted SVG markup before persistence or rendering to prevent
 * stored cross-site scripting (XSS).
 */
export function sanitizeSvg(rawSvg: string): string {
  if (typeof rawSvg !== 'string') {
    return '';
  }
  if (hasDisallowedSvgConstruct(rawSvg)) {
    return '';
  }
  return svgPurify.sanitize(rawSvg, SVG_SANITIZE_CONFIG);
}

/**
 * Strictly validate and sanitize SVG markup for uploaded brand logos.
 * Throws on empty/invalid inputs, NUL bytes, XXE (`<!ENTITY`), internal DTD
 * subsets, or non-`<svg>` roots. Ensures the root `<svg>` element carries
 * `xmlns="http://www.w3.org/2000/svg"`.
 */
export function sanitizeSvgStrict(rawSvg: string): string {
  if (typeof rawSvg !== 'string' || !rawSvg.trim()) {
    throw new Error('Invalid SVG content');
  }
  if (hasDisallowedSvgConstruct(rawSvg)) {
    throw new Error('Disallowed SVG construct detected');
  }

  // Strip DTD-free DOCTYPE/XML/comment prologues before DOMPurify so
  // Illustrator/Figma exports pass consistently.
  const withoutPrologue = stripLeadingSvgPrologue(rawSvg);
  const sanitized = svgPurify.sanitize(withoutPrologue, SVG_SANITIZE_CONFIG);
  const cleaned = stripLeadingSvgPrologue(sanitized);

  if (!/^<svg[\s>]/i.test(cleaned)) {
    throw new Error('Invalid SVG root element');
  }

  if (!/^<svg\b[^>]*\bxmlns\s*=/i.test(cleaned)) {
    return cleaned.replace(
      /^<svg\b/i,
      '<svg xmlns="http://www.w3.org/2000/svg"'
    );
  }

  return cleaned;
}
