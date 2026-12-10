import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import prismaClient from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { localPostgresUrl } from './synthetic-subscriptions-test-db.mjs';

const url = localPostgresUrl(process.env.DATABASE_URL);
if (!['local', 'test', 'ci'].includes(process.env.APP_ENV) ||
    !/^\/[A-Za-z0-9_]+$/.test(url.pathname) ||
    process.env.MAIL_PROVIDER !== 'mock' || process.env.REAL_MAIL_SEND_ENABLED !== 'false') {
  throw new Error('Use an isolated local mock database.');
}
const prisma = new prismaClient.PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
const fixtureName = 'ADR-031 合成验收';
const code = (bytes) => randomBytes(bytes).toString('hex').toUpperCase();

async function prepare() {
  const password = randomBytes(20).toString('hex');
  const passwordHash = await argon2.hash(password);
  const tenantCode = code(5);
  await prisma.$transaction(async (tx) => {
    const tenant = await tx.tenant.create({ data: { name: fixtureName, tenantCode, locationLimit: 4 } });
    const tenantId = tenant.id;
    await tx.subscription.create({ data: { tenantId, status: 'active', plan: 'mock',
      startAt: new Date(Date.now() - 86_400_000), endAt: new Date(Date.now() + 7 * 86_400_000) } });
    const operator = await tx.user.create({ data: { tenantId, username: 'bulk-operator', passwordHash, role: 'operator', status: 'active' } });
    const peer = await tx.user.create({ data: { tenantId, username: 'bulk-peer', passwordHash, role: 'operator', status: 'active' } });
    await tx.user.create({ data: { tenantId, email: 'bulk-manager@example.invalid', passwordHash, role: 'tenant_manager', status: 'active' } });
    for (const [name, names] of [['松馆', ['甲一', '甲二', '甲四', '已退订人员']], ['竹馆', ['甲三']], ['梅馆', []], ['旧馆', []]]) {
      const location = await tx.location.create({ data: { tenantId, name, locationCode: code(4), status: name === '旧馆' ? 'inactive' : 'active' } });
      if (name === '梅馆') continue;
      await tx.operatorLocationAssignment.createMany({ data: [operator, peer].map(user => ({
        tenantId, locationId: location.id, operatorId: user.id,
      })) });
      for (const personName of names) {
        const email = personName === '已退订人员' ? 'stopped@example.invalid'
          : personName === '甲二' ? 'other@example.invalid' : 'shared@example.invalid';
        const personCode = code(6);
        const person = await tx.personMapping.create({ data: { tenantId, locationId: location.id, personName,
          email, personCode, scanCode: personCode, status: personName === '甲四' ? 'inactive' : 'active' } });
        if (personName === '已退订人员') {
          await tx.bulkMailOptOut.create({ data: { tenantId, email: '  STOPPED@example.invalid ' } });
        }
        if (personName === '甲二') {
          await tx.bulkMailConsent.create({ data: { tenantId, locationId: location.id, personId: person.id, email } });
        }
      }
    }
  });
  return { tenantCode, password };
}

async function inspect(command, tenantCode, batchId) {
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { tenantCode, name: fixtureName } });
  const tenantId = tenant.id;
  if (command === 'revoke') {
    const location = await prisma.location.findFirstOrThrow({ where: { tenantId, name: '竹馆' } });
    const operator = await prisma.user.findFirstOrThrow({ where: { tenantId, username: 'bulk-operator' } });
    return prisma.operatorLocationAssignment.deleteMany({ where: { tenantId, locationId: location.id, operatorId: operator.id } });
  }
  if (command !== 'inspect') throw new Error('Unknown fixture command.');
  const batches = await prisma.bulkMailBatch.count({ where: { tenantId } });
  const scanEvents = await prisma.scanEvent.count({ where: { tenantId } });
  const scanJobs = await prisma.mailJob.count({ where: { tenantId } });
  if (!batchId) return { batches, scanEvents, scanJobs };
  const batch = await prisma.bulkMailBatch.findUniqueOrThrow({ where: { tenantId_id: { tenantId, id: batchId } },
    include: { recipients: true, groups: { include: { attempts: true } } } });
  return { batches, scanEvents, scanJobs, people: batch.recipients.length,
    addresses: new Set(batch.recipients.map((r) => r.email)).size,
    groups: batch.groups.length, groupStates: batch.groups.map(g => g.status),
    attempts: batch.groups.flatMap((g) => g.attempts.map((a) =>
      ({ targets: a.targetCount, accepted: a.acceptedCount, status: a.status }))) };
}

try {
  const [command = 'prepare', tenantCode, batchId] = process.argv.slice(2);
  console.log(JSON.stringify(command === 'prepare' ? await prepare() : await inspect(command, tenantCode, batchId)));
} finally {
  await prisma.$disconnect();
}
