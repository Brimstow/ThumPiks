'use strict';

const { Resvg } = require('@resvg/resvg-js');

const ALIAS_RE = /^tp_u_[a-f0-9]{16}$/;

function replyAndExit(payload, exitCode) {
  if (typeof process.send === 'function') {
    process.send(payload, () => {
      process.exit(exitCode);
    });
  } else {
    process.exit(exitCode);
  }
}

process.on('message', (msg) => {
  try {
    if (
      !msg ||
      typeof msg.fontPath !== 'string' ||
      typeof msg.alias !== 'string' ||
      !ALIAS_RE.test(msg.alias)
    ) {
      replyAndExit({ ok: false, error: 'INVALID_WORKER_INPUT' }, 1);
      return;
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="96" viewBox="0 0 256 96"><text x="128" y="68" text-anchor="middle" font-family="${msg.alias}" font-size="48" fill="#ffffff">AaBb 0123</text></svg>`;
    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: 256 },
      font: {
        fontFiles: [msg.fontPath],
        loadSystemFonts: false,
        defaultFontFamily: msg.alias,
      },
    });
    const rendered = resvg.render();
    const pixels = rendered.pixels;
    let inkPixels = 0;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] > 20) {
        inkPixels += 1;
        if (inkPixels >= 16) {
          break;
        }
      }
    }

    if (inkPixels < 16) {
      replyAndExit({ ok: false, error: 'NO_GLYPH_INK', inkPixels }, 0);
      return;
    }

    replyAndExit({ ok: true, inkPixels }, 0);
  } catch (err) {
    replyAndExit(
      {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      0
    );
  }
});
