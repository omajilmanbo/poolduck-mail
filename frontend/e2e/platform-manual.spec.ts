import { expect, test } from '@playwright/test';

for (const width of [320, 1280]) {
  test(`platform manual navigation and session expiry at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    const sections = Array.from({ length: 7 }, (_, index) => ({
      title: `検証用の見出しと長い項目名（${index + 1}）`,
      items: ['表示確認用の文章です。'.repeat(10)],
      caution: '注意事項の表示を確認します。',
    }));
    let reads = 0;
    const writes: string[] = [];
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() !== 'GET') writes.push(path);
      switch (path) {
        case '/api/platform/auth/me':
          return route.fulfill({ json: { admin: { platform_admin_id: 'admin-1' } } });
        case '/api/platform/tenants':
          return route.fulfill({ json: [] });
        case '/api/platform/auth/mail-mode':
          return route.fulfill({ json: { mode: 'mock' } });
        case '/api/platform/auth/environment':
          return route.fulfill({ json: { environment: 'unavailable', deletion_enabled: false } });
        case '/api/platform/auth/manual':
          return ++reads <= 2
            ? route.fulfill({ json: { sections } })
            : route.fulfill({ status: 401, json: {} });
        default:
          return route.abort();
      }
    });

    await page.clock.install();
    await page.goto('/platform');
    const open = page.getByRole('button', { name: '運用マニュアル' });
    await expect(open).toBeVisible();
    await page.getByLabel('テナント名').fill('Synthetic');
    expect(reads).toBe(0);
    await open.click();
    const contents = page.getByRole('navigation', { name: '目次' });
    await contents.getByRole('button').last().click();
    const last = page.getByRole('heading', { name: sections[6].title });
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByRole('button', { name: '目次に戻る' }).last().click();
    await expect(contents.getByRole('heading')).toBeFocused();
    await page.getByRole('button', { name: '管理画面に戻る' }).click();
    await expect(open).toBeFocused();
    await expect(page.getByLabel('テナント名')).toHaveValue('Synthetic');
    await expect(last).toHaveCount(0);

    await open.click();
    await expect(last).toBeVisible();
    expect(reads).toBe(2);
    await page.clock.fastForward(60_001);
    await expect(page).toHaveURL(/\/platform\/login$/);
    await expect(last).toHaveCount(0);
    await expect(open).toHaveCount(0);
    expect(writes).toEqual([]);
  });
}
