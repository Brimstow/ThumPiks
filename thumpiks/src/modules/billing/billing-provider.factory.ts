/**
 * Billing Provider Factory
 *
 * Returns the active billing provider based on BILLING_PROVIDER env var.
 * Fails closed in production/staging (when demo billing is disabled) if the
 * requested provider's credentials are missing — never silently degrades to demo.
 */

import type {
  BillingProvider,
  BillingProviderName,
} from './billing-provider.interface';
import { StripeBillingProvider } from './providers/stripe.provider';
import { PolarBillingProvider } from './providers/polar.provider';
import { DemoBillingProvider } from './providers/demo.provider';
import { isDemoBillingAllowed } from '../../utils/env';
import { logger } from '../../utils/logger';

const VALID_PROVIDERS: BillingProviderName[] = ['stripe', 'polar'];

/**
 * Get the active billing provider for NEW checkouts.
 * Reads BILLING_PROVIDER env var and validates that the required keys are present.
 * Throws in environments where demo billing is disallowed if keys are missing.
 */
export function getBillingProvider(): BillingProvider {
  const envProvider = (process.env.BILLING_PROVIDER || 'stripe') as string;

  // Validate against whitelist
  if (
    !VALID_PROVIDERS.includes(envProvider as BillingProviderName) &&
    envProvider !== 'demo'
  ) {
    logger.warn(
      `Invalid BILLING_PROVIDER "${envProvider}", falling back to stripe`
    );
  }

  if (envProvider === 'polar') {
    if (process.env.POLAR_ACCESS_TOKEN) {
      return PolarBillingProvider.getInstance();
    }
    if (!isDemoBillingAllowed()) {
      throw new Error(
        'Polar billing provider is not configured: POLAR_ACCESS_TOKEN is required'
      );
    }
    logger.warn(
      'POLAR_ACCESS_TOKEN not configured — falling back to demo provider'
    );
    return DemoBillingProvider.getInstance();
  }

  if (envProvider === 'demo') {
    if (!isDemoBillingAllowed()) {
      throw new Error('Demo billing provider is disabled in this environment');
    }
    return DemoBillingProvider.getInstance();
  }

  if (process.env.STRIPE_SECRET_KEY) {
    return StripeBillingProvider.getInstance();
  }

  if (!isDemoBillingAllowed()) {
    throw new Error(
      'Stripe billing provider is not configured: STRIPE_SECRET_KEY is required'
    );
  }

  // No real provider keys configured in dev/staging-opt-in — use demo mode
  return DemoBillingProvider.getInstance();
}

/**
 * Get a specific provider by name.
 * Used when managing an existing subscription that was created by a specific provider.
 * Throws when demo billing is disallowed and the requested provider's keys are missing.
 */
export function getBillingProviderByName(
  name: BillingProviderName
): BillingProvider {
  switch (name) {
    case 'stripe':
      if (process.env.STRIPE_SECRET_KEY) {
        return StripeBillingProvider.getInstance();
      }
      if (!isDemoBillingAllowed()) {
        throw new Error(
          'Stripe billing provider is not configured: STRIPE_SECRET_KEY is required'
        );
      }
      break;
    case 'polar':
      if (process.env.POLAR_ACCESS_TOKEN) {
        return PolarBillingProvider.getInstance();
      }
      if (!isDemoBillingAllowed()) {
        throw new Error(
          'Polar billing provider is not configured: POLAR_ACCESS_TOKEN is required'
        );
      }
      break;
    case 'demo':
      if (!isDemoBillingAllowed()) {
        throw new Error(
          'Demo billing provider is disabled in this environment'
        );
      }
      return DemoBillingProvider.getInstance();
    default:
      throw new Error(`Unsupported billing provider: "${String(name)}"`);
  }

  // Fallback to demo only for known real providers when demo billing is explicitly permitted
  logger.warn(`Provider "${name}" keys not configured, falling back to demo`);
  return DemoBillingProvider.getInstance();
}
