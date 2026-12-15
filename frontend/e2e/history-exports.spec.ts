import { readFile } from 'node:fs/promises';
import { expect, test, type Download, type Page } from '@playwright/test';
import type { ScanHistoryItem } from '../src/api/client';

test.use({ timezoneId: 'Asia/Tokyo' });

const firstLocation = '10CA1000';
const exportLocation = '10CA1001';
const emptyHistory = { items: [], next_cursor: null };

async function mockWorkspace(page: Page, role = 'tenant_manager') {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    switch (path) {
      case '/api/bulk-mail/availability':
        return route.fulfill({ json: { available: false } });
      case '/api/auth/me':
        return route.fulfill({ json: { user: {
          user_id: '33333333-3333-4333-8333-333333333333',
          tenant_code: '10CA000001',
          username: null,
          role,
          email: 'synthetic@example.local',
        } } });
      case '/api/license/check':
        return route.fulfill({ json: { status: 'active', plan: 'mvp', can_send: true } });
      case '/api/locations':
        return route.fulfill({
          json: [firstLocation, exportLocation].map((location_id, index) => ({
            location_id, location_code: location_id, location_name: 'Synthetic Office ' + index, is_active: true,
          })),
        });
      case '/api/scan-events':
      case '/api/audit-logs':
        return route.fulfill({ json: emptyHistory });
      case '/api/locations/' + firstLocation + '/people':
      case '/api/locations/' + exportLocation + '/people':
      case '/api/users':
        return route.fulfill({ json: [] });
      default:
        return route.abort();
    }
  });
}

test('keeps a long organization name beside the brand without displacing the guide or navigation', async ({ page }) => {
  const name = '合成テスト校 ' + 'NorthEdge'.repeat(24);
  await mockWorkspace(page);
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: {
    role: 'tenant_manager', email: 'synthetic@example.local', tenant_name: name,
  } } }));
  await page.goto('/');
  const header = page.getByRole('main').locator('header');
  const brand = header.getByText('Poolduck Mail', { exact: true });
  const organization = header.getByText(name, { exact: true });
  const guide = header.getByRole('link', { name: '利用ガイド' });
  await expect(organization).toHaveAttribute('title', name);
  await expect(organization).toHaveCSS('text-transform', 'none');
  await expect(guide).toHaveAttribute('href', '/help');
  await expect(guide).toHaveAttribute('target', '_blank');
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const product = (await brand.boundingBox())!;
    const tenant = (await organization.boundingBox())!;
    expect(tenant.width).toBeGreaterThan(0);
    expect(tenant.x).toBeGreaterThanOrEqual(product.x + product.width);
    expect(tenant.y).toBeLessThan(product.y + product.height);
    expect(tenant.x + tenant.width).toBeLessThanOrEqual(width);
    await expect(organization).toHaveCSS('text-overflow', 'ellipsis');
    expect(await organization.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
    expect(await header.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(header.getByRole('button', { name: 'ログアウト' })).toBeVisible();
    await guide.focus();
    await expect(guide).toBeFocused();
  }
});

const exports = [
  {
    label: 'スキャン',
    resource: 'scan-events',
    header: '"received_at","location","person_code","person_name","action","action_source","status","effective_status","canceled_at","mail_job_id","effective_action"',
    row: '"2026-11-19T00:00:00Z","Synthetic Office","01K0ABC80001","Synthetic Person","entry","person_action_code","sent","active","","mail-1","entry"',
  },
  {
    label: 'メール',
    resource: 'mail-jobs',
    header: '"created_at","mail_job_id","tenant","location","person_name","person_code","action","email_masked","status","sent_at"',
    row: '"2026-11-19T00:00:00Z","mail-1","Synthetic Tenant","Synthetic Office","Synthetic Person","01K0ABC80001","entry","s***c@example.local","sent","2026-11-19T00:01:00Z"',
  },
];

