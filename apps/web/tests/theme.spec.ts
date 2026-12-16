import { expect, test, type Page, type Locator } from '@playwright/test';
import { openNavigation } from './navigation';

const sourceId = '11111111-1111-4111-8111-111111111111';
const topicId = '22222222-2222-4222-8222-222222222222';
const now = '2026-11-29T08:00:00Z';

async function fixture(page: Page, language = 'zh') {
  const source = {
    id: sourceId,
    name: '公开资料',
    type: 'rss',
    enabled: true,
    url: 'https://example.com/feed',
    intervalSeconds: 1200,
    itemCount: 1,
    recentItemCount: 1,
    createdAt: now,
    updatedAt: now,
    running: false,
    lastRun: null,
    consecutiveFailures: 0,
  };
  const topic = {
    id: topicId,
    name: '阅读主题',
    revision: 1,
    taskIds: [],
    viewCount: 1,
    views: [
      {
        id: 'feed',
        title: '最新内容',
        tableId: 'records',
        layout: 'list',
        where: {},
        fields: [
          { key: 'title', label: '标题' },
          { key: 'summary', label: '摘要' },
        ],
        reader: { summary: 'summary' },
      },
    ],
  };
  await page.context().route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    let result: unknown = { items: [] };
    if (path === '/api/settings') result = { language };
    else if ((path === '/api/overview' || path === '/api/sources/catalog'))
      result = { sources: [source], serverTime: now };
    else if (path === '/api/topics') result = { items: [topic] };
    else if (path === '/api/topics/' + topicId) result = { topic };
    else if (path === '/api/tables/records/rows')
      result = {
        items: [
          {
            key: 'one',
            value: { title: '主题测试文章', summary: '保留清晰的正文与摘要。' },
          },
        ],
        nextOffset: null,
      };
    else if (path === `/api/sources/${sourceId}/items`)
      result = [
        {
          id: 'article',
          externalId: 'article',
          sourceId,
          title: '主题测试文章',
          summary: '清晰的内容摘要',
          contentHtml: '<p>适合长时间阅读的正文。</p>',
          publishedAt: now,
          firstSeenAt: now,
          lastSeenAt: now,
        },
      ];
    return route.fulfill({ json: result });
  });
}

// Check the rendered surface and text together, rather than just a theme flag.
async function expectReadable(element: Locator, dark: boolean) {
  const colors = await element.evaluate((el) => {
    const style = getComputedStyle(el);
    let surface: Element | null = el;
    let background = style.backgroundColor;
    while (background === 'rgba(0, 0, 0, 0)' && surface?.parentElement) {
      surface = surface.parentElement;
      background = getComputedStyle(surface).backgroundColor;
    }
    return { background, color: style.color };
  });
  const luminance = (color: string) => {
    const [r, g, b] = color
      .match(/[\d.]+/g)!
      .slice(0, 3)
      .map(Number)
      .map((channel) => {
        const c = channel / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const bg = luminance(colors.background),
    fg = luminance(colors.color);
  expect(bg < 0.1).toBe(dark);
  expect((Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05)).toBeGreaterThan(
    4.5,
  );
}

test.use({ colorScheme: 'light' });

test('follows system appearance until the user chooses a theme and preserves drafts', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#sources');
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  const search = page.locator('#source-search');
  await search.fill('公开');
  await page.getByRole('button', { name: '切换浅色主题' }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(search).toHaveValue('公开');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: '切换深色主题' }).click();
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
    'content',
    '#101a22',
  );
});

test('updates other tabs and resumes system appearance when the preference is cleared', async ({
  page,
  context,
}) => {
  await fixture(page);
  await page.goto('/#sources');
  const other = await context.newPage();
  await other.goto('/#sources');
  await page.getByRole('button', { name: '切换深色主题' }).click();
  await expect(
    other.getByRole('button', { name: '切换浅色主题' }),
  ).toBeVisible();
  await expect(other.locator('html')).toHaveCSS('color-scheme', 'dark');
  await page.evaluate(() => localStorage.removeItem('ui_theme'));
  await expect(other.locator('html')).toHaveAttribute('data-theme', 'light');
  await other.emulateMedia({ colorScheme: 'dark' });
  await expect(other.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('the theme button works with a collapsed sidebar and keyboard', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#sources');
  await page.getByRole('button', { name: '收起侧栏' }).click();
  const toggle = page.getByRole('button', { name: '切换深色主题' });
  await expect(toggle).toBeVisible();
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('button', { name: '切换浅色主题' }),
  ).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('the mobile navigation exposes the translated theme action', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await fixture(page, 'en');
  await page.goto('/#sources');
  await expect(page.locator('.platform-navigation-toggle')).toHaveText(
    'Navigation',
  );
  await openNavigation(page);
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await expect(page.locator('.platform-navigation-drawer')).toHaveCSS(
    'color-scheme',
    'dark',
  );
  await expectReadable(page.locator('.sidebar'), true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  await page.screenshot({ path: testInfo.outputPath('mobile-dark.png') });
});

test('compact navigation remains available while scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await fixture(page);
  await page.goto('/#sources');
  const toggle = page.getByRole('button', { name: '导航' });
  await expect(toggle).toBeVisible();
  const box = await toggle.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await toggle.click();
  await expect(page.getByRole('dialog', { name: '平台导航' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(toggle).toBeFocused();
  await page.evaluate(() => {
    document.body.style.minHeight = '2000px';
    window.scrollTo(0, 400);
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect((await toggle.boundingBox())!.y).toBeCloseTo(box!.y);
  await toggle.click();
  await expect(page.getByRole('dialog', { name: '平台导航' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1200, height: 700 });
  await expect(toggle).toBeHidden();
  await expect(page.locator('.sidebar')).toBeVisible();
});

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} surfaces remain readable across sources, dialogs, reading and workflows`, async ({
    page,
  }, testInfo) => {
    await fixture(page);
    await page.emulateMedia({ colorScheme: theme });
    await page.goto('/#sources');
    await expectReadable(
      page.locator('.source-card').first(),
      theme === 'dark',
    );
    await expectReadable(page.locator('#source-search'), theme === 'dark');
    await page.getByRole('button', { name: /^主题测试文章/ }).click();
    await expectReadable(page.locator('#article-dialog'), theme === 'dark');
    await expect(page.locator('.article-html')).toContainText(
      '适合长时间阅读的正文',
    );
    await page.keyboard.press('Escape');
    await page.goto('/#topic/' + topicId + '?view=feed');
    const card = page.locator('.reader-card').first();
    await expect(card).toContainText('主题测试文章');
    await expectReadable(card, theme === 'dark');
    await page.screenshot({
      path: testInfo.outputPath(`${theme}-reading.png`),
    });
    await page.goto('/#tasks');
    await expectReadable(page.locator('.workflow-map-tools'), theme === 'dark');
    await expectReadable(
      page.locator('.flow-canvas-controls'),
      theme === 'dark',
    );
  });
}
