import { extractClipboardImageFiles, normalizeSvgMarkup } from '../imageIngest';

describe('imageIngest helpers', () => {
  it('strips scripts/handlers and injects pixel dimensions derived from viewBox', () => {
    const dirty =
      '<svg viewBox="0 0 100 50" onclick="alert(1)"><script>alert(2)</script><rect width="100" height="50" fill="red"/></svg>';
    const result = normalizeSvgMarkup(dirty, 800);

    expect(result.markup).not.toMatch(/<script/i);
    expect(result.markup).not.toMatch(/onclick/i);
    expect(result.markup).toMatch(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(result.width).toBe(800);
    expect(result.height).toBe(400);
    expect(result.markup).toContain('width="800"');
    expect(result.markup).toContain('height="400"');
  });

  it('extracts clipboard image files synchronously from ClipboardEvent', () => {
    const fakeFile = new File(['pngbytes'], 'clip.png', { type: 'image/png' });
    const fakeEvent = {
      clipboardData: {
        items: [
          { kind: 'string', type: 'text/plain', getAsFile: () => null },
          { kind: 'file', type: 'image/png', getAsFile: () => fakeFile },
        ],
        files: [],
      },
    } as unknown as ClipboardEvent;

    const extracted = extractClipboardImageFiles(fakeEvent);
    expect(extracted).toEqual([fakeFile]);
  });
});
