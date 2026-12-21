import { expect, Page, test } from '@playwright/test';

const activeTenantCode = '10CA000001';
const suspendedTenantCode = '10CA000002';
const password = 'PoolduckLocal123!';
const expectedMailStatus = process.env.E2E_EXPECT_MAIL_STATUS ?? 'sent';

async function login(page: Page, input: {
  tenantCode: string;
  identifier: string;
  password?: string;
}) {
  await page.goto('/');
  await page.getByTestId('tenant-code-input').fill(input.tenantCode);
  await page.getByTestId('identifier-input').fill(input.identifier);
  await page.getByTestId('password-input').fill(input.password ?? password);
  await page.getByTestId('login-submit').click();
  await expect(page.getByRole('heading', { name: 'スキャン', exact: true })).toBeVisible();
}

test('MVP GUI: login, rejected/mapped scan, history refresh, and sandbox result', async ({ page }) => {
  test.setTimeout(60_000);
  const licenseResponse = page.waitForResponse((response) =>
    response.url().endsWith('/api/license/check') && response.ok());
  await login(page, {
    tenantCode: activeTenantCode,
    identifier: 'local-operator',
  });

  expect(await (await licenseResponse).json()).toEqual({ status: 'active', can_send: true });
  await expect(page.getByTestId('license-status')).toHaveText('契約中');
  await expect(page.getByText('mvp-local', { exact: true })).toHaveCount(0);
  await expect(page.getByTestId('location-select')).toContainText('Local Office');
  await expect(
    page.getByRole('cell', { name: 'Local Recipient', exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText('l***t@example.local')).toBeVisible();

  await page
    .getByTestId('scan-code-input')
    .fill('E01K0ABC19999');
  await page.getByTestId('scan-submit').click();
  await expect(page.getByText('この教室では利用できないコードです。教室と入退室コードを確認してください。')).toBeVisible();
  await expect(page.getByText('01K0ABC19999')).toHaveCount(0);

  await page
    .getByTestId('scan-code-input')
    .fill('E01K0ABC10001');
  await page.getByTestId('scan-submit').click();

  const latestMailStatus = page.getByTestId('mail-status').first();
  await expect(latestMailStatus).toHaveText('送信待ち（取消期間中）');
  await expect(latestMailStatus).toHaveText(
    expectedMailStatus === 'queued' ? '送信処理待ち' : '送信済み',
    { timeout: 20_000 },
  );
  await expect(page.getByText('01K0ABC10001').first()).toBeVisible();
  await expect(page.getByTestId('scan-action').first()).toHaveText('入室');
  const currentHistoryRow = page
    .getByRole('table', { name: 'スキャン履歴' })
    .getByRole('row')
    .filter({ hasText: '01K0ABC10001' })
    .first();
  await expect(currentHistoryRow).toContainText('Local Recipient');

  await page.reload();
  const persistedHistoryRow = page
    .getByRole('table', { name: 'スキャン履歴' })
    .getByRole('row')
    .filter({ hasText: '01K0ABC10001' })
    .first();
  await expect(persistedHistoryRow).toContainText('Local Recipient');

  // The first job has passed its grace period. The same code now creates a second event.
  await page.getByTestId('scan-code-input').fill('E01K0ABC10001');
  await page.getByTestId('scan-submit').click();
  await expect(page.getByRole('status')).toContainText('入室を記録しました');
  await expect(persistedHistoryRow).toContainText('入室が続けて記録されました。');
  await persistedHistoryRow.getByText('前回のスキャン').click();
  await expect(persistedHistoryRow.locator('time')).toBeVisible();
  await persistedHistoryRow.getByTestId('scan-cancel').click();
  await expect(persistedHistoryRow.getByTestId('mail-status')).toHaveText('キャンセル済み');
  await expect(persistedHistoryRow.getByText('前回のスキャン')).toHaveCount(0);
});

test('history API does not allow a tenant token to select another tenant location', async ({ request }) => {
  const api = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3001';
  const loginResponse = await request.post(api + '/api/auth/login', {
    data: {
      tenant_code: activeTenantCode,
      identifier: 'local-operator',
      password,
    },
  });
  expect(loginResponse.ok()).toBe(true);
  const response = await request.get(
    api + '/api/scan-events?location_id=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  );
  expect(response.status()).toBe(404);
});

test('ADR-017 cancellation survives refresh/relogin and treats a network failure as unknown', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, {
    tenantCode: activeTenantCode,
    identifier: 'local-operator',
  });

  await page.getByTestId('scan-code-input').fill('X01K0ABC10001');
  await page.getByTestId('scan-submit').click();
  const cancel = page.getByTestId('scan-cancel').first();
  await expect(cancel).toContainText('スキャンと送信を取り消す');
  await cancel.scrollIntoViewIfNeeded();
  const statusBox = await page.getByTestId('mail-status').first().boundingBox();
  const cancelBox = await cancel.boundingBox();
  expect(statusBox).not.toBeNull();
  expect(cancelBox).not.toBeNull();
  expect(statusBox?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((statusBox?.x ?? 390) + (statusBox?.width ?? 0)).toBeLessThanOrEqual(390);
  expect(cancelBox?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((cancelBox?.x ?? 390) + (cancelBox?.width ?? 0)).toBeLessThanOrEqual(390);
  expect(cancelBox?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect((cancelBox?.y ?? 0) + (cancelBox?.height ?? 0)).toBeLessThan(844);
  await cancel.click();
  await expect(page.getByTestId('mail-status').first()).toHaveText('キャンセル済み');

  await page.reload();
  await expect(page.getByTestId('mail-status').first()).toHaveText('キャンセル済み');
  await page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(page.getByTestId('tenant-code-input')).toBeVisible();
  await login(page, {
    tenantCode: activeTenantCode,
    identifier: 'local-operator',
  });
  await expect(page.getByTestId('mail-status').first()).toHaveText('キャンセル済み');

  await page.route('**/api/scan-events/*/cancel', (route) => route.abort('failed'));
  await page.getByTestId('scan-code-input').fill('X01K0ABC10001');
  await page.getByTestId('scan-submit').click();
  await page.getByTestId('scan-cancel').first().click();
  await expect(page.getByText('キャンセル結果を確認できませんでした。最新の状態を確認しています。')).toBeVisible();
  await expect(page.getByTestId('mail-status').first()).not.toHaveText('キャンセル済み');
});

test('MVP GUI blocks scan entry for suspended subscriptions', async ({ page }) => {
  const historyResponse = page.waitForResponse((response) =>
    response.url().includes('/api/scan-events?') && response.request().method() === 'GET');
  await login(page, {
    tenantCode: suspendedTenantCode,
    identifier: 'suspended-operator',
  });

  await expect(page.getByTestId('license-status')).toHaveText('利用停止中');
  expect((await historyResponse).ok()).toBe(true);
  await expect(page.getByRole('table', { name: 'スキャン履歴' })).toBeVisible();
  await expect(page.getByText('ご利用を停止しています。')).toBeVisible();
  await expect(page.getByTestId('scan-code-input')).toBeDisabled();
  await expect(page.getByTestId('scan-submit')).toBeDisabled();
});

test('operator can create, edit, deactivate and reactivate a person mapping', async ({ page }) => {
  await login(page, { tenantCode: activeTenantCode, identifier: 'local-operator' });
  await page.getByRole('link', { name: '生徒名簿' }).click();
  const suffix = Date.now().toString();
  const personName = `E2E Person ${suffix}`;
  const updatedPersonName = `${personName} Updated`;
  await page.getByLabel('生徒名').fill(personName);
  await page.getByLabel('通知先メールアドレス').fill(`e2e-${suffix}@example.local`);
  await page.getByRole('button', { name: '生徒を追加', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: personName });
  await expect(row).toBeVisible();
  const personCode = (await row.locator('td').nth(1).innerText()).trim();
  expect(personCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);

  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: 680 });
  await expect(page.getByRole('link', { name: 'ホームに戻る' })).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize(viewport);

  await row.getByRole('button', { name: '入退室コードを表示' }).click();
  const codeDialog = page.getByRole('dialog');
  await expect(codeDialog.getByRole('img')).toHaveCount(4);
  await expect(codeDialog).toContainText(`E${personCode}`);
  await expect(codeDialog).toContainText(`X${personCode}`);
  const downloadPromise = page.waitForEvent('download');
  await codeDialog.getByRole('button', { name: '画像4枚をまとめてダウンロード（ZIP）' }).click();
  expect((await downloadPromise).suggestedFilename()).toBe(`${personCode}-action-codes.zip`);
  await codeDialog.getByRole('button', { name: '閉じる' }).click();

  const nameInput = page.getByLabel('生徒名');
  await row.getByRole('button', { name: '編集' }).click();
  await expect(nameInput).toHaveValue(personName);
  await nameInput.fill(updatedPersonName);
  await page.getByRole('button', { name: '保存' }).click();
  const updatedNameCell = page
    .getByRole('row').filter({ hasText: personCode })
    .getByRole('cell', { name: updatedPersonName, exact: true });
  await expect(updatedNameCell).toBeVisible();
  await page.reload();
  await expect(updatedNameCell).toBeVisible();

  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('row').filter({ hasText: personCode }).getByRole('button', { name: '停止' }).click();
  const inactiveRow = page.getByRole('row').filter({ hasText: personCode });
  await expect(inactiveRow).toContainText('停止');
  page.once('dialog', (dialog) => dialog.accept());
  await inactiveRow.getByRole('button', { name: '再開' }).click();
  const reactivatedRow = page.getByRole('row').filter({ hasText: personCode });
  await expect(reactivatedRow).toContainText('有効');
  page.once('dialog', (dialog) => dialog.accept());
  await reactivatedRow.getByRole('button', { name: '削除', exact: true }).click();
  const pendingRow = page.getByRole('row').filter({ hasText: personCode });
  await expect(pendingRow).toContainText('削除予定（残り14日）');
  await expect(pendingRow.getByRole('button', { name: '復元' })).toBeVisible();
  await pendingRow.getByRole('button', { name: '復元' }).click();
  await expect(page.getByRole('row').filter({ hasText: personCode })).toContainText('有効');
});

test('tenant_manager can manage locations while operator has no location navigation', async ({ page }) => {
  await login(page, { tenantCode: activeTenantCode, identifier: 'local-operator' });
  await expect(page.getByRole('link', { name: '教室管理' })).toHaveCount(0);
  await page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(page.getByTestId('tenant-code-input')).toBeVisible();

  await login(page, { tenantCode: activeTenantCode, identifier: 'tenant-manager@example.local' });
  await expect(page.getByText('mvp-local', { exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: '教室管理' }).click();
  const locationName = `E2E Location ${Date.now()}`;
  await expect(page.getByPlaceholder('教室コード')).toHaveCount(0);
  await expect(page.locator('select')).toHaveCount(0);
  await page.getByPlaceholder('教室名').fill(locationName);
  await page.getByRole('button', { name: '教室を追加' }).click();
  const row = page.getByRole('row').filter({ hasText: locationName });
  await expect(row).toBeVisible();
  const code = (await row.locator('td').first().innerText()).trim();
  expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
  page.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: '停止' }).click();
  const inactiveRow = page.getByRole('row').filter({ hasText: code });
  await expect(inactiveRow).toContainText('停止');
  page.once('dialog', (dialog) => dialog.accept());
  await inactiveRow.getByRole('button', { name: '再開' }).click();
  const reactivatedRow = page.getByRole('row').filter({ hasText: code });
  await expect(reactivatedRow).toContainText('有効');
  page.once('dialog', (dialog) => dialog.accept());
  await reactivatedRow.getByRole('button', { name: '削除', exact: true }).click();
  const pendingRow = page.getByRole('row').filter({ hasText: code });
  await expect(pendingRow).toContainText('削除予定（残り14日）');
  await expect(pendingRow.getByRole('button', { name: '復元' })).toBeVisible();
  await pendingRow.getByRole('button', { name: '復元' }).click();
  await expect(page.getByRole('row').filter({ hasText: code })).toContainText('有効');
});

test('tenant_manager manages operators while operator has no user-management entry', async ({ page }) => {
  await login(page, { tenantCode: activeTenantCode, identifier: 'local-operator' });
  await expect(page.getByRole('link', { name: 'アカウント管理' })).toHaveCount(0);
  await page.goto('/users');
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(page.getByTestId('tenant-code-input')).toBeVisible();

  await login(page, { tenantCode: activeTenantCode, identifier: 'tenant-manager@example.local' });
  await page.getByRole('link', { name: 'アカウント管理' }).click();
  await expect(page.getByRole('heading', { name: 'オペレーターアカウント管理' })).toBeVisible();

  const suffix = Date.now().toString();
  const username = `e2e-operator-${suffix}`;
  await page.getByTestId('create-user-username').fill(username);
  await page.getByTestId('create-user-password').fill('E2Epass123');
  await page.getByTestId('create-user-submit').click();

  const row = page.getByRole('row').filter({ hasText: username });
  await expect(row).toContainText('オペレーター');
  await expect(row).toContainText('有効');

  await row.getByRole('button', { name: 'パスワードをリセット' }).click();
  await row.getByLabel('新しいパスワード').fill('E2Ereset123');
  page.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: 'リセットを確定' }).click();
  await expect(page.getByRole('status')).toContainText('パスワードをリセットしました');

  page.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: '停止' }).click();
  await expect(page.getByRole('row').filter({ hasText: username })).toContainText('停止');
});

