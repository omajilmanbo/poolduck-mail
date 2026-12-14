import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { expect, test } from '@playwright/test';

// The fixture enforces local PostgreSQL, synthetic identities and mock-only mail.
function fixture<T>(...args: string[]): T {
  const script = path.resolve(process.cwd(), '../backend/scripts/bulk-mail-mock-fixture.mjs');
  return JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' }));
}

test('operator confirms three people as one group and reads both history panels', async ({ page, request }) => {
  test.skip(!process.env.DATABASE_URL, 'Requires the local mock database fixture.');
  test.setTimeout(60_000);
  const { tenantCode, password } = fixture<{ tenantCode: string; password: string }>('prepare');
  const api = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3001';
  await page.goto('/');
  await page.getByTestId('tenant-code-input').fill(tenantCode);
  await page.getByTestId('identifier-input').fill('bulk-operator');
  await page.getByTestId('password-input').fill(password);
  await page.getByTestId('login-submit').click();
  await page.getByRole('link', { name: '一斉メール' }).click();

  const pine = page.getByRole('checkbox', { name: '松馆の送信対象者を全員選択' });
  await expect(pine).not.toBeChecked();
  await expect(page.getByText('梅馆')).toHaveCount(0);
  await expect(page.getByText('旧馆')).toHaveCount(0);
  await page.getByRole('button', { name: '松馆' }).click();
  await expect(page.getByRole('checkbox', { name: /已退订人员/ })).toBeDisabled();
  await expect(page.getByText('2人中0人を選択')).toBeVisible();
  await pine.check();
  await expect(page.getByText('2人中2人を選択')).toBeVisible();
  await page.getByRole('checkbox', { name: '竹馆の送信対象者を全員選択' }).check();
  await page.getByLabel('件名', { exact: true }).fill('周五接待时间');
  await page.getByLabel('本文', { exact: true }).fill('周五下午两点开始。\n请从东门进入。');
  await page.getByRole('button', { name: '送信内容を確認' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('2拠点・3人・2件のメールアドレス');
  await expect(dialog).toContainText('周五接待时间');
  await expect(dialog).toContainText('请从东门进入。');
  await dialog.getByRole('button', { name: '編集に戻る' }).click();
  expect(fixture('inspect', tenantCode)).toEqual({ batches: 0, scanEvents: 0, scanJobs: 0 });
  await page.getByRole('button', { name: '送信内容を確認' }).click();
  const confirmation = page.waitForResponse(r => r.url().endsWith('/bulk-mail/confirm') && r.request().method() === 'POST');
  await dialog.getByRole('button', { name: '一斉送信する' }).click();
  const response = await confirmation;
  expect(response.ok()).toBeTruthy();
  const { id } = await response.json() as { id: string };
  const replay = await page.request.post(api + '/api/bulk-mail/confirm', { data: response.request().postDataJSON() });
  expect(response.request().postDataJSON()).toEqual({ preview_id: expect.any(String) });
  expect(await replay.json()).toEqual({ id });
  await expect.poll(() => fixture('inspect', tenantCode, id), { timeout: 15_000 }).toMatchObject({
    batches: 1, scanEvents: 0, scanJobs: 0, people: 3, addresses: 2, groups: 1, attempts: [{ targets: 2 }],
  });
  const failed = process.env.MAIL_MOCK_SEND_RESULT === 'failure';
  await expect.poll(() => fixture('inspect', tenantCode, id)).toMatchObject({
    attempts: [{ targets: 2, accepted: failed ? 0 : 2, status: failed ? 'temporary_rejection' : 'accepted' }],
  });
  await page.reload();
  const history = page.getByRole('table', { name: '送信履歴' });
  await expect(history.getByRole('columnheader')).toHaveText(['日付', '宛先', 'メール内容']);
  await expect(history.getByText('周五接待时间')).toHaveCount(0);
  await history.getByRole('button', { name: '宛先' }).click();
  await history.getByRole('button', { name: 'メール内容' }).click();
  await expect(history).toContainText('甲三');
  await expect(history).toContainText('共有アドレス');
  await history.getByRole('button', { name: '宛先' }).click();
  await expect(history.getByText('甲三')).toHaveCount(0);
  await expect(history).toContainText('周五接待时间');
  await expect(history).toContainText('请从东门进入。');
  const stop = history.getByRole('button', { name: /停止/ });
  if (failed) {
    // The original confirmation is gone after the refresh. A new draft and preview
    // must still leave the old waiting batch accessible from its own record.
    await expect(stop).toBeVisible();
    await pine.check();
    await page.getByLabel('件名', { exact: true }).fill('另一个草稿');
    await page.getByLabel('本文', { exact: true }).fill('新草稿仍待确认。');
    await page.getByRole('button', { name: '送信内容を確認' }).click();
    await dialog.getByRole('button', { name: '編集に戻る' }).click();
    await stop.click();
    await expect(stop).toHaveCount(0);
    expect(fixture('inspect', tenantCode, id)).toMatchObject({
      batches: 1, groupStates: ['canceled'], attempts: [{ status: 'temporary_rejection', accepted: 0 }],
    });
  } else {
    await expect(stop).toHaveCount(0);
  }

  // A separate cookie jar checks the peer and manager using normal login.
  for (const [identifier, visible] of [['bulk-peer', false], ['bulk-manager@example.invalid', true]] as const) {
    const login = await request.post(api + '/api/auth/login', { data: { tenant_code: tenantCode, identifier, password } });
    expect(login.ok()).toBeTruthy();
    const list = await request.get(api + '/api/bulk-mail/records');
    expect((await list.json()).records).toHaveLength(visible ? 1 : 0);
    for (const detail of ['recipients', 'content']) {
      expect((await request.get(api + '/api/bulk-mail/records/' + id + '/' + detail)).status()).toBe(visible ? 200 : 404);
    }
  }
  const other = fixture<{ tenantCode: string; password: string }>('prepare');
  const originalPeople = (await (await page.request.get(api + '/api/bulk-mail/recipients')).json()).locations
    .flatMap((place: { people: { id: string }[] }) => place.people.map(p => p.id));
  for (const identifier of ['bulk-operator', 'bulk-manager@example.invalid']) {
    const login = await request.post(api + '/api/auth/login', { data: {
      tenant_code: other.tenantCode, identifier, password: other.password,
    } });
    expect(login.ok()).toBeTruthy();
    const tree = await (await request.get(api + '/api/bulk-mail/recipients')).json();
    expect(tree.locations.map((place: { name: string }) => place.name).includes('梅馆')).toBe(identifier.includes('@'));
    const people = tree.locations.flatMap((place: { people: { id: string; eligibility: string }[] }) => place.people);
    expect(people).toHaveLength(4);
    expect(people.some((p: { id: string }) => originalPeople.includes(p.id))).toBe(false);
    expect(JSON.stringify(tree)).not.toContain('@example.invalid');
    const eligible = people.filter((p: { eligibility: string }) => p.eligibility === 'eligible');
    const notice = { subject: '合成核对', body: '仅预览', person_ids: eligible.map((p: { id: string }) => p.id) };
    expect((await request.post(api + '/api/bulk-mail/preview', { data: notice })).ok()).toBeTruthy();
    expect((await request.post(api + '/api/bulk-mail/preview', { data: { ...notice,
      person_ids: [...notice.person_ids, originalPeople[0]] } })).status()).toBe(409);
    expect(fixture('inspect', other.tenantCode)).toEqual({ batches: 0, scanEvents: 0, scanJobs: 0 });
  }
  expect((await (await request.get(api + '/api/bulk-mail/records')).json()).records).toHaveLength(0);
  for (const detail of ['recipients', 'content']) {
    expect((await request.get(api + '/api/bulk-mail/records/' + id + '/' + detail)).status()).toBe(404);
  }
  fixture('revoke', tenantCode);
  await page.reload();
  await expect(page.getByText('送信履歴はありません。')).toBeVisible();
  for (const detail of ['recipients', 'content']) {
    expect((await page.request.get(api + '/api/bulk-mail/records/' + id + '/' + detail)).status()).toBe(404);
  }
});
