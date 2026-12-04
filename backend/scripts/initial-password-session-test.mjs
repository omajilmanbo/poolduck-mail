import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import argon2 from 'argon2';
import { Client } from 'pg';
import request from 'supertest';

const source = new URL(process.env.DATABASE_URL);
assert(['localhost', '127.0.0.1'].includes(source.hostname), 'Local PostgreSQL only');
assert(process.env.APP_ENV === 'test', 'APP_ENV=test required');
assert(process.env.MAIL_PROVIDER === 'mock' && process.env.REAL_MAIL_SEND_ENABLED === 'false', 'Mock mail only');
source.search = '';
source.pathname = '/postgres';
const admin = new Client({ connectionString: source.href });
const database = `poolduck_auth_${randomUUID().replaceAll('-', '')}`;

await admin.connect();
try {
  await admin.query(`CREATE DATABASE "${database}"`);
  try {
    source.pathname = `/${database}`;
    Object.assign(process.env, {
      DATABASE_URL: source.href, NODE_ENV: 'test', JWT_SECRET: randomUUID(),
      REFRESH_TOKEN_SECRET: randomUUID(), PLATFORM_JWT_SECRET: randomUUID(),
      PLATFORM_REFRESH_TOKEN_SECRET: randomUUID(),
    });
    execFileSync(process.execPath, [
      fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url)), 'migrate', 'deploy',
    ], { cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'pipe' });
    const db = new Client({ connectionString: source.href });
    await db.connect();
    try {
      await verify(db);
    } finally {
      await db.end();
    }
  } finally {
    await admin.query(`DROP DATABASE "${database}"`);
  }
} finally {
  await admin.end();
}

async function verify(db) {
  const { AppModule } = await import('../dist/app.module.js');
  const { AuthService } = await import('../dist/auth/auth.service.js');
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  try {
    await app.listen(0, '127.0.0.1');
    const http = app.getHttpServer();
    const auth = app.get(AuthService);
    const jwt = app.get(JwtService);
    const password = `TempA1${randomUUID().replaceAll('-', '')}`;
    const newPassword = `NewB2${randomUUID().replaceAll('-', '')}`;
    const [tenantA, tenantB, tenantLoginRace, tenantRefreshRace, tenantRollback,
      tenantDoubleChange] = Array.from({ length: 6 }, () => randomUUID());
    const [manager, operator, otherManager] = [randomUUID(), randomUUID(), randomUUID()];
    const [codeA, codeB] = ['10AA000001', '10AA000002'];
    for (const [id, code] of [
      [tenantA, codeA], [tenantB, codeB], [tenantLoginRace, '10AA000003'],
      [tenantRefreshRace, '10AA000004'], [tenantRollback, '10AA000005'],
      [tenantDoubleChange, '10AA000006'],
    ]) {
      await db.query('INSERT INTO tenants (id, tenant_code, name, location_limit, updated_at) VALUES ($1,$2,$3,1,now())',
        [id, code, 'Synthetic Session Tenant']);
      await db.query(`INSERT INTO subscriptions (tenant_id, plan, status, start_at, end_at, updated_at)
        VALUES ($1,'mvp','active',now() - interval '1 day',now() + interval '1 day',now())`, [id]);
    }
    await insertUser(db, manager, tenantA, 'tenant_manager', 'manager@session.example.local', null, password, true);
    await insertUser(db, operator, tenantA, 'operator', null, 'operator-1', password, false);
    await insertUser(db, otherManager, tenantB, 'tenant_manager', 'other@session.example.local', null, password, false);
    const [a, b, sameTenant, otherTenant] = Array.from({ length: 4 }, () => request.agent(http));
    const login = (agent, code, identifier, value = password) => agent.post('/api/auth/login')
      .send({ tenant_code: code, identifier, password: value });
    const aLogin = await login(a, codeA, 'manager@session.example.local').expect(201);
    const bLogin = await login(b, codeA, 'manager@session.example.local').expect(201);
    await login(sameTenant, codeA, 'operator-1').expect(201);
    await login(otherTenant, codeB, 'other@session.example.local').expect(201);
    await a.get('/api/auth/me').expect(200);
    await b.get('/api/auth/me').expect(200);
    const oldAccess = cookie(aLogin, 'poolduck_access');
    const oldRefresh = cookie(bLogin, 'poolduck_refresh');

    await a.post('/api/auth/change-initial-password').send({ new_password: newPassword }).expect(201);
    await request(http).get('/api/auth/me').set('Cookie', oldAccess).expect(401);
    await request(http).post('/api/auth/refresh').set('Cookie', oldRefresh).expect(401);
    await b.get('/api/auth/me').expect(401);
    await b.post('/api/auth/refresh').expect(401);
    await sameTenant.get('/api/auth/me').expect(200);
    await otherTenant.get('/api/auth/me').expect(200);
    await login(request(http), codeA, 'manager@session.example.local').expect(401);
    const relogin = await login(request.agent(http), codeA, 'manager@session.example.local', newPassword).expect(201);
    const sessionId = jwt.decode(cookie(relogin, 'poolduck_access').split('=')[1]).session_id;
    const legacy = jwt.sign({ sub: manager, user_id: manager, tenant_id: tenantA,
      role: 'tenant_manager', token_type: 'access' });
    await request(http).get('/api/auth/me').set('Authorization', `Bearer ${legacy}`).expect(401);
    const linkedLegacy = jwt.sign({ sub: manager, user_id: manager, tenant_id: tenantA,
      role: 'tenant_manager', session_id: sessionId });
    await request(http).get('/api/auth/me').set('Authorization', `Bearer ${linkedLegacy}`).expect(200);
    const foreign = jwt.sign({ sub: otherManager, user_id: otherManager, tenant_id: tenantB,
      role: 'tenant_manager', session_id: sessionId, token_type: 'access' });
    await request(http).get('/api/auth/me').set('Authorization', `Bearer ${foreign}`).expect(401);
    for (const status of ['trial', 'active', 'expired', 'suspended']) {
      await db.query('UPDATE subscriptions SET status=$1 WHERE tenant_id=$2', [status, tenantA]);
      await sameTenant.get('/api/auth/me').expect(200);
    }
    console.log('PASS: two old devices rejected, new password accepted, other users and tenant retained, legacy and foreign sessions rejected');

    await loginRace(db, auth, http, tenantLoginRace, '10AA000003', login);
    await refreshRace(db, auth, http, tenantRefreshRace, '10AA000004', login);
    await doubleChange(db, http, tenantDoubleChange, '10AA000006', login);
    await rollbackProbe(db, http, tenantRollback, '10AA000005', login);
    await measureAuthQuery(db, manager, tenantA, sessionId);
  } finally {
    await app.close();
  }
}

