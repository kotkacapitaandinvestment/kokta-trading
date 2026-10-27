// Creates (or promotes) the super admin account, the same way sign-up does.
// Usage: SEED_EMAIL=... SEED_PASSWORD=... [SEED_NAME=...] node scripts/seedSuperAdmin.js
// Runs against DATABASE_URL in server/.env.
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { hashPassword, passwordProblem } from '../src/lib/passwords.js';

const prisma = new PrismaClient();

function initialsFor(name) {
  return name
    .split(' ')
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

async function main() {
  const email = String(process.env.SEED_EMAIL ?? '').trim().toLowerCase();
  const password = process.env.SEED_PASSWORD;
  const name = process.env.SEED_NAME || 'Kotka Admin';

  if (!email || !password) {
    console.error('Usage: SEED_EMAIL=... SEED_PASSWORD=... node scripts/seedSuperAdmin.js');
    process.exit(1);
  }
  const problem = passwordProblem(password, { email, name });
  if (problem) {
    console.error(`Password not accepted: ${problem}`);
    process.exit(1);
  }

  const passwordHash = await hashPassword(password);
  const now = new Date();

  const user = await prisma.user.upsert({
    where: { email },
    // An existing account keeps its data; any other signed-in devices are signed out.
    update: { passwordHash, role: 'super_admin', status: 'active', sessionsValidAfter: now, emailVerifiedAt: now },
    create: {
      name,
      email,
      passwordHash,
      initials: initialsFor(name),
      role: 'super_admin',
      plan: 'Free',
      emailVerifiedAt: now,
      settings: { create: {} },
    },
  });

  console.log(`Seeded super admin: ${user.email} (id: ${user.id}, role: ${user.role})`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