for (const { label, resource, header, row } of exports) {
  test(label + ' CSV reports empty results and failure, then downloads rows on retry', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.setFixedTime(new Date('2026-11-19T10:00:00.000Z'));
    await mockWorkspace(page);

    const csv = '\uFEFF' + header;
    const nonEmptyCsv = csv + '\r\n' + row;
    const privateResponse = 'raw export error for synthetic-private@example.local';
    const requests: URL[] = [];
    const downloads: Download[] = [];
    const pageErrors: Error[] = [];
    page.on('download', (download) => downloads.push(download));
    page.on('pageerror', (error) => pageErrors.push(error));

    let responseBody = csv;
    let failNextRequest = false;
    await page.route('**/api/' + resource + '/export?*', async (route) => {
      const request = route.request();
      requests.push(new URL(request.url()));
      expect(request.method()).toBe('GET');
      if (failNextRequest) {
        failNextRequest = false;
        return route.fulfill({ status: 503, json: { message: privateResponse } });
      }
      return route.fulfill({ contentType: 'text/csv; charset=utf-8', body: responseBody });
    });

    await page.goto('/');
    await page.getByTestId('location-select').selectOption(exportLocation);
    await page.getByTestId('history-status-filter').selectOption('sent');
    await expect(page.getByText('スキャン履歴はありません')).toBeVisible();
    const button = page.getByRole('button', { name: label + '履歴をCSV出力', exact: true });
    const empty = page.getByRole('status').filter({ hasText: '該当する' + label + '履歴がないため、CSVには見出しのみが含まれます。' });
    const failed = page.getByRole('status').filter({ hasText: label + '履歴のCSVを出力できませんでした。もう一度お試しください。' });
    const success = page.getByRole('status').filter({ hasText: label + '履歴のCSVのダウンロードを開始しました。' });
    await expect(empty).toHaveCount(0);

    const emptyDownload = page.waitForEvent('download');
    await button.click();
    await expect(empty).toBeVisible();
    const headerFile = await emptyDownload;
    expect(headerFile.suggestedFilename()).toBe(resource + '.csv');
    expect(await readFile(await headerFile.path())).toEqual(Buffer.from(csv));

    failNextRequest = true;
    await button.click();
    await expect(failed).toBeVisible();
    await expect(empty).toHaveCount(0);
    await expect(button).toBeEnabled();
    await expect(page.getByText(privateResponse)).toHaveCount(0);
    expect(downloads).toHaveLength(1);

    responseBody = nonEmptyCsv;
    const retryDownload = page.waitForEvent('download');
    await button.click();
    await expect(success).toBeVisible();
    await expect(failed).toHaveCount(0);
    await expect(page.getByText('スキャン履歴はありません')).toBeVisible();
    const dataFile = await retryDownload;
    expect(dataFile.suggestedFilename()).toBe(resource + '.csv');
    expect(await readFile(await dataFile.path())).toEqual(Buffer.from(nonEmptyCsv));

    const expectedQuery = {
      location_id: exportLocation,
      created_from: '2026-10-20T10:00:00.000Z',
      created_to: '2026-11-19T10:00:00.000Z',
      status: 'sent',
    };
    expect(requests.map((url) => Object.fromEntries(url.searchParams))).toEqual([
      expectedQuery, expectedQuery, expectedQuery,
    ]);
    expect(downloads).toHaveLength(2);
    expect(pageErrors).toEqual([]);
  });
}

