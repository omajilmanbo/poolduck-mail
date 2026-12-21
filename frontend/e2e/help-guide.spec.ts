import { expect, test } from '@playwright/test';

for (const { width, height, javaScriptEnabled } of [
  { width: 320, height: 660, javaScriptEnabled: false },
  { width: 390, height: 660, javaScriptEnabled: true },
  { width: 1280, height: 360, javaScriptEnabled: false },
  { width: 1280, height: 800, javaScriptEnabled: true },
]) {
  test.describe(`public guide at ${width}×${height}`, () => {
    test.use({ viewport: { width, height }, javaScriptEnabled });

    test('keyboard navigation, collapsed contents and return from the last chapter', async ({ page }) => {
      const requests: string[] = [];
      await page.route('**/api/**', route => {
        requests.push(route.request().url());
        return route.abort();
      });
      await page.goto('/help');
      const contents = page.getByRole('navigation', { name: '利用ガイドの目次' });
      const toggle = contents.locator('summary');
      const links = contents.getByRole('link');
      const last = page.locator('#faq');
      const back = last.getByRole('link', { name: 'ページの先頭に戻る' });
      const title = page.getByRole('heading', { level: 1, name: '利用ガイド' });
      const overview = page.locator('#help-top dl');
      await expect(overview.locator('dt')).toHaveText(['管理者', 'オペレーター']);
      await expect(overview).toContainText('割り当てられた教室');
      await expect(page.locator('#login')).toContainText('10文字のテナントコード');
      await expect(page.locator('main')).not.toContainText('塾コード');
      const checkTop = async () => {
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
        await expect(page.locator('#help-top')).toBeFocused();
        await expect(title).toBeInViewport({ ratio: 1 });
        await expect(page.getByRole('link', { name: 'ログイン画面またはスキャン画面に戻る' })).toBeInViewport();
      };

      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: '本文へ移動' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('#help-content')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: 'ページの先頭に戻る' }).first()).toBeFocused();

      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(contents.locator('ol')).toBeHidden();
      await back.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await back.click();
      await checkTop();
      await expect(contents.locator('ol')).toBeHidden();

      // Legacy links must still open the collapsed contents.
      await page.goto('/help#help-toc');
      await expect(contents.locator('ol')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(links.first()).toBeFocused();
      await expect(links.first()).toBeInViewport({ ratio: 1 });
      const linkCount = await links.count();
      for (let n = 1; n < linkCount; n++) await page.keyboard.press('Tab');
      await expect(links.last()).toBeFocused();
      await expect(links.last()).toBeInViewport({ ratio: 1 });
      if (height === 360) expect(await contents.evaluate(nav => nav.scrollTop)).toBeGreaterThan(0);
      await expect(links.last()).toHaveCSS('outline-style', 'solid');
      await page.keyboard.press('Enter');
      await expect(last).toBeFocused();
      await expect(last.getByRole('heading')).toBeInViewport({ ratio: 1 });
      if (width === 1280) {
        await expect(contents).toHaveCSS('position', 'sticky');
        await expect(contents).toBeInViewport();
        const sidebar = (await contents.boundingBox())!;
        expect(sidebar.x + sidebar.width).toBeLessThan((await last.boundingBox())!.x);
      } else {
        await expect(contents).toHaveCSS('position', 'static');
      }
      await page.keyboard.press('Tab');
      await expect(back).toBeFocused();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await page.keyboard.press('Enter');
      await checkTop();
      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: 'ログイン画面またはスキャン画面に戻る' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: '管理者の初期設定へ' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: 'オペレーターの受付手順へ' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('#scan')).toBeFocused();
      await expect(page.locator('#scan h2')).toBeInViewport({ ratio: 1 });
      await page.locator('#scan a[href="#help-top"]').click();
      await checkTop();
      await page.getByRole('link', { name: '管理者の初期設定へ' }).click();
      await expect(page.locator('#login')).toBeFocused();
      await page.locator('#login a[href="#help-top"]').click();
      await checkTop();
      await page.getByRole('link', { name: 'オペレーターの受付手順へ' }).focus();
      await page.keyboard.press('Tab');
      await expect(toggle).toBeFocused();
      await expect(toggle).toBeInViewport();
      await page.keyboard.press('Tab');
      await expect(links.first()).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('#login')).toBeFocused();
      await expect(page.locator('#login h2')).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      expect(requests).toEqual([]);
    });
  });
}
