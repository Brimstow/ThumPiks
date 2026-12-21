import DOMPurify from 'isomorphic-dompurify';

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

/**
 * Sanitize untrusted SVG markup before persistence or rendering to prevent
 * stored cross-site scripting (XSS).
 */
export function sanitizeSvg(rawSvg: string): string {
  if (typeof rawSvg !== 'string') {
    return '';
  }
  return DOMPurify.sanitize(rawSvg, SVG_SANITIZE_CONFIG);
}
