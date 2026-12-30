import crypto from 'crypto';

export const CUSTOM_FONT_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_CUSTOM_FONTS_PER_USER = 25;
export const MAX_SFNT_GLYPHS = 16_384;
export const MAX_SFNT_CMAP_SUBTABLES = 16;
export const MAX_SFNT_TABLES = 64;
export const CUSTOM_FONT_ALIAS_RE = /^tp_u_[a-f0-9]{16}$/;

export const ALLOWED_SFNT_TABLES: ReadonlySet<string> = new Set([
  'head',
  'hhea',
  'hmtx',
  'maxp',
  'name',
  'OS/2',
  'post',
  'cmap',
  'loca',
  'glyf',
  'cvt ',
  'fpgm',
  'prep',
  'CFF ',
  'kern',
  'GPOS',
  'GSUB',
  'GDEF',
  'vhea',
  'vmtx',
  'gasp',
  'VDMX',
  'hdmx',
  'LTSH',
]);

export const VARIABLE_FONT_TABLES: ReadonlySet<string> = new Set([
  'fvar',
  'gvar',
  'avar',
  'STAT',
  'cvar',
  'HVAR',
  'VVAR',
  'MVAR',
]);

const REQUIRED_COMMON_TABLES = [
  'head',
  'hhea',
  'hmtx',
  'maxp',
  'name',
  'OS/2',
  'post',
  'cmap',
] as const;

export type FontExploitSignal =
  | 'svg_xxe_payload'
  | 'worker_timeout_sigkill'
  | 'worker_oom_sigkill'
  | 'malformed_binary';

export class CustomFontError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly exploitSignal?: FontExploitSignal;

  constructor(
    code: string,
    message: string,
    statusCode = 422,
    exploitSignal?: FontExploitSignal
  ) {
    super(message);
    this.name = 'CustomFontError';
    this.code = code;
    this.statusCode = statusCode;
    if (exploitSignal) {
      this.exploitSignal = exploitSignal;
    }
  }
}

export interface SanitizedSfntResult {
  buffer: Buffer;
  format: 'ttf' | 'otf';
  sha256: string;
  glyphCount: number;
}

interface SfntTableRecord {
  tag: string;
  offset: number;
  length: number;
}

const HEAD_CHECKSUM_ADJUSTMENT_MAGIC = 0xb1b0afba;

