import type { Page } from '@playwright/test';

export async function openNavigation(page: Page) {
  const toggle = page.locator('.platform-navigation-toggle');
  await toggle.waitFor({ state: 'attached' });
  if (
    (await toggle.isVisible()) &&
    !(await page.locator('.platform-navigation-drawer').isVisible())
  )
    await toggle.click();
}
