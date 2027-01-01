import {
  getFaceAvatarEntitlements,
  getPublicPlans,
  SUBSCRIPTION_PLANS,
} from '../subscription.config';

const EXPECTED_FREE = {
  tier: 'free',
  maxFaceAvatars: 1,
  maxPhotosPerAvatar: 3,
  expressionPackEnabled: false,
} as const;

describe('getFaceAvatarEntitlements', () => {
  it('returns free tier limits for free plan and inactive or unknown plans (fail-closed)', () => {
    expect(getFaceAvatarEntitlements('free', false)).toEqual(EXPECTED_FREE);
    expect(getFaceAvatarEntitlements('free', true)).toEqual(EXPECTED_FREE);
    expect(getFaceAvatarEntitlements('starter', false)).toEqual(EXPECTED_FREE);
    expect(getFaceAvatarEntitlements('pro', false)).toEqual(EXPECTED_FREE);
    expect(getFaceAvatarEntitlements('ultra_pro', false)).toEqual(
      EXPECTED_FREE
    );
    expect(getFaceAvatarEntitlements('unknown', true)).toEqual(EXPECTED_FREE);
    expect(getFaceAvatarEntitlements(null, true)).toEqual(EXPECTED_FREE);
    expect(getFaceAvatarEntitlements(undefined, true)).toEqual(EXPECTED_FREE);
  });

  it('fails closed to free for prototype-pollution keys even when isPaidActive is true', () => {
    for (const maliciousKey of [
      'toString',
      '__proto__',
      'constructor',
      'valueOf',
      'hasOwnProperty',
    ]) {
      expect(getFaceAvatarEntitlements(maliciousKey, true)).toEqual(
        EXPECTED_FREE
      );
    }
  });

  it('returns exact locked tier caps for active starter, pro, and ultra_pro plans', () => {
    expect(getFaceAvatarEntitlements('starter', true)).toEqual({
      tier: 'starter',
      maxFaceAvatars: 3,
      maxPhotosPerAvatar: 10,
      expressionPackEnabled: true,
    });
    expect(getFaceAvatarEntitlements('pro', true)).toEqual({
      tier: 'pro',
      maxFaceAvatars: 10,
      maxPhotosPerAvatar: 15,
      expressionPackEnabled: true,
    });
    expect(getFaceAvatarEntitlements('ultra_pro', true)).toEqual({
      tier: 'ultra_pro',
      maxFaceAvatars: -1,
      maxPhotosPerAvatar: 20,
      expressionPackEnabled: true,
    });
  });

  it('normalizes whitespace and case for active paid subscriptions and fails closed for blank inputs', () => {
    expect(getFaceAvatarEntitlements(' pro ', true)).toEqual({
      tier: 'pro',
      maxFaceAvatars: 10,
      maxPhotosPerAvatar: 15,
      expressionPackEnabled: true,
    });
    expect(getFaceAvatarEntitlements('  ULTRA_PRO\t', true)).toEqual({
      tier: 'ultra_pro',
      maxFaceAvatars: -1,
      maxPhotosPerAvatar: 20,
      expressionPackEnabled: true,
    });
    expect(getFaceAvatarEntitlements('Starter', true)).toEqual({
      tier: 'starter',
      maxFaceAvatars: 3,
      maxPhotosPerAvatar: 10,
      expressionPackEnabled: true,
    });
    expect(getFaceAvatarEntitlements('', true)).toEqual(EXPECTED_FREE);
    expect(getFaceAvatarEntitlements('   ', true)).toEqual(EXPECTED_FREE);
  });

  it('defines face avatar feature keys on every SUBSCRIPTION_PLANS entry', () => {
    for (const plan of Object.values(SUBSCRIPTION_PLANS)) {
      expect(typeof plan.features.maxFaceAvatars).toBe('number');
      expect(typeof plan.features.maxPhotosPerAvatar).toBe('number');
      expect(typeof plan.features.expressionPackEnabled).toBe('boolean');
    }
  });

  it('exposes face avatar feature keys in getPublicPlans() while omitting stripe and polar IDs', () => {
    const publicPlans = getPublicPlans();
    expect(publicPlans.length).toBe(Object.keys(SUBSCRIPTION_PLANS).length);

    for (const plan of publicPlans) {
      expect(typeof plan.features.maxFaceAvatars).toBe('number');
      expect(typeof plan.features.maxPhotosPerAvatar).toBe('number');
      expect(typeof plan.features.expressionPackEnabled).toBe('boolean');
      expect(plan).not.toHaveProperty('stripe');
      expect(plan).not.toHaveProperty('polar');
    }
  });
});
