import DOMPurify from 'dompurify';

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
 * Sanitize SVG markup before passing it to dangerouslySetInnerHTML.
 */
export function sanitizeSvg(rawSvg: string): string {
  if (typeof rawSvg !== 'string') {
    return '';
  }
  return DOMPurify.sanitize(rawSvg, SVG_SANITIZE_CONFIG);
}
