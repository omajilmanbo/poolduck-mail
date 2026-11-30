import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import argon2 from "argon2";
import { activeTenant } from "./staging-fixture.mjs";
import { readStagingCredentials } from "./staging-credentials.mjs";
import { config } from "dotenv";
import { seedSyntheticSubscription } from "./synthetic-subscriptions.mjs";

config({ path: "../.env", quiet: true });
config({ path: ".env", quiet: true });
config({ path: ".env.local", override: true, quiet: true });

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL || !["test", "staging"].includes(process.env.APP_ENV) ||
    (process.env.APP_ENV === "staging" && (process.env.MAIL_PROVIDER !== "mock" || process.env.REAL_MAIL_SEND_ENABLED !== "false"))) {
  throw new Error("Staging seed requires an explicit test database or mock Staging database.");
}
const passwords = readStagingCredentials(true);

const adapter = new PrismaPg({ connectionString: DATABASE_URL });
const prisma = new PrismaClient({ adapter });

const activeStartAt = new Date("2026-01-01T00:00:00.000Z");
const suspendedEndAt = new Date("2027-01-01T00:00:00.000Z");
const expiredStartAt = new Date("2025-01-01T00:00:00.000Z");
const expiredEndAt = new Date("2025-12-31T23:59:59.000Z");

const tenants = [
  activeTenant,
  {
    id: "11111112-1112-4112-8112-111111111112",
    tenantCode: "5A6E000002",
    name: "Poolduck Staging Suspended Tenant",
    subscriptionStatus: "suspended",
    operator: {
      id: "22222223-2223-4223-8223-222222222223",
      username: "staging-suspended-operator",
      email: "staging-suspended-operator@example.local",
    },
    tenantManager: {
      id: "33333334-3334-4334-8334-333333333334",
      email: "staging-suspended-tenant-manager@example.local",
    },
    location: {
      id: "44444445-4445-4445-8445-444444444445",
      code: "5A6E0002",
      name: "Staging Suspended Office",
      type: "location",
    },
    mapping: {
      id: "55555556-5556-4556-8556-555555555556",
      scanCode: "01K0ABC20002",
      personName: "Staging Suspended Recipient",
      email: "staging-suspended-recipient@example.local",
    },
  },
  {
    id: "66666667-6667-4667-8667-666666666667",
    tenantCode: "5A6E000003",
    name: "Poolduck Staging Expired Tenant",
    subscriptionStatus: "expired",
    operator: {
      id: "77777778-7778-4778-8778-777777777778",
      username: "staging-expired-operator",
      email: "staging-expired-operator@example.local",
    },
    tenantManager: {
      id: "88888889-8889-4889-8889-888888888889",
      email: "staging-expired-tenant-manager@example.local",
    },
    location: {
      id: "99999990-9990-4990-8990-999999999990",
      code: "5A6E0003",
      name: "Staging Expired Office",
      type: "location",
    },
    mapping: {
      id: "abababab-abab-4bab-8bab-abababababab",
      scanCode: "01K0ABC20003",
      personName: "Staging Expired Recipient",
      email: "staging-expired-recipient@example.local",
    },
  },
];

async function ensureFixtureUser({ id, tenantId, username = null, email, password, role }) {
  const user = await prisma.user.upsert({
    where: { id },
    update: {},
    create: { id, tenantId, username, email, role, status: "active", passwordHash: await argon2.hash(password, { type: argon2.argon2id }) },
    select: { tenantId: true, username: true, email: true, role: true },
  });
  if (user.tenantId !== tenantId || user.role !== role || user.username !== username || user.email !== email) {
    throw new Error("Existing identity does not match the expected synthetic user.");
  }
}

async function upsertLocation({ id, tenantId, code, name, type }) {
  const existing = await prisma.location.findFirst({
    where: {
      tenantId,
      OR: [{ id }, { locationCode: code }],
    },
    select: { id: true },
  });

  if (existing) {
    return prisma.location.update({
      where: { id: existing.id },
      data: {
        locationCode: code,
        name,
        type,
        status: "active",
      },
    });
  }

  return prisma.location.create({
    data: {
      id,
      tenantId,
      locationCode: code,
      name,
      type,
      status: "active",
    },
  });
}

async function upsertPersonMapping({
  id,
  tenantId,
  locationId,
  scanCode,
  personName,
  email,
}) {
  const existingByCode = await prisma.personMapping.findFirst({
    where: {
      tenantId,
      locationId,
      personCode: scanCode,
    },
    select: { id: true },
  });
  const existing =
    existingByCode ??
    (await prisma.personMapping.findUnique({
      where: { id },
      select: { id: true },
    }));

  if (existing) {
    return prisma.personMapping.update({
      where: { id: existing.id },
      data: {
        personCode: scanCode,
        scanCode,
        personName,
        email,
        status: "active",
      },
    });
  }

  return prisma.personMapping.create({
    data: {
      id,
      tenantId,
      locationId,
      personCode: scanCode,
      scanCode,
      personName,
      email,
      status: "active",
    },
  });
}

function subscriptionDates(status) {
  if (status === "expired") {
    return {
      startAt: expiredStartAt,
      endAt: expiredEndAt,
    };
  }

  return {
    startAt: activeStartAt,
    endAt: status === "suspended" ? suspendedEndAt : undefined,
  };
}

async function seedTenant(tenant, now) {
  const countedLocations = await prisma.location.count({
    where: { tenantId: tenant.id, status: { not: "purged" } },
  });
  const locationLimit = Math.max(tenant.locationLimit ?? 2, countedLocations);
  await prisma.tenant.upsert({
    where: { id: tenant.id },
    update: {
      tenantCode: tenant.tenantCode,
      name: tenant.name,
      status: "active",
      locationLimit,
    },
    create: {
      id: tenant.id,
      tenantCode: tenant.tenantCode,
      name: tenant.name,
      status: "active",
      locationLimit,
    },
  });

  await seedSyntheticSubscription(prisma, {
    tenantId: tenant.id,
    plan: "mvp-staging",
    status: tenant.subscriptionStatus,
    ...subscriptionDates(tenant.subscriptionStatus),
  }, now);

  await ensureFixtureUser({
    ...tenant.tenantManager,
    tenantId: tenant.id,
    password: passwords[tenant.subscriptionStatus + ".tenant_manager"],
    role: "tenant_manager",
  });

  await ensureFixtureUser({
    ...tenant.operator,
    tenantId: tenant.id,
    password: passwords[tenant.subscriptionStatus + ".operator"],
    role: "operator",
  });

  await upsertLocation({
    ...tenant.location,
    tenantId: tenant.id,
  });

  await prisma.operatorLocationAssignment.upsert({
    where: {
      tenantId_operatorId_locationId: {
        tenantId: tenant.id,
        operatorId: tenant.operator.id,
        locationId: tenant.location.id,
      },
    },
    update: {},
    create: {
      tenantId: tenant.id,
      operatorId: tenant.operator.id,
      locationId: tenant.location.id,
    },
  });

  await upsertPersonMapping({
    ...tenant.mapping,
    tenantId: tenant.id,
    locationId: tenant.location.id,
  });
}

async function main() {
  const now = Date.now();
  for (const tenant of tenants) {
    await seedTenant(tenant, now);
  }

  console.log("Staging synthetic seed completed (3 tenants).");
}

main()
  .finally(async () => {
    await prisma.$disconnect();
  })
  .catch(() => {
    console.error("Staging fixture seed failed; check the private input and expected identities.");
    process.exitCode = 1;
  });
