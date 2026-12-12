#!/usr/bin/env node
/**
 * Seeds a DISPOSABLE database for the Playwright e2e harness (tests/e2e/).
 *
 * The caller supplies DATABASE_URL. Before opening any connection the script
 * refuses anything that does not look throwaway: a host other than
 * 127.0.0.1/localhost, or a database name without "test"/"e2e", is rejected.
 *
 * It creates the minimum an authenticated session needs: one active company
 * (onboarding already complete, so the app shell renders), one user whose
 * email is already verified, that user's company_admin membership, and the
 * default module entitlements. Nothing here touches email.
 *
 * Password hashing mirrors `hashPassword` in src/lib/auth.ts: bcryptjs at cost
 * 12. A plain .mjs entry script cannot import that TypeScript module, so the
 * scheme is pinned here and the produced digest is verified before it is
 * written — a change of library or cost in production fails this script
 * loudly instead of drifting silently.
 */
import bcrypt from 'bcryptjs';

// Must stay in sync with src/lib/auth.ts (hashPassword: bcryptjs, SALT_ROUNDS 12).
const SALT_ROUNDS = 12;
const SEEDED_HASH_PATTERN = /^\$2[aby]\$12\$/;

// Fixture identity. tests/e2e/ uses the same defaults.
const E2E_EMAIL = (process.env.E2E_EMAIL || 'e2e-owner@accountexpress.test').trim().toLowerCase();
const E2E_PASSWORD = process.env.E2E_PASSWORD || 'E2ePassw0rd!';
const E2E_COMPANY_NAME = process.env.E2E_COMPANY_NAME || 'E2E Fixture Co';
// Bank-rule creation requires at least one GL account; the reviewed lifecycle
// (Vista previa / Activar / Aplicar) only exists for a saved draft rule.
const E2E_GL_ACCOUNT = { code: '6100', name: 'Gastos E2E', accountType: 'expense', normalBalance: 'debit' };

// Mirror of DEFAULT_COMPANY_MODULE_ENTITLEMENT_PROFILE in
// src/lib/services/module-entitlement-initialization.ts (same keys, same
// defaults, same idempotent upsert).
const DEFAULT_COMPANY_MODULE_ENTITLEMENT_PROFILE = [
  { moduleKey: 'accounting', enabled: true },
  { moduleKey: 'banking', enabled: true },
  { moduleKey: 'purchases', enabled: false },
  { moduleKey: 'sales', enabled: false },
  { moduleKey: 'inventory', enabled: false },
];

function refuse(reason) {
  console.error(`[e2e-seed] REFUSED: ${reason}`);
  process.exit(2);
}

const rawUrl = (process.env.DATABASE_URL || '').trim();
if (!rawUrl) {
  refuse('DATABASE_URL is not set. Export the disposable database URL first.');
}

let parsedUrl;
try {
  parsedUrl = new URL(rawUrl);
} catch {
  refuse('DATABASE_URL is not a valid URL.');
}

const host = parsedUrl.hostname;
if (host !== '127.0.0.1' && host !== 'localhost') {
  refuse(`DATABASE_URL host "${host}" is not 127.0.0.1 or localhost.`);
}

const database = decodeURIComponent(parsedUrl.pathname.replace(/^\//, ''));
if (!/test|e2e/i.test(database)) {
  refuse(`DATABASE_URL database "${database}" does not contain "test" or "e2e".`);
}

// Imported only after the checks above: `@prisma/client` loads the repository
// `.env` into process.env while it initializes, so a static import would let a
// real database URL from `.env` reach the checks. An explicitly exported
// DATABASE_URL still wins over `.env` (dotenv never overrides).
const { PrismaClient } = await import('@prisma/client');

async function hashSeedPassword(password) {
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  if (!SEEDED_HASH_PATTERN.test(passwordHash)) {
    throw new Error('seed digest is not a bcryptjs cost-12 hash; refusing to write it');
  }
  return passwordHash;
}

async function seed(prisma) {
  const passwordHash = await hashSeedPassword(E2E_PASSWORD);

  return prisma.$transaction(async (tx) => {
    const user = await tx.user.upsert({
      where: { email: E2E_EMAIL },
      create: {
        email: E2E_EMAIL,
        passwordHash,
        firstName: 'E2E',
        lastName: 'Owner',
        platformRole: 'user',
        isActive: true,
        emailVerifiedAt: new Date(),
      },
      // Re-seeding resets the fixture credential, nothing else.
      update: { passwordHash, isActive: true, emailVerifiedAt: new Date() },
    });

    const existingCompany = await tx.company.findFirst({ where: { legalName: E2E_COMPANY_NAME } });
    const company = existingCompany
      ? await tx.company.update({
          where: { id: existingCompany.id },
          data: { isActive: true, isOnboardingComplete: true },
        })
      : await tx.company.create({
          data: {
            legalName: E2E_COMPANY_NAME,
            entityType: 'BUSINESS',
            isActive: true,
            isOnboardingComplete: true,
          },
        });

    await tx.companyMember.upsert({
      where: { userId_companyId: { userId: user.id, companyId: company.id } },
      create: { userId: user.id, companyId: company.id, role: 'company_admin' },
      update: { role: 'company_admin' },
    });

    await tx.glAccount.upsert({
      where: { companyId_code: { companyId: company.id, code: E2E_GL_ACCOUNT.code } },
      create: { companyId: company.id, ...E2E_GL_ACCOUNT },
      update: { isActive: true },
    });

    for (const { moduleKey, enabled } of DEFAULT_COMPANY_MODULE_ENTITLEMENT_PROFILE) {
      await tx.companyModuleEntitlement.upsert({
        where: { companyId_moduleKey: { companyId: company.id, moduleKey } },
        create: {
          companyId: company.id,
          moduleKey,
          enabled,
          activatedAt: enabled ? new Date() : null,
          deactivatedAt: null,
        },
        // Same empty update as the application initializer: never overwrite.
        update: {},
      });
    }

    return { userId: user.id, companyId: company.id };
  });
}

const prisma = new PrismaClient();
try {
  const { companyId } = await seed(prisma);
  console.log(
    `[e2e-seed] OK user=${E2E_EMAIL} company="${E2E_COMPANY_NAME}" (${companyId}) database=${database} host=${host}`,
  );
} catch (error) {
  // Never echo the connection string: it carries the fixture password.
  const code = typeof error?.code === 'string' ? error.code : 'unknown';
  console.error(`[e2e-seed] FAILED: database operation rejected (code ${code}).`);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect().catch(() => {});
}