test('filters device rows and both CSVs across pages by location, status, action and local dates', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const createdFrom = '2026-11-17T15:00:00.000Z';
  const createdTo = '2026-11-18T14:59:59.999Z';
  const rows = [
    ...Array.from({ length: 28 }, (_, index) => ({
      id: 'matching-' + index,
      createdAt: index === 0 ? createdTo : createdFrom,
      status: 'sent',
      location: exportLocation,
    })),
    { id: 'entry-only', createdAt: createdFrom, status: 'sent', location: exportLocation },
    { id: 'just-before', createdAt: '2026-11-17T14:59:59.999Z', status: 'sent', location: exportLocation },
    { id: 'just-after', createdAt: '2026-11-18T15:00:00.000Z', status: 'sent', location: exportLocation },
    { id: 'failed-1', createdAt: createdFrom, status: 'failed', location: exportLocation },
    { id: 'failed-2', createdAt: createdFrom, status: 'failed', location: exportLocation },
    { id: 'canceled', createdAt: createdFrom, status: 'canceled', location: exportLocation },
    { id: 'other-location', createdAt: createdFrom, status: 'sent', location: firstLocation },
  ];

  function matchingRows(query: URLSearchParams) {
    const from = query.get('created_from');
    const to = query.get('created_to');
    const status = query.get('status');
    return rows.filter((row) =>
      (!query.has('action') || query.get('action') === (row.id === 'entry-only' ? 'entry' : 'exit')) &&
      row.location === query.get('location_id') &&
      (!from || row.createdAt >= from) &&
      (!to || row.createdAt <= to) &&
      (!status || row.status === status),
    );
  }

  await page.clock.setFixedTime(new Date('2026-11-19T10:00:00.000Z'));
  await mockWorkspace(page);
  await page.route('**/api/scan-events?*', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const results = matchingRows(query);
    const offset = query.has('cursor') ? 25 : 0;
    return route.fulfill({
      json: {
        items: results.slice(offset, offset + 25).map((row) => ({
          scan_event_id: row.id,
          person_name: row.id,
          received_at: row.createdAt,
          status: row.status,
          action: 'entry', effective_action: row.id === 'entry-only' ? 'entry' : 'exit',
          action_source: 'person_action_code',
        })),
        next_cursor: results.length > offset + 25 ? 'next-page' : null,
      },
    });
  });

  const requests: Record<string, string>[] = [];
  await page.route(/\/api\/(scan-events|mail-jobs)\/export\?/, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    requests.push(Object.fromEntries(query));
    return route.fulfill({
      contentType: 'text/csv; charset=utf-8',
      body: ['\uFEFF"id"', ...matchingRows(query).map((row) => '"' + row.id + '"')].join('\r\n'),
    });
  });

  await page.goto('/');
  await page.getByTestId('location-select').selectOption(exportLocation);
  await page.getByTestId('history-status-filter').selectOption('sent');
  await page.getByTestId('history-from-filter').fill('2026-11-18');
  await page.getByTestId('history-to-filter').fill('2026-11-18');

  const table = page.getByRole('table', { name: 'スキャン履歴' });
  const action = page.getByRole('combobox', { name: '入退室区分', exact: true });
  await expect(action).toHaveValue('');
  for (const control of [action, page.getByTestId('history-status-filter'), page.getByTestId('history-clear-filters')]) {
    const bounds = await control.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  }
  await page.getByTestId('history-next').click();
  await expect(table.getByText('entry-only')).toBeVisible();
  await action.selectOption({ label: '退室' });
  await expect(page.getByText(/1ページ目/)).toBeVisible();
  await expect(table.getByText('退室', { exact: true })).toHaveCount(25);
  await page.getByTestId('history-refresh').click();
  await expect(table.getByText('matching-0')).toBeVisible();
  const files: string[][] = [];
  for (const rowCount of [26, 4]) {
    await expect(table.getByRole('row')).toHaveCount(rowCount);
    for (const { label, resource } of exports) {
      const download = page.waitForEvent('download');
      await page.getByRole('button', { name: label + '履歴をCSV出力', exact: true }).click();
      const file = await download;
      expect(file.suggestedFilename()).toBe(resource + '.csv');
      const contents = await readFile(await file.path(), 'utf8');
      files.push(contents.split('\r\n').slice(1));
    }
    if (rowCount === 26) await page.getByTestId('history-next').click();
  }

  expect(files.map((file) => file.length)).toEqual([28, 28, 28, 28]);
  const expectedRows = rows.slice(0, 28).map((row) => '"' + row.id + '"');
  expect(files).toEqual(Array.from({ length: 4 }, () => expectedRows));
  const expectedQuery = { location_id: exportLocation, action: 'exit', status: 'sent', created_from: createdFrom, created_to: createdTo };
  expect(requests).toEqual(Array.from({ length: 4 }, () => expectedQuery));
  await action.selectOption({ label: '入室' });
  await expect(table.getByRole('row')).toHaveCount(2);
  await expect(table.getByText('entry-only')).toBeVisible();
  await page.getByTestId('history-clear-filters').click();
  await expect(action).toHaveValue('');
  await expect(table.getByText('matching-0')).toBeVisible();
});

