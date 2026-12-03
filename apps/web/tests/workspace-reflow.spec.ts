import { expect, test, type Page } from '@playwright/test';
import { openNavigation } from './navigation';

const sourceId = '11111111-1111-4111-8111-111111111111';
const taskId = '33333333-3333-4333-8333-333333333333';
const task = {
  id: taskId,
  name: '跨屏阅读调查',
  objective: '核对原始来源',
  guidance: '',
  mode: 'find',
  enabled: false,
  intervalSeconds: 86400,
  nextRunAt: '2026-12-03T00:00:00Z',
  summary: '',
  nextActions: [],
};
const at = '2026-12-03T00:00:00Z';
async function fixture(page: Page) {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = { items: [] };
    if (path === '/api/settings') data = { language: 'zh' };
    if (path === '/api/overview')
      data = {
        sources: Array.from({ length: 20 }, (_, i) => ({
          id: i
            ? `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`
            : sourceId,
          name: `阅读来源 ${i + 1}`,
          type: 'rss',
          enabled: true,
          url: 'https://example.com/feed',
          intervalSeconds: 1200,
          itemCount: 40,
          recentItemCount: 40,
          createdAt: at,
          updatedAt: at,
          running: false,
          lastRun: null,
          consecutiveFailures: 0,
        })),
        serverTime: at,
      };
    if (path.endsWith('/items'))
      data = Array.from({ length: 40 }, (_, i) => ({
        id: `article-${i}`,
        externalId: `article-${i}`,
        sourceId,
        title: `阅读条目 ${i + 1}`,
        summary: '用于核对来源内容与当前阅读位置。'.repeat(8),
        contentHtml: '<p>完整保存的原文。</p>',
        publishedAt: at,
        firstSeenAt: at,
        lastSeenAt: at,
      }));
    if (path.endsWith('/runs') || path.endsWith('/repairs')) data = [];
    if (path === '/api/research/tasks')
      data = {
        items: Array.from({ length: 20 }, (_, i) => ({
          ...task,
          id: i
            ? `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`
            : taskId,
          name: `跨屏阅读调查 ${i + 1}`,
        })),
      };
    if (path === '/api/research/tasks/' + taskId)
      data = {
        task,
        candidates: [],
        moreRuns: false,
        runs: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            taskId,
            status: 'partial',
            startedAt: at,
            finishedAt: at,
            trigger: 'manual',
            summary: '逐条核对的频道',
            sourceIds: [],
            toolCalls: 1,
            tokens: 10,
            usageEstimated: false,
            errorCode: null,
            details: {
              mode: 'find',
              steps: [],
              findings: Array.from({ length: 30 }, (_, i) => ({
                id: `finding-${i}`,
                name: `核对频道 ${i + 1}`,
                url: 'https://example.com/articles',
                discoveredFrom: 'https://example.com',
                reason: '已核对发布者身份、原始材料和更新记录。'.repeat(8),
                status: 'pending',
                evidence: [],
              })),
            },
          },
        ],
      };

    return route.fulfill({ json: data });
  });
}
async function openSource(page: Page, width: number) {
  await page.setViewportSize({ width, height: 720 });
  await fixture(page);
  await page.goto('/#sources/' + sourceId);
  await expect(page.locator('.article-entry')).toHaveCount(40);
}
async function visible(page: Page, selector: string) {
  return page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top =
      document
        .querySelector('.platform-mobile-navigation')
        ?.getBoundingClientRect().bottom ?? 0;
    return r.top >= top && r.bottom <= innerHeight;
  });
}
for (const [from, to] of [
  [1280, 390],
  [390, 1280],
  [651, 650],
  [900, 901],
]) {
  test(`visible content search survives reflow ${from} to ${to}`, async ({
    page,
  }) => {
    await openSource(page, from!);
    await page.locator('#filter').focus();
    await expect.poll(() => visible(page, '#filter')).toBe(true);
    await page.setViewportSize({ width: to!, height: 640 });
    await expect(page.locator('#filter')).toBeFocused();
    await expect.poll(() => visible(page, '#filter')).toBe(true);
    await page.keyboard.type('阅读条目 20');
    await expect(page.locator('.article-entry')).toHaveCount(1);
  });
}
test('reading survives reflow without returning to an offscreen focused search', async ({
  page,
}) => {
  await openSource(page, 1280);
  await page.locator('#filter').focus();
  const article = page.locator('.article-entry').nth(20);
  await article.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const before = await article.boundingBox();
  await page.setViewportSize({ width: 390, height: 640 });
  await expect
    .poll(async () => (await article.boundingBox())!.y)
    .toBeLessThan(80);
  expect((await article.boundingBox())!.y).toBeGreaterThan(-80);
  expect(before!.y).toBeLessThan(80);
  await expect(page.locator('#filter')).toBeFocused();
});
test('scrolled heading stays below persistent mobile navigation', async ({
  page,
}) => {
  await openSource(page, 390);
  const title = page.locator('#source-detail h2');
  await title.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  expect(
    await title.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + 6, r.top + 10));
    }),
  ).toBe(true);
});
test('closing a drawer during desktop reflow preserves the selected navigation control', async ({
  page,
}) => {
  await openSource(page, 390);
  await openNavigation(page);
  await page.locator('#nav-research').focus();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.locator('.platform-navigation-drawer')).not.toBeVisible();
  await expect(page.locator('#nav-research')).toBeFocused();
});

for (const [from, to] of [
  [1280, 390],
  [390, 1280],
  [1051, 1050],
  [650, 651],
]) {
  test(`discovery evidence and its run choice survive reflow ${from} to ${to}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: from!, height: 720 });
    await fixture(page);
    await page.goto('/#research/' + taskId);
    await expect(page.locator('.research-candidate')).toHaveCount(30);
    const selector = page.locator('#research-run-select');
    await selector.focus();
    await page.setViewportSize({ width: to!, height: 640 });
    await expect(selector).toBeFocused();
    await expect.poll(() => visible(page, '#research-run-select')).toBe(true);
    const card = page.locator('.research-candidate').nth(15);
    await card.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const location = page.url();
    await page.setViewportSize({ width: from!, height: 720 });
    await expect
      .poll(async () => Math.abs((await card.boundingBox())!.y))
      .toBeLessThan(80);
    await expect(selector).toBeFocused();
    expect(page.url()).toBe(location);
    await card.locator('summary').click();
    await expect(card.locator('details')).toHaveAttribute('open', '');
    await page.setViewportSize({ width: to!, height: 420 });
    await expect(card.locator('summary')).toBeFocused();
    await expect(card.locator('details')).toHaveAttribute('open', '');
  });
}
test('a page at the top stays at the top when only viewport height changes', async ({
  page,
}) => {
  await openSource(page, 390);
  await page.evaluate(async () => {
    (document.activeElement as HTMLElement)?.blur();
    window.scrollTo(0, 0);
    // Let the reading observer receive this explicit scroll reset before a
    // second, independent viewport change freezes the previous anchor.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await page.setViewportSize({ width: 390, height: 420 });
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
});

test('desktop navigation focus transfers to the mobile drawer trigger on shrink', async ({
  page,
}) => {
  await openSource(page, 1280);
  await page.locator('#nav-research').focus();
  await page.setViewportSize({ width: 390, height: 640 });
  await expect(page.locator('.platform-navigation-toggle')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.platform-navigation-drawer')).toBeVisible();
});
