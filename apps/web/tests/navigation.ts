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

export async function openTopicManagement(page: Page) {
  if (await page.locator('#topic-management').isVisible()) return;
  await openNavigation(page);
  const requested = /^#topic\/([^?]+)/.exec(new URL(page.url()).hash)?.[1];
  const topic = page.locator(
    requested
      ? `[data-open-topic="${requested}"][aria-current="page"]`
      : '[data-open-topic][aria-current="page"]',
  );
  await topic.waitFor({ state: 'attached' });
  const id = await topic.getAttribute('data-open-topic');
  await page.locator(`[data-open-topic="${id}"]`).hover();
  await page.locator(`[data-manage-topic="${id}"]`).click();
  await page.locator('#topic-management').waitFor({ state: 'visible' });
}
