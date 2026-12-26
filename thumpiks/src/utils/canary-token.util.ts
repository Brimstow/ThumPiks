import crypto from 'crypto';

/**
 * Constant-time verification of the X-Canary-Token header against
 * CANARY_PROBE_TOKEN. Fails closed when either value is missing/blank
 * or when a duplicate header array is supplied.
 */
export function verifyCanaryProbeToken(
  headerVal: string | string[] | undefined,
  envToken: string | undefined
): boolean {
  if (typeof envToken !== 'string') {
    return false;
  }
  const expected = envToken.trim();
  if (expected.length === 0) {
    return false;
  }
  if (typeof headerVal !== 'string' || headerVal.length === 0) {
    return false;
  }

  const providedHash = crypto.createHash('sha256').update(headerVal).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

/**
 * Returns the first 12 characters of RAILWAY_GIT_COMMIT_SHA only when the
 * caller presents a valid CANARY_PROBE_TOKEN header (CWE-200).
 */
export function getGatedBuildSha(
  headerVal: string | string[] | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!verifyCanaryProbeToken(headerVal, env.CANARY_PROBE_TOKEN)) {
    return null;
  }

  const sha = (env.RAILWAY_GIT_COMMIT_SHA ?? '').trim().slice(0, 12);
  return sha.length > 0 ? sha : null;
}
