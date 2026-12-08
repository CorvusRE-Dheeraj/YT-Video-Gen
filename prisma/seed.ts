/**
 * Database seed (npm run db:seed).
 *
 * - Optionally creates an administrator when SEED_ADMIN_EMAIL and
 *   SEED_ADMIN_PASSWORD are set (there is no built-in default password; the
 *   usual path is registering the first account in the UI, which becomes ADMIN).
 * - Adds the example prompt templates and the demo workflow for every admin.
 * - Initialises demo mode, zero-valued pricing (pricing must be entered and
 *   verified by an administrator) and default budgets if they are not set yet.
 */
import { PrismaClient } from '@prisma/client';
import { budgetSchema, pricingSchema } from '@studio/shared';
import { hashPassword, passwordPolicyError } from '../apps/api/src/security/password.js';
import { seedExampleContent } from '../apps/api/src/services/examples.js';

const prisma = new PrismaClient();

async function ensureConfig(key: string, value: unknown) {
  const existing = await prisma.systemConfig.findUnique({ where: { key } });
  if (!existing) await prisma.systemConfig.create({ data: { key, value: value as object } });
}

async function main() {
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (email && password) {
    const policy = passwordPolicyError(password);
    if (policy) throw new Error(`SEED_ADMIN_PASSWORD: ${policy}`);
    const existing = await prisma.user.findUnique({ where: { email } });
    if (!existing) {
      await prisma.user.create({
        data: { email, name: process.env.SEED_ADMIN_NAME ?? 'Administrator', role: 'ADMIN', passwordHash: await hashPassword(password) },
      });
      console.log(`Created admin ${email}`);
    }
  }

  await ensureConfig('mode', { demoMode: (process.env.DEMO_MODE ?? 'true') !== 'false', demoFailureRate: 0 });
  await ensureConfig('pricing', pricingSchema.parse({}));
  await ensureConfig('budget', budgetSchema.parse({}));

  const admins = await prisma.user.findMany({ where: { role: 'ADMIN' } });
  if (!admins.length) {
    console.log('No users yet. Register the first account in the web UI (it becomes ADMIN and receives the example content).');
  }
  for (const admin of admins) {
    const r = await seedExampleContent(prisma, admin.id, { timezone: process.env.DEFAULT_TIMEZONE ?? 'UTC' });
    console.log(`${admin.email}: ${r.templates} example templates added${r.workflowCreated ? ', demo workflow created' : ''}`);
  }
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
