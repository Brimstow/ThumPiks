import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shouldAutoOpenBrowser } from '../browser.js';

describe('shouldAutoOpenBrowser', () => {
  it('returns true for interactive local TTY without --no-browser or --json', () => {
    assert.equal(
      shouldAutoOpenBrowser({
        isStdinTTY: true,
        isStderrTTY: true,
        env: {},
        platform: 'win32',
      }),
      true
    );
  });

  it('returns false for --no-browser, --json, non-TTY, CI, test, and SSH', () => {
    const base = {
      isStdinTTY: true,
      isStderrTTY: true,
      env: {},
      platform: 'win32' as NodeJS.Platform,
    };
    assert.equal(shouldAutoOpenBrowser({ ...base, noBrowser: true }), false);
    assert.equal(shouldAutoOpenBrowser({ ...base, json: true }), false);
    assert.equal(shouldAutoOpenBrowser({ ...base, isStdinTTY: false }), false);
    assert.equal(shouldAutoOpenBrowser({ ...base, isStderrTTY: false }), false);
    assert.equal(shouldAutoOpenBrowser({ ...base, env: { CI: 'true' } }), false);
    assert.equal(shouldAutoOpenBrowser({ ...base, env: { NODE_ENV: 'test' } }), false);
    assert.equal(
      shouldAutoOpenBrowser({ ...base, env: { SSH_CONNECTION: '1 2 3 4' } }),
      false
    );
  });

  it('skips Linux auto-open when headless (no DISPLAY or WAYLAND_DISPLAY)', () => {
    assert.equal(
      shouldAutoOpenBrowser({
        isStdinTTY: true,
        isStderrTTY: true,
        env: {},
        platform: 'linux',
      }),
      false
    );
    assert.equal(
      shouldAutoOpenBrowser({
        isStdinTTY: true,
        isStderrTTY: true,
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        platform: 'linux',
      }),
      true
    );
  });
});