test('tenant_manager assigns and revokes operator location access from user management', async ({ page }) => {
  test.setTimeout(60_000);
  await login(page, { tenantCode: activeTenantCode, identifier: 'tenant-manager@example.local' });
  await page.getByRole('link', { name: 'アカウント管理' }).click();

  const suffix = Date.now().toString();
  const username = `e2e-assignment-${suffix}`;
  const operatorPassword = 'E2Eassign123';
  await page.getByTestId('create-user-username').fill(username);
  await page.getByTestId('create-user-password').fill(operatorPassword);
  await page.getByTestId('create-user-submit').click();

  let row = page.getByRole('row').filter({ hasText: username });
  await page.setViewportSize({ width: 900, height: 480 });
  await row.getByRole('button', { name: '教室を設定' }).click();
  let dialog = page.getByRole('dialog');
  const saveButton = dialog.getByRole('button', { name: 'アクセス権を保存' });
  await expect(saveButton).toBeVisible();
  const saveButtonBox = await saveButton.boundingBox();
  expect(saveButtonBox?.y ?? 480).toBeLessThan(480);
  await dialog.getByRole('checkbox', { name: /Local Office/ }).check();
  await dialog.getByRole('checkbox', { name: /Local School/ }).check();
  await saveButton.click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(row).toContainText('Local Office');
  await expect(row).toContainText('Local School');

  await page.getByRole('link', { name: 'ホームに戻る' }).click();
  await page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(page.getByTestId('tenant-code-input')).toBeVisible();
  await login(page, {
    tenantCode: activeTenantCode,
    identifier: username,
    password: operatorPassword,
  });
  await expect(page.getByTestId('location-select')).toContainText('Local Office');
  await expect(page.getByTestId('location-select')).toContainText('Local School');

  await page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(page.getByTestId('tenant-code-input')).toBeVisible();
  await login(page, { tenantCode: activeTenantCode, identifier: 'tenant-manager@example.local' });
  await page.getByRole('link', { name: 'アカウント管理' }).click();
  row = page.getByRole('row').filter({ hasText: username });
  await row.getByRole('button', { name: '教室を設定' }).click();
  dialog = page.getByRole('dialog');
  await dialog.getByRole('checkbox', { name: /Local School/ }).uncheck();
  page.once('dialog', (confirmation) => confirmation.accept());
  await dialog.getByRole('button', { name: 'アクセス権を保存' }).click();
  await expect(page.getByRole('status')).toContainText('権限を取り消した教室には直ちにアクセスできなくなります');

  await page.getByRole('link', { name: 'ホームに戻る' }).click();
  await page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(page.getByTestId('tenant-code-input')).toBeVisible();
  await login(page, {
    tenantCode: activeTenantCode,
    identifier: username,
    password: operatorPassword,
  });
  await expect(page.getByTestId('location-select')).toContainText('Local Office');
  await expect(page.getByTestId('location-select')).not.toContainText('Local School');
});

test.describe('initial tenant login form', () => {
  test.use({ javaScriptEnabled: false });

  test('inputs and submit are disabled before the browser attaches input handlers', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('tenant-code-input')).toBeDisabled();
    await expect(page.getByTestId('identifier-input')).toBeDisabled();
    await expect(page.getByTestId('password-input')).toBeDisabled();
    await expect(page.getByTestId('login-submit')).toBeDisabled();
  });
});
