/**
 * PR #29 — Health Canary Probe Token & Gated Build SHA Tests (Red Phase)
 */

import fs from 'fs';
import path from 'path';

const SRC_ROOT = path.resolve(__dirname, '..');

function tryRequire(modulePath: string): Record<string, any> | null {
  try {
    return require(modulePath);
  } catch {
    return null;
  }
}

describe('PR #29 canary-token.util', () => {
  it('verifyCanaryProbeToken fails closed for empty/blank envToken and invalid headers', () => {
    const mod = tryRequire('../utils/canary-token.util');
    expect(mod).not.toBeNull();
    const { verifyCanaryProbeToken } = mod!;
    expect(typeof verifyCanaryProbeToken).toBe('function');

    // Empty/whitespace env token always fails closed
    expect(verifyCanaryProbeToken('secret-token', undefined)).toBe(false);
    expect(verifyCanaryProbeToken('secret-token', '')).toBe(false);
    expect(verifyCanaryProbeToken('secret-token', '   ')).toBe(false);

    // Invalid header values always fail closed
    expect(verifyCanaryProbeToken(undefined, 'secret-token')).toBe(false);
    expect(verifyCanaryProbeToken('', 'secret-token')).toBe(false);
    expect(verifyCanaryProbeToken(['secret-token'], 'secret-token')).toBe(
      false
    );
    expect(verifyCanaryProbeToken('short', 'secret-token')).toBe(false);
    expect(verifyCanaryProbeToken('wrong-secret', 'secret-token')).toBe(false);

    // Exact match against trimmed envToken succeeds
    expect(verifyCanaryProbeToken('secret-token', 'secret-token')).toBe(true);
    expect(verifyCanaryProbeToken('secret-token', '  secret-token  ')).toBe(
      true
    );
    expect(verifyCanaryProbeToken('  secret-token  ', 'secret-token')).toBe(
      false
    );
  });

  it('getGatedBuildSha gates RAILWAY_GIT_COMMIT_SHA (first 12 chars) behind CANARY_PROBE_TOKEN', () => {
    const mod = tryRequire('../utils/canary-token.util');
    expect(mod).not.toBeNull();
    const { getGatedBuildSha } = mod!;
    expect(typeof getGatedBuildSha).toBe('function');

    const fullSha = 'abcdef1234567890fedcba9876543210abcdef12';

    // Fails closed when CANARY_PROBE_TOKEN is unset/empty/blank
    expect(
      getGatedBuildSha('probe-secret', { RAILWAY_GIT_COMMIT_SHA: fullSha })
    ).toBeNull();
    expect(
      getGatedBuildSha('probe-secret', {
        CANARY_PROBE_TOKEN: '',
        RAILWAY_GIT_COMMIT_SHA: fullSha,
      })
    ).toBeNull();
    expect(
      getGatedBuildSha('probe-secret', {
        CANARY_PROBE_TOKEN: '   ',
        RAILWAY_GIT_COMMIT_SHA: fullSha,
      })
    ).toBeNull();

    // Fails closed when header missing or wrong
    expect(
      getGatedBuildSha(undefined, {
        CANARY_PROBE_TOKEN: 'probe-secret',
        RAILWAY_GIT_COMMIT_SHA: fullSha,
      })
    ).toBeNull();
    expect(
      getGatedBuildSha('wrong-token', {
        CANARY_PROBE_TOKEN: 'probe-secret',
        RAILWAY_GIT_COMMIT_SHA: fullSha,
      })
    ).toBeNull();

    // Returns null when SHA missing or blank
    expect(
      getGatedBuildSha('probe-secret', {
        CANARY_PROBE_TOKEN: 'probe-secret',
      })
    ).toBeNull();
    expect(
      getGatedBuildSha('probe-secret', {
        CANARY_PROBE_TOKEN: 'probe-secret',
        RAILWAY_GIT_COMMIT_SHA: '   ',
      })
    ).toBeNull();

    // Returns first 12 chars of trimmed SHA when token matches
    expect(
      getGatedBuildSha('probe-secret', {
        CANARY_PROBE_TOKEN: 'probe-secret',
        RAILWAY_GIT_COMMIT_SHA: `  ${fullSha}  `,
      })
    ).toBe('abcdef123456');
  });
});

describe('PR #29 server.ts /health static invariant', () => {
  it('/health calls getGatedBuildSha( and server.ts never reads RAILWAY_GIT_COMMIT_SHA directly', () => {
    const serverSrc = fs.readFileSync(path.join(SRC_ROOT, 'server.ts'), 'utf8');
    const healthIdx = serverSrc.indexOf("app.get('/health'");
    expect(healthIdx).toBeGreaterThan(-1);
    const healthBlock = serverSrc.slice(healthIdx, healthIdx + 2500);

    expect(healthBlock).toContain('getGatedBuildSha(');
    expect(serverSrc).not.toContain('RAILWAY_GIT_COMMIT_SHA');
  });
});
