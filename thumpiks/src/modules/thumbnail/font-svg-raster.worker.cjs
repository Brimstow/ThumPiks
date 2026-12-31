'use strict';

const { Resvg } = require('@resvg/resvg-js');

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
      typeof msg.svg !== 'string' ||
      typeof msg.width !== 'number' ||
      !Array.isArray(msg.fontFiles)
    ) {
      replyAndExit({ ok: false, error: 'INVALID_WORKER_INPUT' }, 1);
      return;
    }

    const resvg = new Resvg(msg.svg, {
      fitTo: { mode: 'width', value: msg.width },
      font: {
        fontFiles: msg.fontFiles,
        loadSystemFonts: false,
        defaultFontFamily: 'Anton',
      },
    });
    const pngBuf = Buffer.from(resvg.render().asPng());
    replyAndExit({ ok: true, pngBase64: pngBuf.toString('base64') }, 0);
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