async function insertUser(db, id, tenantId, role, email, username, password, mustChange) {
  await db.query(`INSERT INTO users (id, tenant_id, role, email, username, password_hash, must_change_password, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
  [id, tenantId, role, email, username, await argon2.hash(password), mustChange]);
}

function cookie(response, name) {
  const item = response.headers['set-cookie'].find(value => value.startsWith(`${name}=`));
  assert(item, `${name} cookie missing`);
  return item.split(';')[0];
}

function barrier() {
  let reached;
  let release;
  return {
    reached: new Promise(resolve => { reached = resolve; }),
    wait: new Promise(resolve => { release = resolve; }),
    signal: () => reached(),
    release: () => release(),
  };
}

async function loginRace(db, auth, http, tenantId, code, login) {
  const id = randomUUID();
  const temp = `TempC3${randomUUID().replaceAll('-', '')}`;
  const next = `NextD4${randomUUID().replaceAll('-', '')}`;
  const email = 'race-login@session.example.local';
  await insertUser(db, id, tenantId, 'tenant_manager', email, null, temp, true);
  const changer = request.agent(http);
  await login(changer, code, email, temp).expect(201);
  const gate = barrier();
  const original = auth.verifyPassword.bind(auth);
  let pause = true;
  auth.verifyPassword = async (hash, value) => {
    const matches = await original(hash, value);
    if (pause && value === temp) { pause = false; gate.signal(); await gate.wait; }
    return matches;
  };
  try {
    const pending = login(request(http), code, email, temp).then(result => result);
    await gate.reached;
    await changer.post('/api/auth/change-initial-password').send({ new_password: next }).expect(201);
    gate.release();
    assert.equal((await pending).status, 401);
    await login(request(http), code, email, next).expect(201);
  } finally {
    gate.release();
    auth.verifyPassword = original;
  }
  console.log('PASS: old-password login verified before change cannot create a session after commit');
}

async function refreshRace(db, auth, http, tenantId, code, login) {
  const id = randomUUID();
  const temp = `TempE5${randomUUID().replaceAll('-', '')}`;
  const next = `NextF6${randomUUID().replaceAll('-', '')}`;
  const email = 'race-refresh@session.example.local';
  await insertUser(db, id, tenantId, 'tenant_manager', email, null, temp, true);
  const changer = request.agent(http);
  const refresher = request.agent(http);
  await login(changer, code, email, temp).expect(201);
  await login(refresher, code, email, temp).expect(201);
  const gate = barrier();
  const original = auth.issueTokens.bind(auth);
  let pause = true;
  auth.issueTokens = async (...args) => {
    if (pause) { pause = false; gate.signal(); await gate.wait; }
    return original(...args);
  };
  try {
    const pending = refresher.post('/api/auth/refresh').then(result => result);
    await gate.reached;
    await changer.post('/api/auth/change-initial-password').send({ new_password: next }).expect(201);
    gate.release();
    assert.equal((await pending).status, 401);
  } finally {
    gate.release();
    auth.issueTokens = original;
  }
  console.log('PASS: refresh paused after session read cannot rotate after change commits');
}

async function rollbackProbe(db, http, tenantId, code, login) {
  const id = randomUUID();
  const temp = `TempG7${randomUUID().replaceAll('-', '')}`;
  const next = `NextH8${randomUUID().replaceAll('-', '')}`;
  const email = 'rollback@session.example.local';
  await insertUser(db, id, tenantId, 'tenant_manager', email, null, temp, true);
  const agent = request.agent(http);
  await login(agent, code, email, temp).expect(201);
  await db.query(`CREATE FUNCTION reject_session_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.user_id = '${id}'::uuid AND NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'synthetic revocation failure'; END IF; RETURN NEW; END $$`);
  await db.query(`CREATE TRIGGER reject_session_revocation BEFORE UPDATE ON sessions
    FOR EACH ROW EXECUTE FUNCTION reject_session_revocation()`);
  try {
    await agent.post('/api/auth/change-initial-password').send({ new_password: next }).expect(500);
    await agent.get('/api/auth/me').expect(200);
    await login(request(http), code, email, temp).expect(201);
    await login(request(http), code, email, next).expect(401);
    const { rows: [row] } = await db.query('SELECT must_change_password FROM users WHERE id=$1', [id]);
    assert.equal(row.must_change_password, true);
  } finally {
    await db.query('DROP TRIGGER reject_session_revocation ON sessions');
    await db.query('DROP FUNCTION reject_session_revocation()');
  }
  console.log('PASS: revocation write failure rolls back password and forced-change state');
}

async function doubleChange(db, http, tenantId, code, login) {
  const id = randomUUID();
  const temp = `TempI9${randomUUID().replaceAll('-', '')}`;
  const next = `NextJ1${randomUUID().replaceAll('-', '')}`;
  const email = 'double-change@session.example.local';
  await insertUser(db, id, tenantId, 'tenant_manager', email, null, temp, true);
  const a = request.agent(http);
  const b = request.agent(http);
  await login(a, code, email, temp).expect(201);
  await login(b, code, email, temp).expect(201);
  const results = await Promise.all([a, b].map(agent =>
    agent.post('/api/auth/change-initial-password').send({ new_password: next })
      .then(response => response.status)));
  assert.equal(results.filter(status => status === 201).length, 1);
  assert(results.every(status => [201, 401, 409].includes(status)));
  const { rows: [row] } = await db.query('SELECT count(*)::int AS active FROM sessions WHERE user_id=$1 AND revoked_at IS NULL', [id]);
  assert.equal(row.active, 0);
  console.log('PASS: concurrent double change produces one success and no surviving old sessions');
}

async function measureAuthQuery(db, userId, tenantId, sessionId) {
  const oldSql = 'SELECT id FROM users WHERE id=$1::uuid AND tenant_id=$2::uuid';
  const newSql = `SELECT id FROM users u WHERE u.id=$1::uuid AND u.tenant_id=$2::uuid
    AND EXISTS (SELECT 1 FROM sessions s WHERE s.id=$3::uuid AND s.tenant_id=$2::uuid
      AND s.user_id=u.id AND s.revoked_at IS NULL AND s.expires_at > now())`;
  const sample = async (sql, args) => {
    const durations = [];
    for (let i = 0; i < 100; i += 1) {
      const started = performance.now();
      await db.query(sql, args);
      durations.push(performance.now() - started);
    }
    durations.sort((a, b) => a - b);
    return { p50: durations[49].toFixed(3), p95: durations[94].toFixed(3) };
  };
  const oldResult = await sample(oldSql, [userId, tenantId]);
  const newResult = await sample(newSql, [userId, tenantId, sessionId]);
  console.log(`AUTH QUERY LOCAL SYNTHETIC ms (100 sequential): user-only p50=${oldResult.p50} p95=${oldResult.p95}; session-checked p50=${newResult.p50} p95=${newResult.p95}`);
}
