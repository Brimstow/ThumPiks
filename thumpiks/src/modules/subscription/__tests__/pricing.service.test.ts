const mockDiscountsGet = jest.fn();

jest.mock('@polar-sh/sdk', () => ({
  Polar: jest.fn().mockImplementation(() => ({
    discounts: {
      get: (...args: unknown[]) => mockDiscountsGet(...args),
    },
  })),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { clearPricingCache, resolveCurrentPhase } from '../pricing.service';

describe('PricingService — Polar Beta Phase Annual Spot Tracking', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    clearPricingCache();
    process.env = { ...savedEnv };
    process.env.POLAR_ACCESS_TOKEN = 'polar_test_token';
    delete process.env.POLAR_ACTIVE_PHASE;
    process.env.POLAR_DISCOUNT_ID_SUPER_EARLY_BIRD_MONTHLY = 'disc_seb_m';
    process.env.POLAR_DISCOUNT_ID_SUPER_EARLY_BIRD_ANNUAL = 'disc_seb_a';
    process.env.POLAR_DISCOUNT_ID_EARLY_BIRD_MONTHLY = 'disc_eb_m';
    process.env.POLAR_DISCOUNT_ID_EARLY_BIRD_ANNUAL = 'disc_eb_a';
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  it('sums monthly and annual redemptions for Super Early Bird (50-spot cap)', async () => {
    mockDiscountsGet.mockImplementation(async ({ id }: { id: string }) => {
      if (id === 'disc_seb_m') {
        return { id, redemptionsCount: 20, maxRedemptions: 50, endsAt: null };
      }
      if (id === 'disc_seb_a') {
        return { id, redemptionsCount: 15, maxRedemptions: 50, endsAt: null };
      }
      return { id, redemptionsCount: 0, maxRedemptions: 100, endsAt: null };
    });

    const status = await resolveCurrentPhase();

    expect(status.phase.id).toBe('super_early_bird');
    expect(status.spotsTotal).toBe(50);
    expect(status.spotsLeft).toBe(15); // 50 - (20 + 15)
  });

  it('auto-advances from Super Early Bird to Early Bird when combined monthly + annual hit 50', async () => {
    mockDiscountsGet.mockImplementation(async ({ id }: { id: string }) => {
      if (id === 'disc_seb_m') {
        return { id, redemptionsCount: 30, maxRedemptions: 50, endsAt: null };
      }
      if (id === 'disc_seb_a') {
        return { id, redemptionsCount: 20, maxRedemptions: 50, endsAt: null };
      }
      if (id === 'disc_eb_m') {
        return { id, redemptionsCount: 12, maxRedemptions: 100, endsAt: null };
      }
      if (id === 'disc_eb_a') {
        return { id, redemptionsCount: 8, maxRedemptions: 100, endsAt: null };
      }
      return { id, redemptionsCount: 0, maxRedemptions: null, endsAt: null };
    });

    const status = await resolveCurrentPhase();

    expect(status.phase.id).toBe('early_bird');
    expect(status.spotsTotal).toBe(100);
    expect(status.spotsLeft).toBe(80); // 100 - (12 + 8)
  });

  it('tracks combined redemptions under POLAR_ACTIVE_PHASE manual override', async () => {
    process.env.POLAR_ACTIVE_PHASE = 'early_bird';
    mockDiscountsGet.mockImplementation(async ({ id }: { id: string }) => {
      if (id === 'disc_eb_m') {
        return { id, redemptionsCount: 40, maxRedemptions: 100, endsAt: null };
      }
      if (id === 'disc_eb_a') {
        return { id, redemptionsCount: 25, maxRedemptions: 100, endsAt: null };
      }
      return { id, redemptionsCount: 0, maxRedemptions: 100, endsAt: null };
    });

    const status = await resolveCurrentPhase();

    expect(status.phase.id).toBe('early_bird');
    expect(status.spotsLeft).toBe(35); // 100 - (40 + 25)
  });

  it('still fetches annual discount when only annual discount ID is configured', async () => {
    delete process.env.POLAR_DISCOUNT_ID_SUPER_EARLY_BIRD_MONTHLY;
    mockDiscountsGet.mockImplementation(async ({ id }: { id: string }) => ({
      id,
      redemptionsCount: 10,
      maxRedemptions: 50,
      endsAt: null,
    }));

    const status = await resolveCurrentPhase();

    expect(status.phase.id).toBe('super_early_bird');
    expect(status.spotsLeft).toBe(40);
    expect(mockDiscountsGet).toHaveBeenCalledWith({ id: 'disc_seb_a' });
  });
});
