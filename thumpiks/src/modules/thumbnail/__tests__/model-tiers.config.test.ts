import {
  resolveModelFromTier,
  resolveVisionModelFromTier,
  getCreditCostForTier,
  getDefaultTier,
  TOOL_TIER_CONFIG,
  TIERED_TOOL_IDS,
  FLAT_TOOL_CONFIG,
  getFlatToolCreditCost,
  buildTierAPIResponse,
  VALID_TIERS,
  validateModelTier,
} from '../model-tiers.config';

describe('model-tiers.config', () => {
  // =========================================================================
  // resolveVisionModelFromTier
  // =========================================================================
  describe('resolveVisionModelFromTier', () => {
    it('returns Qwen 3.7 Flash VL for flash tier generate-text', () => {
      expect(resolveVisionModelFromTier('flash', 'generate-text')).toBe(
        'qwen/qwen3.7-flash'
      );
    });

    it('returns DeepSeek V4.1 Flash for standard tier generate-text', () => {
      expect(resolveVisionModelFromTier('standard', 'generate-text')).toBe(
        'deepseek/deepseek-v4.1-flash'
      );
    });

    it('returns Qwen 3.8 Flash VL for pro tier generate-text', () => {
      expect(resolveVisionModelFromTier('pro', 'generate-text')).toBe(
        'qwen/qwen3.8-flash'
      );
    });

    it('returns default tier vision model when tier is undefined', () => {
      // Default tier for generate-text is flash
      const result = resolveVisionModelFromTier(undefined, 'generate-text');
      expect(result).toBe('qwen/qwen3.7-flash');
    });

    it('returns undefined for invalid tier', () => {
      expect(
        resolveVisionModelFromTier('ultra', 'generate-text')
      ).toBeUndefined();
    });

    it('returns undefined for tools without vision models', () => {
      // The 'generate' tool does not have visionModelId set
      expect(resolveVisionModelFromTier('flash', 'generate')).toBeUndefined();
      expect(resolveVisionModelFromTier('standard', 'inpaint')).toBeUndefined();
      expect(resolveVisionModelFromTier('flash', 'face-swap')).toBeUndefined();
    });

    it('returns undefined for invalid tool', () => {
      expect(
        resolveVisionModelFromTier('flash', 'non-existent' as any)
      ).toBeUndefined();
    });
  });

  // =========================================================================
  // resolveModelFromTier (existing — regression check)
  // =========================================================================
  describe('resolveModelFromTier', () => {
    it('returns GPT-5 Nano for flash tier generate-text', () => {
      expect(resolveModelFromTier('flash', 'generate-text')).toBe(
        'openai/gpt-5-nano'
      );
    });

    it('returns GPT-5.4 Nano for standard tier generate-text', () => {
      expect(resolveModelFromTier('standard', 'generate-text')).toBe(
        'openai/gpt-5.4-nano'
      );
    });

    it('returns GPT-5 Mini for pro tier generate-text', () => {
      expect(resolveModelFromTier('pro', 'generate-text')).toBe(
        'openai/gpt-5-mini'
      );
    });

    it('returns undefined when tier is undefined', () => {
      expect(resolveModelFromTier(undefined, 'generate-text')).toBeUndefined();
    });

    it('returns undefined for invalid tier', () => {
      expect(resolveModelFromTier('ultra', 'generate-text')).toBeUndefined();
    });
  });

  // =========================================================================
  // Vision tier config structure
  // =========================================================================
  describe('generate-text tier config', () => {
    const config = TOOL_TIER_CONFIG['generate-text'];

    it('has all three tiers', () => {
      expect(config.tiers).toHaveLength(3);
      expect(config.tiers.map(t => t.id)).toEqual(['flash', 'standard', 'pro']);
    });

    it('defaults to flash tier', () => {
      expect(config.defaultTierId).toBe('flash');
    });

    it('all tiers have visionModelId set', () => {
      for (const tier of config.tiers) {
        expect(tier.visionModelId).toBeDefined();
        expect(typeof tier.visionModelId).toBe('string');
        expect(tier.visionModelId!.length).toBeGreaterThan(0);
      }
    });

    it('all tiers have visionModelLabel set', () => {
      for (const tier of config.tiers) {
        expect(tier.visionModelLabel).toBeDefined();
        expect(typeof tier.visionModelLabel).toBe('string');
      }
    });

    it('all tiers have supportsVision capability', () => {
      for (const tier of config.tiers) {
        expect(tier.capabilities).toBeDefined();
        expect(tier.capabilities!.supportsVision).toBe(true);
      }
    });

    it('text-only modelId is distinct from visionModelId for every tier', () => {
      for (const tier of config.tiers) {
        expect(tier.modelId).not.toBe(tier.visionModelId);
      }
    });

    it('preserves credit costs (1/2/4)', () => {
      expect(config.tiers[0]!.credits).toBe(1); // flash
      expect(config.tiers[1]!.credits).toBe(2); // standard
      expect(config.tiers[2]!.credits).toBe(4); // pro
    });
  });

  // =========================================================================
  // getCreditCostForTier (regression)
  // =========================================================================
  describe('getCreditCostForTier', () => {
    it('returns correct costs for generate-text tiers', () => {
      expect(getCreditCostForTier('flash', 'generate-text')).toBe(1);
      expect(getCreditCostForTier('standard', 'generate-text')).toBe(2);
      expect(getCreditCostForTier('pro', 'generate-text')).toBe(4);
    });

    it('returns aligned 4/10/20 costs for image tools and 8/25 for upscale', () => {
      for (const tool of ['generate', 'inpaint', 'face-swap'] as const) {
        expect(getCreditCostForTier('flash', tool)).toBe(4);
        expect(getCreditCostForTier('standard', tool)).toBe(10);
        expect(getCreditCostForTier('pro', tool)).toBe(20);
      }
      expect(getCreditCostForTier('standard', 'upscale')).toBe(8);
      expect(getCreditCostForTier('pro', 'upscale')).toBe(25);
    });

    it('returns default tier cost when tier is undefined', () => {
      // Default is flash (1 credit)
      expect(getCreditCostForTier(undefined, 'generate-text')).toBe(1);
    });
  });

  // =========================================================================
  // getDefaultTier (regression)
  // =========================================================================
  describe('getDefaultTier', () => {
    it('returns flash tier as default for generate-text', () => {
      const tier = getDefaultTier('generate-text');
      expect(tier).toBeDefined();
      expect(tier!.id).toBe('flash');
      expect(tier!.modelId).toBe('openai/gpt-5-nano');
      expect(tier!.visionModelId).toBe('qwen/qwen3.7-flash');
    });
  });

  // =========================================================================
  // Non-generate-text tools should NOT have vision models (regression)
  // =========================================================================
  describe('non-text tools have no vision models', () => {
    const nonTextTools = [
      'generate',
      'inpaint',
      'face-swap',
      'upscale',
    ] as const;

    for (const toolId of nonTextTools) {
      it(`${toolId} tiers have no visionModelId`, () => {
        const config = TOOL_TIER_CONFIG[toolId];
        for (const tier of config.tiers) {
          expect(tier.visionModelId).toBeUndefined();
        }
      });
    }
  });

  // =========================================================================
  // TIERED_TOOL_IDS (regression)
  // =========================================================================
  describe('TIERED_TOOL_IDS', () => {
    it('contains all expected tools including generate-text', () => {
      expect(TIERED_TOOL_IDS).toContain('generate');
      expect(TIERED_TOOL_IDS).toContain('generate-text');
      expect(TIERED_TOOL_IDS).toContain('inpaint');
      expect(TIERED_TOOL_IDS).toContain('face-swap');
      expect(TIERED_TOOL_IDS).toContain('upscale');
    });
  });

  // =========================================================================
  // FLAT_TOOL_CONFIG & getFlatToolCreditCost
  // =========================================================================
  describe('FLAT_TOOL_CONFIG & getFlatToolCreditCost', () => {
    const expectedCredits = {
      'remove-bg': 4,
      enhance: 4,
      expand: 10,
      segment: 3,
      decompose: 14,
      'decompose-multi': 16,
      'decompose-full': 18,
      'magic-grab': 12,
      'magic-grab-cutout': 3,
      'grab-text': 10,
      'grab-text-ocr': 2,
      vision: 2,
    } as const;

    it('exposes valid metadata and expected credit costs for all flat AI tools', () => {
      for (const [toolId, credits] of Object.entries(expectedCredits)) {
        const key = toolId as keyof typeof expectedCredits;
        const cfg = FLAT_TOOL_CONFIG[key];
        expect(cfg).toBeDefined();
        expect(cfg.toolId).toBe(key);
        expect(cfg.credits).toBe(credits);
        expect(getFlatToolCreditCost(key)).toBe(credits);
        expect(cfg.modelLabel.length).toBeGreaterThan(0);
        expect(cfg.estimatedTime.length).toBeGreaterThan(0);
      }
    });

    it('includes flatTools in buildTierAPIResponse payload', () => {
      const response = buildTierAPIResponse(true);
      expect(response.configured).toBe(true);
      expect(response.flatTools).toEqual(FLAT_TOOL_CONFIG);
    });
  });

  // =========================================================================
  // VALID_TIERS, validateModelTier & fail-closed getCreditCostForTier
  // =========================================================================
  describe('VALID_TIERS & validateModelTier', () => {
    it('exports VALID_TIERS as flash, standard, pro', () => {
      expect(VALID_TIERS).toEqual(['flash', 'standard', 'pro']);
    });

    it.each([undefined, null, ''])(
      'defaults to tool default tier when rawTier is %j',
      rawTier => {
        expect(validateModelTier(rawTier, 'generate')).toEqual({
          ok: true,
          tier: 'standard',
          wasExplicit: false,
          allowedTiers: ['flash', 'standard', 'pro'],
        });
        expect(validateModelTier(rawTier, 'generate-text')).toEqual({
          ok: true,
          tier: 'flash',
          wasExplicit: false,
          allowedTiers: ['flash', 'standard', 'pro'],
        });
        expect(validateModelTier(rawTier)).toEqual({
          ok: true,
          tier: 'standard',
          wasExplicit: false,
          allowedTiers: ['flash', 'standard', 'pro'],
        });
      }
    );

    it('accepts explicit valid tiers case-insensitively and marks wasExplicit: true', () => {
      expect(validateModelTier('  PRO  ', 'generate')).toEqual({
        ok: true,
        tier: 'pro',
        wasExplicit: true,
        allowedTiers: ['flash', 'standard', 'pro'],
      });
    });

    it.each([123, true, {}, [], ['pro']])(
      'rejects non-string rawTier %j with INVALID_TIER',
      rawTier => {
        const result = validateModelTier(rawTier, 'generate');
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.code).toBe('INVALID_TIER');
          expect(result.allowedTiers).toEqual(['flash', 'standard', 'pro']);
        }
      }
    );

    it('rejects unknown tier strings with INVALID_TIER', () => {
      const result = validateModelTier('ultra-mega', 'generate');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_TIER');
        expect(result.error).toContain('flash, standard, pro');
      }
    });

    it('rejects flash tier on upscale (unsupported for tool)', () => {
      const result = validateModelTier('flash', 'upscale');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_TIER');
        expect(result.allowedTiers).toEqual(['standard', 'pro']);
        expect(result.error).toContain('standard, pro');
      }
    });

    it('throws RangeError from getCreditCostForTier on unknown or unsupported tier', () => {
      expect(() => getCreditCostForTier('ultra-mega', 'generate')).toThrow(
        RangeError
      );
      expect(() => getCreditCostForTier('flash', 'upscale')).toThrow(
        RangeError
      );
      expect(() => getCreditCostForTier('__proto__', 'generate')).toThrow(
        RangeError
      );
    });
  });
});
