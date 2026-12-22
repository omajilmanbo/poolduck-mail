import { expect, test } from '@playwright/test';

for (const [width, height] of [[320, 660], [390, 660], [1280, 360], [1280, 800]]) {
  test(`platform manual navigation and session expiry at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const sections = Array.from({ length: 8 }, (_, index) => ({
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
    const last = page.getByRole('heading', { name: sections[sections.length - 1].title });
    const topButtons = page.getByRole('button', { name: 'ページの先頭に戻る' });
    const exit = page.getByRole('button', { name: '管理画面に戻る' });
    await expect(topButtons).toHaveCount(sections.length);
    for (const activation of ['click', 'keyboard']) {
      await contents.getByRole('button').last().click();
      await expect(last).toBeFocused();
      await expect(last).toBeInViewport();
      if (height === 360) expect(await contents.evaluate(nav => nav.scrollTop)).toBeGreaterThan(0);
      await page.keyboard.press('Tab');
      await expect(topButtons.last()).toBeFocused();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      if (activation === 'click') await topButtons.last().click();
      else await page.keyboard.press('Enter');
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      await expect(page.getByRole('main')).toBeFocused();
      await expect(page.getByRole('heading', { name: '運用マニュアル' })).toBeInViewport({ ratio: 1 });
      await expect(contents.getByRole('heading')).toBeInViewport({ ratio: 1 });
      expect(await contents.evaluate(nav => nav.scrollTop)).toBe(0);
      await page.keyboard.press('Tab');
      await expect(exit).toBeFocused();
      expect(reads).toBe(1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await exit.click();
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
