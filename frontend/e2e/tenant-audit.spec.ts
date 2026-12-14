import { expect, Page, test } from '@playwright/test';
import type { AuditLogItem } from '../src/api/client';

const auditList = /\/api\/audit-logs(?:\?|$)/;
const actor = '44444444-4444-4444-8444-444444444444';
const timestamp = '2026-11-17T01:00:00.000Z';
const filters = {
  created_from: '2026-11-17T00:00:00.000Z',
  created_to: '2026-11-17T02:00:00.000Z',
  action: 'auth.login',
  result: 'success',
  actor_user_id: actor,
};
const items: AuditLogItem[] = Array.from({ length: 31 }, (_, index) => {
  const id = String(31 - index).padStart(12, '0');
  return {
    audit_log_id: `14600400-0000-4000-8000-${id}`,
    created_at: timestamp,
    actor_user_id: actor,
    action: filters.action,
    result: 'success',
    resource_type: 'person_mapping',
    resource_id: id,
    metadata: {},
  };
});
const cursor = 'synthetic+cursor=/';
const recent: AuditLogItem = {
  ...items[0],
  audit_log_id: '14600400-0000-4000-8000-000000000032',
  resource_type: 'fixture',
  resource_id: 'just-now',
  action: 'fixture.historical',
  created_at: '2026-11-17T02:03:44.000Z',
  actor_user_id: null,
};

test.use({ timezoneId: 'Asia/Tokyo' });

async function login(page: Page, identifier: string, tenantCode = '10CA000001') {
  await page.goto('/');
  await page.getByTestId('tenant-code-input').fill(tenantCode);
  await page.getByTestId('identifier-input').fill(identifier);
  await page.getByTestId('password-input').fill('PoolduckLocal123!');
  await page.getByTestId('login-submit').click();
  await expect(page.getByTestId('license-status')).toBeVisible();
}

test('tenant audit pages through the submitted filters and resets on a new query', async ({ page }) => {
  const queries: Record<string, string>[] = [];
  await page.route(auditList, async (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams);
    queries.push(query);
    if (query.action !== filters.action) {
      const inRange = Date.parse(query.created_from) <= Date.parse(recent.created_at)
        && Date.parse(recent.created_at) <= Date.parse(query.created_to);
      await route.fulfill({ json: { items: inRange ? [recent] : [], next_cursor: null } });
      return;
    }
    await route.fulfill({ json: query.cursor === cursor
      ? { items: items.slice(25), next_cursor: null }
      : { items: items.slice(0, 25), next_cursor: cursor } });
  });

  await login(page, 'tenant-manager@example.local');
  await page.clock.setFixedTime(new Date('2026-11-17T02:03:45.000Z'));
  await page.getByRole('link', { name: '操作履歴', exact: true }).click();
  await expect(page.getByRole('heading', { name: '操作履歴', exact: true })).toBeVisible();
  const pagination = page.getByRole('navigation', { name: '操作履歴のページ切り替え' });
  const previous = pagination.getByRole('button', { name: '前のページ' });
  const next = pagination.getByRole('button', { name: '次のページ' });
  const status = pagination.getByRole('status');
  const resources = page.getByRole('cell').filter({ hasText: /^利用者 [0-9]{12}$/ });
  const resourceNames = items.map(({ resource_id }) => `利用者 ${resource_id}`);

  await expect(status).toHaveText('1ページ目・1件');
  const recentRow = page.getByRole('row').filter({ hasText: '不明な対象' });
  await expect(recentRow.getByText('不明な操作')).toBeVisible();
  await expect(recentRow).not.toContainText(/fixture|just-now/);
  await expect(recentRow.getByText('操作者の記録なし')).toBeVisible();
  await expect(page.getByLabel('開始日時')).toHaveValue('2026-11-10T11:03');
  await expect(page.getByLabel('終了日時')).toHaveValue('2026-11-17T11:04');
  expect(queries[0]).toEqual({
    created_from: '2026-11-10T02:03:00.000Z',
    created_to: '2026-11-17T02:04:00.000Z',
  });

  await page.getByLabel('開始日時').fill('2026-11-17T09:00');
  await page.getByLabel('終了日時').fill('2026-11-17T11:00');
  await page.getByLabel('操作の種類').selectOption({ label: 'ログイン' });
  await page.getByLabel('結果', { exact: true }).selectOption({ label: '成功' });
  const actors = page.getByLabel('操作者');
  await expect(actors).toBeHidden();
  await page.getByText('詳細条件', { exact: true }).click();
  // The real /api/users response only contains the current tenant's seeded operator.
  await expect(actors.getByRole('option')).toHaveText(['すべての操作者', '自分（管理者）', 'local-operator']);
  await actors.selectOption({ label: 'local-operator' });
  await page.getByRole('button', { name: '検索', exact: true }).click();
  await expect(status).toHaveText('1ページ目・25件');
  await expect(resources).toHaveText(resourceNames.slice(0, 25));
  const firstRow = page.getByRole('row').filter({ hasText: resourceNames[0] });
  await expect(firstRow.getByRole('cell', { name: 'ログイン', exact: true })).toBeVisible();
  await expect(firstRow.getByRole('cell', { name: 'local-operator', exact: true })).toBeVisible();
  await expect(firstRow.getByRole('cell', { name: '成功', exact: true })).toBeVisible();
  await expect(previous).toBeDisabled();

  await page.getByLabel('操作の種類').selectOption({ label: 'すべての操作' });
  await page.getByLabel('結果', { exact: true }).selectOption({ label: 'すべての結果' });
  await actors.selectOption({ label: 'すべての操作者' });
  await next.click();
  await expect(status).toHaveText('2ページ目・6件');
  await expect(resources).toHaveText(resourceNames.slice(25));
  await expect(next).toBeDisabled();
  expect(queries.at(-1)).toEqual({ ...filters, cursor });

  await previous.click();
  await expect(status).toHaveText('1ページ目・25件');
  await expect(resources).toHaveText(resourceNames.slice(0, 25));
  expect(queries.at(-1)).toEqual(filters);

  await next.click();
  await expect(status).toHaveText('2ページ目・6件');
  await page.getByRole('button', { name: '検索', exact: true }).click();
  await expect(status).toHaveText('1ページ目・0件');
  await expect(resources).toHaveCount(0);
  await expect(previous).toBeDisabled();
  await expect(next).toBeDisabled();
  expect(queries.at(-1)).toEqual({ created_from: filters.created_from, created_to: filters.created_to });
});

test('operator cannot open tenant audit or use the list API with a cursor', async ({ page }) => {
  // Use the separately seeded operator to isolate the workspace login quota.
  await login(page, 'suspended-operator', '10CA000002');
  await expect(page.getByRole('link', { name: '操作履歴', exact: true })).toHaveCount(0);
  const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3001';
  const denied = await page.request.get(`${apiBase}/api/audit-logs?cursor=${encodeURIComponent(cursor)}`);
  expect(denied.status()).toBe(403);
  expect(await denied.json()).toMatchObject({ code: 'ROLE_FORBIDDEN' });

  await page.goto('/audit');
  await expect(page).toHaveURL('/');
  await expect(page.getByTestId('license-status')).toBeVisible();
});
