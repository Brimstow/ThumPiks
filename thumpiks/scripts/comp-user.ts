/**
 * CLI helper for granting or revoking comped collective teammate access.
 *
 * Usage:
 *   npx ts-node scripts/comp-user.ts <email> [--revoke] [--credits 999999] [--dry-run]
 *
 * Requirements:
 * - User email must already exist in the database (never creates accounts or sets passwords).
 */

import crypto from 'crypto';
import { getPrisma, disconnectPrisma } from '../src/utils/prisma-factory';

const DEFAULT_COMP_CREDITS = 999_999;
const FREE_PLAN_CREDITS = 150;
const COMP_PERIOD_END = new Date('2099-12-31T23:59:59Z');
const REVOKE_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface CompOptions {
  email: string;
  revoke: boolean;
  credits: number;
  dryRun: boolean;
}

function parseArgs(argv: string[]): CompOptions {
  const args = argv.slice(2);
  let email = '';
  let revoke = false;
  let credits = DEFAULT_COMP_CREDITS;
  let dryRun = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--revoke') {
      revoke = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--credits') {
      const next = args[i + 1];
      if (!next || !/^\d+$/.test(next)) {
        throw new Error('Flag --credits requires a non-negative integer value');
      }
      credits = Number.parseInt(next, 10);
      i += 1;
    } else if (arg.startsWith('--credits=')) {
      const raw = arg.slice('--credits='.length);
      if (!/^\d+$/.test(raw)) {
        throw new Error('Flag --credits requires a non-negative integer value');
      }
      credits = Number.parseInt(raw, 10);
    } else if (!arg.startsWith('--') && !email) {
      email = arg.trim().toLowerCase();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!email || !email.includes('@')) {
    throw new Error(
      'Usage: npx ts-node scripts/comp-user.ts <email> [--revoke] [--credits 999999] [--dry-run]'
    );
  }

  return { email, revoke, credits, dryRun };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv);
  const prisma = getPrisma();

  try {
    const user = await prisma.user.findUnique({
      where: { email: options.email },
      select: { id: true, email: true, name: true },
    });

    if (!user) {
      throw new Error(
        `User not found for email "${options.email}". Accounts must already exist.`
      );
    }

    const existingSub = await prisma.subscription.findFirst({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
    });

    if (
      existingSub &&
      (existingSub.stripeSubscriptionId ||
        existingSub.polarSubscriptionId ||
        (existingSub.billingProvider !== 'none' &&
          existingSub.billingProvider !== 'demo'))
    ) {
      throw new Error(
        `Refusing to modify active external paid subscription (${existingSub.billingProvider}) for ${user.email}. Cancel the Stripe/Polar subscription first before comping or revoking.`
      );
    }

    const now = new Date();
    const targetPlan = options.revoke ? 'free' : 'ultra_pro';
    const targetPlanCredits = options.revoke
      ? FREE_PLAN_CREDITS
      : options.credits;
    const targetPeriodEnd = options.revoke
      ? new Date(now.getTime() + REVOKE_DAYS * MS_PER_DAY)
      : COMP_PERIOD_END;
    const description = options.revoke
      ? 'Collective comp access revoked'
      : 'Collective comp access granted';

    const previousAddon = existingSub?.addonCreditsBalance ?? 0;
    const previousPlanCredits = existingSub?.creditsBalance ?? 0;
    const balanceBefore = previousAddon + previousPlanCredits;
    const balanceAfter = previousAddon + targetPlanCredits;

    const summary = {
      action: options.revoke ? 'revoke' : 'grant',
      dryRun: options.dryRun,
      email: user.email,
      userId: user.id,
      subscriptionId: existingSub?.id ?? '(new)',
      planType: targetPlan,
      creditsBalance: targetPlanCredits,
      addonCreditsBalancePreserved: previousAddon,
      periodEnd: targetPeriodEnd.toISOString(),
    };

    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);

    if (options.dryRun) {
      process.stdout.write('Dry run complete; no database changes applied.\n');
      return;
    }

    await prisma.$transaction(async tx => {
      if (existingSub) {
        await tx.subscription.update({
          where: { id: existingSub.id },
          data: {
            planType: targetPlan,
            status: 'active',
            billingProvider: 'none',
            creditsBalance: targetPlanCredits,
            creditsUsed: 0,
            watermarkFreeUsed: 0,
            watermarkFreeResetDate: now,
            periodStart: now,
            periodEnd: targetPeriodEnd,
          },
        });
      } else {
        await tx.subscription.create({
          data: {
            id: crypto.randomUUID(),
            userId: user.id,
            planType: targetPlan,
            status: 'active',
            billingProvider: 'none',
            creditsBalance: targetPlanCredits,
            creditsUsed: 0,
            watermarkFreeUsed: 0,
            watermarkFreeResetDate: now,
            addonCreditsBalance: 0,
            addonCreditsUsed: 0,
            periodStart: now,
            periodEnd: targetPeriodEnd,
          },
        });
      }

      await tx.creditTransaction.create({
        data: {
          userId: user.id,
          type: 'bonus',
          amount: targetPlanCredits - previousPlanCredits,
          balanceBefore,
          balanceAfter,
          description,
          metadata: {
            source: 'scripts/comp-user.ts',
            action: options.revoke ? 'revoke' : 'grant',
            previousPlanType: existingSub?.planType ?? null,
            newPlanType: targetPlan,
            addonCreditsBalancePreserved: previousAddon,
          },
        },
      });
    });

    process.stdout.write(`${description} for ${user.email}.\n`);
  } finally {
    await disconnectPrisma();
  }
}

main().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
});
