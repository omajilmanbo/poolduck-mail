/* global URL, process, fetch, console */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { syntheticSeedDatabaseUrls } from '../../backend/scripts/synthetic-subscriptions-test-db.mjs';

const requireBackend = createRequire(new URL('../../backend/package.json', import.meta.url));
const { Client } = requireBackend('pg');
const argon2 = requireBackend('argon2');
assert.equal(process.env.APP_ENV, 'test');
assert.equal(process.env.MAIL_PROVIDER, 'mock');
assert.equal(process.env.REAL_MAIL_SEND_ENABLED, 'false');
const { adminUrl, databaseName, databaseUrl } = syntheticSeedDatabaseUrls(process.env.DATABASE_URL);
assert.equal(adminUrl.hostname, '127.0.0.1');
assert.equal(databaseUrl.hostname, '127.0.0.1');
assert.equal(adminUrl.search, '');
assert.equal(databaseUrl.search, '');
if (process.argv.includes('--check-config')) {
  console.log('PASS: browser test configuration is restricted to disposable loopback PostgreSQL and mock mail');
  process.exit(0);
}
async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
const apiPort = await freePort();
const webPort = await freePort();
const apiBase = `http://127.0.0.1:${apiPort}`;
const webBase = `http://127.0.0.1:${webPort}`;
const admin = new Client({ connectionString: adminUrl.toString() });
const children = [];
let browser;

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill();
  await Promise.race([exited, sleep(5000).then(() => { throw new Error('Local test server did not stop'); })]);
}

async function assertPortReleased(port) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const server = createServer();
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      await new Promise(resolve => server.close(resolve));
      return;
    } catch (error) {
      if (server.listening) await new Promise(resolve => server.close(resolve));
      if (error.code !== 'EADDRINUSE' || attempt === 49) throw error;
      await sleep(200);
    }
  }
}

async function ready(url, child) {
  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) throw new Error(`${url} process exited ${child.exitCode}`);
    try { const response = await fetch(url); if (response.ok) return; } catch { /* start pending */ }
    await sleep(1000);
  }
  throw new Error(`${url} did not become ready`);
}

async function login(page, password) {
  await page.goto(webBase);
  await page.getByTestId('tenant-code-input').fill('10BR000001');
  await page.getByTestId('identifier-input').fill('manager@browser.example.local');
  await page.getByTestId('password-input').fill(password);
  await page.getByTestId('login-submit').click();
}

await admin.connect();
try {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  try {
    const env = {
      ...process.env, DATABASE_URL: databaseUrl.toString(), NODE_ENV: 'test', APP_ENV: 'test',
      MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: 'false',
      JWT_SECRET: randomUUID(), REFRESH_TOKEN_SECRET: randomUUID(),
      PLATFORM_JWT_SECRET: randomUUID(), PLATFORM_REFRESH_TOKEN_SECRET: randomUUID(),
      APP_PORT: String(apiPort), CORS_ORIGIN: webBase, NEXT_PUBLIC_API_BASE_URL: apiBase,
    };
    execFileSync(process.execPath, [fileURLToPath(new URL('../../backend/node_modules/prisma/build/index.js', import.meta.url)), 'migrate', 'deploy'],
      { cwd: fileURLToPath(new URL('../../backend/', import.meta.url)), env, stdio: 'pipe' });
    const db = new Client({ connectionString: databaseUrl.toString() });
    await db.connect();
    try {
      const tenant = randomUUID();
      const user = randomUUID();
      const temp = `TempA1${randomUUID().replaceAll('-', '')}`;
      const next = `NextB2${randomUUID().replaceAll('-', '')}`;
      await db.query('INSERT INTO tenants (id, tenant_code, name, location_limit, updated_at) VALUES ($1,$2,$3,1,now())',
        [tenant, '10BR000001', 'Synthetic Browser Tenant']);
      await db.query(`INSERT INTO subscriptions (tenant_id, plan, status, start_at, end_at, updated_at)
        VALUES ($1,'mvp','active',now() - interval '1 day',now() + interval '1 day',now())`, [tenant]);
      await db.query(`INSERT INTO users (id, tenant_id, role, email, password_hash, must_change_password, updated_at)
        VALUES ($1,$2,'tenant_manager','manager@browser.example.local',$3,true,now())`,
        [user, tenant, await argon2.hash(temp)]);
      const backend = spawn(process.execPath, ['scripts/initial-password-browser-server.mjs'],
        { cwd: fileURLToPath(new URL('../../backend/', import.meta.url)), env, stdio: 'ignore' });
      children.push(backend);
      const frontend = spawn(process.execPath,
        [fileURLToPath(new URL('../node_modules/next/dist/bin/next', import.meta.url)), 'dev', '-p', String(webPort), '-H', '127.0.0.1'],
        { cwd: fileURLToPath(new URL('../', import.meta.url)), env, stdio: 'ignore' });
      children.push(frontend);
      await Promise.all([ready(`${apiBase}/health`, backend), ready(`${webBase}/healthz`, frontend)]);
      browser = await chromium.launch({ channel: 'chrome', headless: true });
      const a = await browser.newContext();
      const b = await browser.newContext();
      const pageA = await a.newPage();
      const pageB = await b.newPage();
      await login(pageA, temp);
      await pageA.getByRole('heading', { name: '初回ログイン時のパスワード変更' }).waitFor();
      await login(pageB, temp);
      await pageB.getByRole('heading', { name: '初回ログイン時のパスワード変更' }).waitFor();
      const beforeA = await a.cookies(apiBase);
      const beforeB = await b.cookies(apiBase);
      assert.notEqual(beforeA.find(c => c.name === 'poolduck_access')?.value,
        beforeB.find(c => c.name === 'poolduck_access')?.value);
      await pageA.getByLabel('新しいパスワード').fill(next);
      await pageA.getByLabel('確認用パスワード').fill(next);
      await pageA.getByRole('button', { name: '変更して再ログイン' }).click();
      await pageA.getByTestId('tenant-code-input').waitFor();
      await pageB.reload();
      await pageB.getByTestId('tenant-code-input').waitFor();
      await login(pageB, next);
      await pageB.getByRole('heading', { name: 'スキャン', exact: true }).waitFor();
      console.log('PASS: two isolated Chrome contexts logged in; first password changed in A; B reloaded to login; B logged in with new password');
      await a.close();
      await b.close();
    } finally { await db.end(); }
  } finally {
    if (browser) await browser.close();
    try {
      await Promise.all(children.map(stopChild));
      await Promise.all([assertPortReleased(apiPort), assertPortReleased(webPort)]);
      console.log('PASS: temporary backend and frontend loopback ports released');
    } finally {
      await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
    }
  }
} finally { await admin.end(); }
