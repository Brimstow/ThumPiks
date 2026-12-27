import { CanvasDocumentSchema, stripNulBytes } from '../types';

describe('CanvasDocumentSchema & stripNulBytes', () => {
  it('accepts a valid schemaVersion 1 canvasDocument', () => {
    const doc = {
      schemaVersion: 1,
      canvas: { width: 1280, height: 720, backgroundColor: '#1a1a2e' },
      layers: [
        { id: 'l1', type: 'text', content: 'WAIT WHAT?' },
        { id: 'l2', type: 'image', src: 'https://example.com/a.png' },
      ],
      layerOrder: ['l2', 'l1'],
      updatedAt: '2026-12-27T00:00:00.000Z',
    };
    const parsed = CanvasDocumentSchema.safeParse(doc);
    expect(parsed.success).toBe(true);
  });

  it('rejects missing layers or invalid schemaVersion', () => {
    expect(
      CanvasDocumentSchema.safeParse({
        schemaVersion: 0,
        layers: [],
        layerOrder: [],
      }).success
    ).toBe(false);
    expect(
      CanvasDocumentSchema.safeParse({ schemaVersion: 1, layerOrder: [] })
        .success
    ).toBe(false);
  });

  it('recursively strips NUL bytes from strings for PostgreSQL jsonb safety', () => {
    const dirty = {
      title: 'hello\u0000world',
      layers: [{ content: 'a\u0000b\u0000c', nested: { note: '\u0000ok' } }],
    };
    const clean = stripNulBytes(dirty);
    expect(clean.title).toBe('helloworld');
    expect(clean.layers[0]?.content).toBe('abc');
    expect(clean.layers[0]?.nested.note).toBe('ok');
  });
});
