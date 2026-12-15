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
      const back = last.getByRole('link', { name: '目次に戻る' });

      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: '本文へ移動' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('#help-content')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: '目次に戻る' }).first()).toBeFocused();

      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(contents.locator('ol')).toBeHidden();
      await back.focus();
      await page.keyboard.press('Enter');
      await expect(contents.locator('ol')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(links.first()).toBeFocused();
      await expect(links.first()).toBeInViewport({ ratio: 1 });
      const linkCount = await links.count();
      for (let n = 1; n < linkCount; n++) await page.keyboard.press('Tab');
      await expect(links.last()).toBeFocused();
      await expect(links.last()).toBeInViewport({ ratio: 1 });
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
      await page.keyboard.press('Enter');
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