test('explains incomplete, inverted and over-limit export dates', async ({ page }) => {
  await mockWorkspace(page);
  const requests: string[] = [];
  await page.route(/\/api\/(scan-events|mail-jobs)\/export\?/, async (route) => {
    requests.push(route.request().url());
    return route.fulfill({ contentType: 'text/csv; charset=utf-8', body: '\uFEFF"id"' });
  });
  await page.goto('/');
  const buttons = page.getByRole('button', { name: /^(?:スキャン|メール)履歴をCSV出力$/ });
  const from = page.getByTestId('history-from-filter');
  const to = page.getByTestId('history-to-filter');
  await expect(buttons).toHaveCount(2);

  await to.fill('2026-11-01');
  await expect(page.getByRole('status').filter({ hasText: 'CSVを出力するには開始日と終了日の両方を指定してください。' })).toBeVisible();
  await expect(buttons.first()).toBeDisabled();
  await expect(buttons.last()).toBeDisabled();

  await from.fill('2026-10-01');
  await expect(page.getByRole('status').filter({ hasText: 'CSVの出力期間は31日以内にしてください。' })).toBeVisible();
  await expect(buttons.first()).toBeDisabled();
  await expect(buttons.last()).toBeDisabled();

  await from.fill('2026-11-02');
  await expect(page.getByRole('alert').filter({ hasText: '開始日は終了日以前にしてください。' })).toBeVisible();
  await expect(buttons.first()).toBeDisabled();
  await expect(buttons.last()).toBeDisabled();

  await to.clear();
  await expect(page.getByRole('status').filter({ hasText: 'CSVを出力するには開始日と終了日の両方を指定してください。' })).toBeVisible();
  await expect(buttons.first()).toBeDisabled();
  await expect(buttons.last()).toBeDisabled();
  expect(requests).toHaveLength(0);

  await from.fill('2026-10-01');
  await to.fill('2026-10-31');
  await expect(buttons.first()).toBeEnabled();
  await expect(buttons.last()).toBeEnabled();
  const download = page.waitForEvent('download');
  await buttons.first().click();
  await download;
  expect(requests).toHaveLength(1);
});

test('operator can view history but has neither CSV export button', async ({ page }) => {
  await mockWorkspace(page, 'operator');
  await page.goto('/');
  await expect(page.getByText('スキャン履歴はありません')).toBeVisible();
  await expect(page.getByRole('button', { name: 'スキャン履歴をCSV出力' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'メール履歴をCSV出力' })).toHaveCount(0);
});