function isValidTag(tag: string): boolean {
  if (tag.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const code = tag.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function calcTableChecksum(buf: Buffer): number {
  let sum = 0;
  const paddedLen = Math.ceil(buf.length / 4) * 4;
  for (let i = 0; i < paddedLen; i += 4) {
    let val = 0;
    for (let j = 0; j < 4; j++) {
      const idx = i + j;
      val = (val << 8) | (idx < buf.length ? buf[idx]! : 0);
    }
    sum = (sum + (val >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

function pad4(buf: Buffer): Buffer {
  const rem = buf.length % 4;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(4 - rem)]);
}

function encodeUtf16BE(text: string): Buffer {
  const out = Buffer.alloc(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    out.writeUInt16BE(text.charCodeAt(i), i * 2);
  }
  return out;
}

/**
 * Builds a minimal, deterministic OpenType `name` table (format 0) containing
 * only ASCII/UTF-16BE identifiers rewritten to the server-issued alias.
 * Ensures fontdb/resvg matches SVG `font-family` strictly to `tp_u_<16hex>`
 * with zero risk of shadowing bundled fonts or injecting CSS/SVG strings.
 */
function buildRewrittenNameTable(alias: string): Buffer {
  const entries: Array<{ nameID: number; value: string }> = [
    { nameID: 1, value: alias }, // Font Family
    { nameID: 2, value: 'Regular' }, // Font Subfamily
    { nameID: 3, value: `${alias}-Regular` }, // Unique ID
    { nameID: 4, value: alias }, // Full Font Name
    { nameID: 5, value: 'Version 1.0' }, // Version
    { nameID: 6, value: alias }, // PostScript Name
    { nameID: 16, value: alias }, // Typographic Family
  ];

  interface NameRecord {
    platformID: number;
    encodingID: number;
    languageID: number;
    nameID: number;
    data: Buffer;
  }

  const records: NameRecord[] = [];
  for (const entry of entries) {
    // Platform 1: Macintosh Roman (ASCII safe for our values)
    records.push({
      platformID: 1,
      encodingID: 0,
      languageID: 0,
      nameID: entry.nameID,
      data: Buffer.from(entry.value, 'ascii'),
    });
    // Platform 3: Windows Unicode BMP (en-US 0x0409)
    records.push({
      platformID: 3,
      encodingID: 1,
      languageID: 0x0409,
      nameID: entry.nameID,
      data: encodeUtf16BE(entry.value),
    });
  }

  // OpenType spec requires NameRecords sorted strictly by (platformID, encodingID, languageID, nameID)
  records.sort(
    (a, b) =>
      a.platformID - b.platformID ||
      a.encodingID - b.encodingID ||
      a.languageID - b.languageID ||
      a.nameID - b.nameID
  );

  const count = records.length;
  const headerLen = 6;
  const recordTableLen = count * 12;
  const stringStorageOffset = headerLen + recordTableLen;
  const stringParts: Buffer[] = [];
  const recordBuf = Buffer.alloc(recordTableLen);
  let cursor = 0;

  for (let i = 0; i < count; i++) {
    const rec = records[i]!;
    const base = i * 12;
    recordBuf.writeUInt16BE(rec.platformID, base);
    recordBuf.writeUInt16BE(rec.encodingID, base + 2);
    recordBuf.writeUInt16BE(rec.languageID, base + 4);
    recordBuf.writeUInt16BE(rec.nameID, base + 6);
    recordBuf.writeUInt16BE(rec.data.length, base + 8);
    recordBuf.writeUInt16BE(cursor, base + 10);
    stringParts.push(rec.data);
    cursor += rec.data.length;
  }

  const header = Buffer.alloc(headerLen);
  header.writeUInt16BE(0, 0); // format 0
  header.writeUInt16BE(count, 2);
  header.writeUInt16BE(stringStorageOffset, 4);

  return Buffer.concat([header, recordBuf, ...stringParts]);
}

function computeTableDirectoryParams(numTables: number): {
  searchRange: number;
  entrySelector: number;
  rangeShift: number;
} {
  let maxPow2 = 1;
  let entrySelector = 0;
  while (maxPow2 * 2 <= numTables) {
    maxPow2 *= 2;
    entrySelector += 1;
  }
  const searchRange = maxPow2 * 16;
  const rangeShift = numTables * 16 - searchRange;
  return { searchRange, entrySelector, rangeShift };
}

/**
 * Validates, policy-checks, strips disallowed tables, rewrites the internal
 * `name` table to `alias` (`tp_u_<16hex>`), and rebuilds an SFNT (.ttf/.otf)
 * binary with freshly recomputed per-table and `head.checkSumAdjustment` checksums.
 */
export function sanitizeAndRewriteSfntFont(
  inputBuffer: Buffer,
  alias: string
): SanitizedSfntResult {
  if (!CUSTOM_FONT_ALIAS_RE.test(alias)) {
    throw new CustomFontError(
      'INTERNAL_INVALID_ALIAS',
      'Internal error: invalid custom font alias.',
      500
    );
  }

  if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) {
    throw new CustomFontError(
      'INVALID_FONT_FILE',
      'Font file is empty.',
      400,
      'malformed_binary'
    );
  }

  if (inputBuffer.length > CUSTOM_FONT_MAX_BYTES) {
    throw new CustomFontError(
      'FONT_TOO_LARGE',
      'Font file must be 2 MB or smaller.',
      413
    );
  }

  if (inputBuffer.length < 12) {
    throw new CustomFontError(
      'INVALID_FONT_FORMAT',
      'Invalid font file. Please upload a static .ttf or .otf font.',
      400,
      'malformed_binary'
    );
  }

  const sfntVersion = inputBuffer.readUInt32BE(0);
  let format: 'ttf' | 'otf';
  if (sfntVersion === 0x00010000 || sfntVersion === 0x74727565) {
    format = 'ttf';
  } else if (sfntVersion === 0x4f54544f) {
    format = 'otf';
  } else if (
    sfntVersion === 0x774f4646 || // wOFF
    sfntVersion === 0x774f4632 || // wOF2
    sfntVersion === 0x74746366 // ttcf
  ) {
    throw new CustomFontError(
      'INVALID_FONT_FORMAT',
      'Only static .ttf and .otf font files are supported (WOFF, WOFF2, and TTC collections are not supported).',
      400
    );
  } else {
    throw new CustomFontError(
      'INVALID_FONT_FORMAT',
      'Invalid font file header. Please upload a static .ttf or .otf font.',
      400,
      'malformed_binary'
    );
  }

  const numTables = inputBuffer.readUInt16BE(4);
  if (numTables < 8 || numTables > MAX_SFNT_TABLES) {
    throw new CustomFontError(
      'INVALID_FONT_STRUCTURE',
      'Invalid font table count.',
      400,
      'malformed_binary'
    );
  }

  const dirEnd = 12 + numTables * 16;
  if (dirEnd > inputBuffer.length) {
    throw new CustomFontError(
      'INVALID_FONT_STRUCTURE',
      'Truncated font table directory.',
      400,
      'malformed_binary'
    );
  }

  const records: SfntTableRecord[] = [];
  const tableMap = new Map<string, SfntTableRecord>();

  for (let i = 0; i < numTables; i++) {
    const base = 12 + i * 16;
    const tag = inputBuffer.toString('ascii', base, base + 4);
    const offset = inputBuffer.readUInt32BE(base + 8);
    const length = inputBuffer.readUInt32BE(base + 12);

    if (!isValidTag(tag)) {
      throw new CustomFontError(
        'INVALID_FONT_STRUCTURE',
        'Invalid table tag in font file.',
        400,
        'malformed_binary'
      );
    }
    if (tableMap.has(tag)) {
      throw new CustomFontError(
        'INVALID_FONT_STRUCTURE',
        'Duplicate table tag in font file.',
        400,
        'malformed_binary'
      );
    }
    if (
      offset < dirEnd ||
      length === 0 ||
      offset > inputBuffer.length ||
      length > inputBuffer.length - offset
    ) {
      throw new CustomFontError(
        'INVALID_FONT_STRUCTURE',
        'Corrupt table bounds in font file.',
        400,
        'malformed_binary'
      );
    }

    const rec: SfntTableRecord = { tag, offset, length };
    records.push(rec);
    tableMap.set(tag, rec);
  }

  // Reject overlapping table byte ranges
  const byOffset = [...records].sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < byOffset.length; i++) {
    const prev = byOffset[i - 1]!;
    const curr = byOffset[i]!;
    if (prev.offset + prev.length > curr.offset) {
      throw new CustomFontError(
        'INVALID_FONT_STRUCTURE',
        'Overlapping table ranges detected in font file.',
        400,
        'malformed_binary'
      );
    }
  }

  // Check SVG table for XXE / DOCTYPE exploit payloads before rejecting
  const svgTable = tableMap.get('SVG ');
  if (svgTable) {
    const svgText = inputBuffer
      .subarray(svgTable.offset, svgTable.offset + svgTable.length)
      .toString('latin1')
      .toLowerCase();
    if (svgText.includes('<!doctype') || svgText.includes('<!entity')) {
      throw new CustomFontError(
        'FONT_SECURITY_REJECTED',
        'Font file rejected by security validation.',
        422,
        'svg_xxe_payload'
      );
    }
    throw new CustomFontError(
      'UNSUPPORTED_SVG_FONT',
      'OpenType-SVG color fonts are not supported. Please upload a static outline .ttf or .otf font.',
      422
    );
  }

  // Reject variable fonts cleanly (benign creator mistake — no SecOps alert)
  for (const varTag of VARIABLE_FONT_TABLES) {
    if (tableMap.has(varTag)) {
      throw new CustomFontError(
        'VARIABLE_FONT_NOT_SUPPORTED',
        'Variable fonts are not supported; please upload a static .ttf or .otf font.',
        422
      );
    }
  }

  // Verify required tables
  for (const reqTag of REQUIRED_COMMON_TABLES) {
    if (!tableMap.has(reqTag)) {
      throw new CustomFontError(
        'INVALID_FONT_STRUCTURE',
        `Font file is missing required table (${reqTag.trim()}).`,
        400,
        'malformed_binary'
      );
    }
  }
  if (format === 'ttf') {
    if (!tableMap.has('loca') || !tableMap.has('glyf')) {
      throw new CustomFontError(
        'INVALID_FONT_STRUCTURE',
        'TrueType font is missing required outline tables (loca/glyf).',
        400,
        'malformed_binary'
      );
    }
  } else if (!tableMap.has('CFF ')) {
    throw new CustomFontError(
      'INVALID_FONT_STRUCTURE',
      'OpenType CFF font is missing required CFF table.',
      400,
      'malformed_binary'
    );
  }

  // Enforce OS/2.fsType embedding bitmask (catches 0x0002, 0x0102, 0x0202, 0x0200)
  const os2 = tableMap.get('OS/2')!;
  if (os2.length < 10) {
    throw new CustomFontError(
      'INVALID_FONT_STRUCTURE',
      'Font OS/2 table is truncated.',
      400,
      'malformed_binary'
    );
  }
  const fsType = inputBuffer.readUInt16BE(os2.offset + 8);
  if ((fsType & 0x000e) === 0x0002 || (fsType & 0x0200) !== 0) {
    throw new CustomFontError(
      'FONT_LICENSE_RESTRICTED',
      'This font has restricted licensing flags (Restricted License or Bitmap-Only Embedding) and cannot be uploaded.',
      422
    );
  }

  // Cap maxp.numGlyphs
  const maxp = tableMap.get('maxp')!;
  if (maxp.length < 6) {
    throw new CustomFontError(
      'INVALID_FONT_STRUCTURE',
      'Font maxp table is truncated.',
      400,
      'malformed_binary'
    );
  }
  const glyphCount = inputBuffer.readUInt16BE(maxp.offset + 4);
  if (glyphCount === 0 || glyphCount > MAX_SFNT_GLYPHS) {
    throw new CustomFontError(
      'FONT_TOO_COMPLEX',
      `Font glyph count must be between 1 and ${MAX_SFNT_GLYPHS}.`,
      422
    );
  }

  // Cap cmap subtable count
  const cmap = tableMap.get('cmap')!;
  if (cmap.length < 4) {
    throw new CustomFontError(
      'INVALID_FONT_STRUCTURE',
      'Font cmap table is truncated.',
      400,
      'malformed_binary'
    );
  }
  const cmapSubtables = inputBuffer.readUInt16BE(cmap.offset + 2);
  if (cmapSubtables === 0 || cmapSubtables > MAX_SFNT_CMAP_SUBTABLES) {
    throw new CustomFontError(
      'FONT_TOO_COMPLEX',
      `Font cmap subtable count must be between 1 and ${MAX_SFNT_CMAP_SUBTABLES}.`,
      422
    );
  }

  // Validate head table minimum size
  const headRec = tableMap.get('head')!;
  if (headRec.length < 54) {
    throw new CustomFontError(
      'INVALID_FONT_STRUCTURE',
      'Font head table is truncated.',
      400,
      'malformed_binary'
    );
  }

  // Rebuild SFNT binary strictly from ALLOWED_SFNT_TABLES with rewritten `name`
  const keptTables: Array<{ tag: string; data: Buffer; checksum: number }> = [];
  for (const rec of records) {
    if (!ALLOWED_SFNT_TABLES.has(rec.tag)) {
      continue;
    }
    let data: Buffer;
    if (rec.tag === 'name') {
      data = buildRewrittenNameTable(alias);
    } else if (rec.tag === 'head') {
      data = Buffer.from(
        inputBuffer.subarray(rec.offset, rec.offset + rec.length)
      );
      data.writeUInt32BE(0, 8); // zero checkSumAdjustment prior to checksum calc
    } else {
      data = Buffer.from(
        inputBuffer.subarray(rec.offset, rec.offset + rec.length)
      );
    }
    keptTables.push({
      tag: rec.tag,
      data,
      checksum: calcTableChecksum(data),
    });
  }

  keptTables.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

  const outNumTables = keptTables.length;
  const { searchRange, entrySelector, rangeShift } =
    computeTableDirectoryParams(outNumTables);
  const outHeader = Buffer.alloc(12);
  outHeader.writeUInt32BE(sfntVersion, 0);
  outHeader.writeUInt16BE(outNumTables, 4);
  outHeader.writeUInt16BE(searchRange, 6);
  outHeader.writeUInt16BE(entrySelector, 8);
  outHeader.writeUInt16BE(rangeShift, 10);

  const outDir = Buffer.alloc(outNumTables * 16);
  const paddedPayloads: Buffer[] = [];
  let dataOffset = 12 + outNumTables * 16;
  let headOutOffset = -1;

  for (let i = 0; i < outNumTables; i++) {
    const tbl = keptTables[i]!;
    const base = i * 16;
    outDir.write(tbl.tag, base, 4, 'ascii');
    outDir.writeUInt32BE(tbl.checksum, base + 4);
    outDir.writeUInt32BE(dataOffset, base + 8);
    outDir.writeUInt32BE(tbl.data.length, base + 12);

    if (tbl.tag === 'head') {
      headOutOffset = dataOffset;
    }

    const padded = pad4(tbl.data);
    paddedPayloads.push(padded);
    dataOffset += padded.length;
  }

  const rebuilt = Buffer.concat([outHeader, outDir, ...paddedPayloads]);
  if (rebuilt.length > CUSTOM_FONT_MAX_BYTES) {
    throw new CustomFontError(
      'FONT_TOO_LARGE',
      'Sanitized font file exceeds the 2 MB limit.',
      413
    );
  }

  if (headOutOffset < 0) {
    throw new CustomFontError(
      'INVALID_FONT_STRUCTURE',
      'Font file is missing required table (head).',
      400,
      'malformed_binary'
    );
  }

  const totalChecksum = calcTableChecksum(rebuilt);
  const checkSumAdjustment =
    (HEAD_CHECKSUM_ADJUSTMENT_MAGIC - totalChecksum) >>> 0;
  rebuilt.writeUInt32BE(checkSumAdjustment, headOutOffset + 8);

  const sha256 = crypto.createHash('sha256').update(rebuilt).digest('hex');

  return {
    buffer: rebuilt,
    format,
    sha256,
    glyphCount,
  };
}