for (const role of ['operator', 'tenant_manager']) {
  test(`scan history shows the time without internal references for ${role}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const now = '2026-12-10T01:02:03.000Z';
    const deviceTime = '2026-12-10T00:35:00.000Z';
    const manualTime = '2026-12-10T00:45:00.000Z';
    const reason = '系统未通过邮件服务的发信认证，本次任务不会自动重试';
    const row = (id: string, status: ScanHistoryItem['status'], error: string | null): ScanHistoryItem => ({
      scan_event_id: id, location_id: firstLocation, location_name: 'Synthetic Office 0',
      person_code: '01K0ABC80001', person_name: id, scan_code: '01K0ABC80001', scan_type: 'entry',
      action: 'entry', effective_action: 'entry', action_source: 'person_action_code',
      received_at: now, server_time: now, same_action_warning: null,
      status, mail_status: status, effective_status: 'active', canceled_at: null,
      cancel_until: status === 'waiting' ? '2026-12-10T01:02:13.000Z' : null, can_cancel: status === 'waiting',
      mail_job: { mail_job_id: 'synthetic-mail-' + id, action: 'entry', status, sent_at: null, error_message: error },
    });
    const sent = row('Synthetic sent', 'sent', null);
    sent.same_action_warning = { previous_scan_event_id: 'synthetic-previous-device', previous_received_at: deviceTime };
    const failed = row('Synthetic failed', 'failed', reason);
    failed.same_action_warning = {
      previous_scan_event_id: null, previous_adjustment_id: 'synthetic-previous-adjustment', previous_received_at: manualTime,
    };
    const generic = row('Synthetic generic', 'failed', '邮件发送失败');
    const waiting = row('Synthetic waiting', 'waiting', null);
    const longName = '長い利用者名' + 'Synthetic'.repeat(12);
    const items = [sent, failed, generic, waiting, row(longName, 'sent', null)];

    await page.clock.setFixedTime(new Date(now));
    await mockWorkspace(page, role);
    await page.goto('/');
    const table = page.getByRole('table', { name: 'スキャン履歴' });
    await expect(table.getByRole('cell', { name: 'スキャン履歴はありません' })).toHaveAttribute('colspan', '5');
    await page.route(url => url.pathname === '/api/scan-events', route =>
      route.fulfill({ json: { items, next_cursor: null } }));
    await page.route(url => url.pathname === '/api/scan-events/' + encodeURIComponent(sent.scan_event_id), route =>
      route.fulfill({ json: sent }));
    await page.route(url => url.pathname === '/api/scan-events/' + encodeURIComponent(waiting.scan_event_id) + '/cancel', route => {
      expect(route.request().method()).toBe('POST');
      Object.assign(waiting, {
        status: 'canceled', mail_status: 'canceled', effective_status: 'canceled',
        can_cancel: false, canceled_at: now, effective_action: null,
      });
      return route.fulfill({ json: waiting });
    });

    await page.getByTestId('history-refresh').click();
    await expect(table.getByRole('columnheader')).toHaveText(['利用者名', '利用者コード', '入退室区分', '日時', '送信状況']);
    await expect(table.getByRole('cell', { name: '01K0ABC80001', exact: true })).toHaveCount(5);
    const sentRow = table.getByRole('row', { name: /Synthetic sent/ });
    const failedRow = table.getByRole('row', { name: /Synthetic failed/ });
    const waitingRow = table.getByRole('row', { name: /Synthetic waiting/ });
    await expect(sentRow.getByTestId('mail-status')).toHaveText('送信済み');
    await expect(failedRow.getByTestId('mail-status')).toHaveText('送信失敗');
    await expect(failedRow.getByRole('cell', { name: /送信失敗/ })).toContainText('メール送信の認証に失敗しました。自動再試行は行いません。');
    await expect(table).not.toContainText(reason);
    await expect(table.getByRole('row', { name: /Synthetic generic/ }).getByTestId('mail-status')).toHaveText('送信失敗');
    await sentRow.getByText('前回のスキャン', { exact: true }).click();
    await failedRow.getByText('前回の記録（手動登録）', { exact: true }).click();
    await expect(sentRow).toContainText('入室が続けて記録されました。');
    await expect(failedRow).toContainText('入室が続けて記録されました。');
    await expect(sentRow.getByText(/退室のスキャン漏れや、コードの取り違え/)).toBeVisible();
    await expect(waitingRow.getByTestId('mail-status')).toHaveText('送信待ち（取消期間中）');
    const cancel = waitingRow.getByRole('button', { name: /スキャンと送信を取り消す.*残り10秒/ });
    await expect(cancel).toBeEnabled();
    await expect(sentRow.locator('time')).toHaveAttribute('datetime', deviceTime);
    await expect(failedRow.locator('time')).toHaveAttribute('datetime', manualTime);
    await expect(sentRow.locator('time')).toBeVisible();
    await expect(failedRow.locator('time')).toBeVisible();
    await expect(table).not.toContainText(/synthetic-(mail|previous)-|邮件发送失败/);
    await expect(table.getByText(longName)).toBeVisible();
    await expect(sentRow.getByTestId('scan-action').locator('[title]')).toHaveAttribute('title', '入退室コードのスキャン');
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const layout = await table.evaluate((element: HTMLTableElement) => {
        const cells = element.rows[1].cells;
        const warning = cells[2].querySelector('p')!;
        return {
          nameWidth: cells[0].offsetWidth,
          actionWidth: cells[2].offsetWidth,
          timeWidth: cells[3].offsetWidth,
          warningLines: warning.offsetHeight / parseFloat(getComputedStyle(warning).lineHeight),
          overflow: Array.from(element.querySelectorAll('td, p')).some(cell => cell.scrollWidth > cell.clientWidth),
          scrolls: element.scrollWidth > element.parentElement!.clientWidth,
        };
      });
      const countdown = await cancel.evaluate(button => {
        const seconds = button.querySelector('span')!;
        return {
          fits: button.scrollWidth <= button.clientWidth && seconds.scrollWidth <= seconds.clientWidth,
          lines: seconds.offsetHeight / parseFloat(getComputedStyle(seconds).lineHeight),
          height: button.getBoundingClientRect().height,
        };
      });
      expect(countdown.fits).toBe(true);
      expect(countdown.lines).toBe(1);
      expect(countdown.height).toBeLessThanOrEqual(48);
      expect(layout.actionWidth).toBeGreaterThan(layout.nameWidth);
      expect(layout.timeWidth).toBeGreaterThanOrEqual(120);
      expect(layout.warningLines).toBeGreaterThan(0);
      expect(layout.warningLines).toBeLessThanOrEqual(width === 1280 ? 2 : 4);
      expect(layout.overflow).toBe(false);
      expect(layout.scrolls).toBe(width < 1280);
    }
    await sentRow.getByRole('button', { name: 'スキャンの詳細を表示' }).click();
    const detail = page.getByRole('region', { name: 'スキャンの詳細' });
    await expect(detail.getByText('メールに記載された入退室区分')).toBeVisible();
    await detail.getByRole('button', { name: '詳細を閉じる' }).click();
    await expect(detail).toHaveCount(0);
    await cancel.click();
    await expect(waitingRow.getByTestId('mail-status')).toHaveText('キャンセル済み');
  });
}

test('manual occurrence uses its own JST dates and the device CSV keeps all 11 columns', async ({ page }) => {
  await mockWorkspace(page);
  const deviceCsv = '\uFEFF' + exports[0].header + '\r\n' + exports[0].row.replace(/"entry"$/, '"exit"');
  const occurrences: Record<string, string>[] = [];
  const exportsRequested: Record<string, string>[] = [];
  await page.route('**/api/scan-adjustments/missing?*', route => {
    const query = new URL(route.request().url()).searchParams;
    occurrences.push(Object.fromEntries(query));
    const occurred = '2026-11-18T14:59:59.999Z';
    const from = query.get('occurred_from');
    const before = query.get('occurred_before');
    return route.fulfill({ json: {
      items: (!from || occurred >= from) && (!before || occurred < before) ? [{
        adjustment_id: 'manual-1', kind: 'insert_missing_action', action_source: 'manual_adjustment',
        occurred_at: occurred, effective_action: 'entry', location_id: firstLocation, person_name: 'Synthetic Manual Only',
      }] : [], next_cursor: null,
    } });
  });
  await page.route('**/api/scan-events/export?*', route => {
    exportsRequested.push(Object.fromEntries(new URL(route.request().url()).searchParams));
    return route.fulfill({ contentType: 'text/csv; charset=utf-8', body: deviceCsv });
  });

  await page.goto('/');
  await page.getByTestId('history-from-filter').fill('2026-11-18');
  await page.getByTestId('history-to-filter').fill('2026-11-18');
  await page.getByRole('tab', { name: '入退室の手動登録' }).click();
  await page.getByLabel('入退室日（開始）').fill('2026-11-18');
  await page.getByLabel('入退室日（終了）').fill('2026-11-18');
  await expect(page.getByText('Synthetic Manual Only')).toBeVisible();
  await expect.poll(() => occurrences.at(-1)).toEqual({
    location_id: firstLocation, limit: '25', occurred_from: '2026-11-17T15:00:00.000Z', occurred_before: '2026-11-18T15:00:00.000Z',
  });
  await expect(page.getByRole('button', { name: /CSV出力/ })).toHaveCount(0);
  await expect(page.getByLabel('メール送信状況')).toBeHidden();

  await page.getByRole('tab', { name: '端末スキャン' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'スキャン履歴をCSV出力' }).click();
  expect(await readFile(await (await download).path())).toEqual(Buffer.from(deviceCsv));
  expect(exportsRequested).toEqual([{
    location_id: firstLocation, created_from: '2026-11-17T15:00:00.000Z', created_to: '2026-11-18T14:59:59.999Z',
  }]);
});

test.describe('manual history on a midnight daylight-saving transition', () => {
  test.use({ timezoneId: 'America/Santiago' });

  test('ends the filter at local midnight of the following calendar date', async ({ page }) => {
    await mockWorkspace(page, 'operator');
    await page.route('**/api/scan-adjustments/missing?*', route => route.fulfill({ json: emptyHistory }));
    await page.goto('/');
    await page.getByRole('tab', { name: '入退室の手動登録' }).click();
    await page.getByLabel('入退室日（開始）').fill('2024-09-08');
    const query = page.waitForRequest(request => new URL(request.url()).searchParams.has('occurred_before'));
    await page.getByLabel('入退室日（終了）').fill('2024-09-08');
    expect(Object.fromEntries(new URL((await query).url()).searchParams)).toEqual({
      location_id: firstLocation, limit: '25', occurred_from: '2024-09-08T04:00:00.000Z', occurred_before: '2024-09-09T03:00:00.000Z',
    });
  });
});

test.describe('manual scan at a repeated local time', () => {
  test.use({ timezoneId: 'America/New_York' });

  test('requires a choice and saves both occurrences of 01:30 with their selected UTC offset', async ({ page }) => {
    const personCode = '01K0ABC80001';
    await mockWorkspace(page);
    await page.route(`**/api/locations/${firstLocation}/people`, route => route.fulfill({ json: [{
      person_id: personCode, person_code: personCode, person_name: 'Synthetic Person', is_active: true,
    }] }));
    const instants: string[] = [];
    await page.route('**/api/scan-adjustments/missing?*', route => route.fulfill({ json: emptyHistory }));
    await page.route('**/api/scan-adjustments/missing', route => {
      expect(route.request().method()).toBe('POST');
      instants.push(route.request().postDataJSON().occurred_at);
      return route.fulfill({ status: 201, json: { adjustment_id: 'manual-' + instants.length } });
    });
    await page.route('**/api/scan-adjustments/missing/manual-*', route => route.fulfill({ json: {
      adjustment_id: route.request().url().split('/').at(-1), location_id: firstLocation, occurred_at: instants.at(-1), effective_action: 'entry',
    } }));
    await page.goto('/');
    await page.getByRole('tab', { name: '入退室の手動登録' }).click();
    for (const offset of ['UTC-04:00', 'UTC-05:00']) {
      await page.getByRole('button', { name: '記録を追加' }).click();
      await page.getByLabel('対象の利用者').selectOption(personCode);
      await page.getByLabel('入退室日時').fill('2026-11-01T01:30');
      const selection = page.getByLabel('UTCとの時差');
      await expect(selection).toHaveValue('');
      await expect(selection.getByRole('option', { name: /UTC-04:00/ })).toBeAttached();
      await expect(selection.getByRole('option', { name: /UTC-05:00/ })).toBeAttached();
      await page.getByLabel('記録する入退室区分').selectOption('entry');
      await page.getByLabel('変更理由').fill('Synthetic DST backfill');
      await page.getByRole('button', { name: '記録を保存' }).click();
      expect(instants).toHaveLength(offset === 'UTC-04:00' ? 0 : 1);
      await selection.selectOption({ label: offset });
      const saved = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/scan-adjustments/missing'));
      await page.getByRole('button', { name: '記録を保存' }).click();
      expect((await saved).status()).toBe(201);
      await expect(page.getByRole('region', { name: '手動登録の詳細' })).toBeVisible();
    }
    expect(instants).toEqual(['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z']);
  });
});

test('tenant audit CSV still downloads the original bytes', async ({ page }) => {
  await mockWorkspace(page);
  const csv = '\uFEFF"created_at","action"';
  await page.route('**/api/audit-logs/export?*', (route) =>
    route.fulfill({ contentType: 'text/csv; charset=utf-8', body: csv }),
  );
  const auditPage = await page.goto('/audit');
  expect(auditPage?.status()).toBe(200);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: /CSV/ }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('audit-logs.csv');
  expect(await readFile(await file.path())).toEqual(Buffer.from(csv));
});
