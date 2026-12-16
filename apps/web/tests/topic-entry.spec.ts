import { expect, test, type Page } from '@playwright/test';
import { openNavigation, openTopicManagement } from './navigation';

const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const view = (id: string, title: string) => ({
  id,
  title,
  layout: 'list',
  tableId: 'topic_content',
  where: {},
  fields: [
    { key: 'title', label: '标题' },
    { key: 'summary', label: '摘要' },
  ],
  reader: { summary: 'summary', byline: 'publisher', date: 'published' },
});
const topics = [
  {
    id: first,
    name: '技术观察',
    objective: '持续关注开源技术与产品动态',
    revision: 1,
    taskIds: [],
    viewCount: 2,
    views: [view('selected', '精选内容'), view('all', '全部动态')],
  },
  {
    id: second,
    name: '产品设计',
    objective: '收集产品体验与交互设计的案例',
    revision: 1,
    taskIds: [],
    viewCount: 1,
    views: [view('notes', '案例笔记')],
  },
];
const articles = [
  [
    '开源工具的新进展：从信息收集到内容整理',
    '本期汇集开源社区的工具更新，整理主要变化、适用场景与原始出处。',
  ],
  [
    '一个专题，多种观看方式',
    '列表便于快速浏览，时间线帮助理解进展，结构化表格支持筛选与对比。',
  ],
  [
    '让信息持续更新，也让阅读保持连贯',
    '信息在后台持续收集，前台保留当前阅读位置和视图选择。',
  ],
  [
    '产品案例：让内容成为界面的主角',
    '用清晰的层级组织内容，将来源、流程与系统配置放在需要时可达的位置。',
  ],
].map(([title, summary], index) => ({
  key: String(index),
  value: {
    title,
    summary,
    publisher: '示例来源',
    published: `2026-11-29T0${8 - index}:00:00Z`,
  },
}));
async function fixture(
  page: Page,
  options: { empty?: boolean; failed?: boolean } = {},
) {
  let failed = options.failed;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (value: unknown) => route.fulfill({ json: value });
    if (path === '/api/settings') return json({ language: 'zh' });
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return json({ sources: [], serverTime: '2026-11-29T08:00:00Z' });
    if (path === '/api/topics')
      return failed
        ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
        : json({ items: options.empty ? [] : topics });
    const topic = topics.find((topic) => path === '/api/topics/' + topic.id);
    if (topic) return json({ topic });
    if (path === '/api/tables/topic_content/rows')
      return json({ items: articles, nextOffset: null });
    return json({ items: [] });
  });
  return {
    recover: () => {
      failed = false;
    },
    errors,
  };
}

test('opening the product goes directly into topic content without an overview or duplicate directory', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto('/');
  await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
    '技术观察',
  );
  await expect(page.locator('.reader-card')).toHaveCount(4);
  await expect(page).toHaveURL(new RegExp('#topic/' + first));
  await expect(page.locator('#platform-topics [data-open-topic]')).toHaveCount(
    2,
  );
  await expect(page.getByText('研究工作台', { exact: true })).toHaveCount(0);
  await expect(page.getByText('全部专题', { exact: true })).toHaveCount(0);
  await expect(
    page.locator('[data-topic-views], #home-page, #nav-overview'),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: '修改关注内容', exact: true }),
  ).toBeHidden();
  await expect(page.locator('#topics-page [role="tablist"]')).toHaveCount(0);
  const list = await page.locator('#platform-topics').boundingBox();
  const tools = await page.locator('#nav-all').boundingBox();
  expect(tools!.y).toBeGreaterThan(list!.y + list!.height);
  expect(state.errors).toEqual([]);
});

test('default entry restores the last topic and its view; a missing remembered topic falls back to readable content', async ({
  page,
}) => {
  await fixture(page);
  await page.addInitScript(
    ({ id }) => {
      if (!localStorage.getItem('entry-fixture-initialized')) {
        localStorage.setItem('ow-last-topic', id);
        localStorage.setItem('ow-topic-state:' + id, 'view=notes');
        localStorage.setItem('entry-fixture-initialized', '1');
      }
    },
    { id: second },
  );
  await page.goto('/#home');
  await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
    '产品设计',
  );
  await expect(page.locator('[data-result-view="notes"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.evaluate(() => localStorage.setItem('ow-last-topic', 'missing'));
  await page.goto('/');
  await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
    '技术观察',
  );
});

test('view switching lives in the content area, with saved items accessible for single-view readers', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/');
  await page.locator('[data-result-view="all"]').click();
  await expect(page).toHaveURL(/view=all/);
  await page.goBack();
  await expect(page.locator('[data-result-view="selected"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.locator(`[data-open-topic="${second}"]`).click();
  await page.locator('[data-result-view="~saved"]').click();
  await expect(page).toHaveURL(/view=%7Esaved|view=~saved/);
  await expect(page.locator('[data-result-view="~saved"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('topic management has a clear return to content and retains the chosen view', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#topic/' + first + '?view=all');
  await openTopicManagement(page);
  await expect(
    page.getByRole('heading', { name: '关注内容', exact: true }),
  ).toBeVisible();
  await expect(page.locator('#topic-management [role=tablist]')).toHaveCount(1);
  await openTopicManagement(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await expect(page.getByLabel('专题名称')).toHaveValue('技术观察');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '返回内容', exact: true }).click();
  await expect(page.locator('.reader-card')).toHaveCount(4);
  await expect(page.locator('[data-result-view="all"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('#topic-management')).toBeHidden();
});

test('quick find prioritizes topics and returns to the original page through browser history', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#sources');
  await expect(page.locator('[data-open-topic]')).toHaveCount(2);
  await page.keyboard.press('ControlOrMeta+k');
  const dialog = page.getByRole('dialog', { name: '快速查找' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-command-result]').first()).toContainText(
    '技术观察',
  );
  await dialog.getByRole('searchbox').fill('产品设计');
  await dialog.getByRole('searchbox').press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
    '产品设计',
  );
  await page.goBack();
  await expect(page.locator('#collection-view')).toBeVisible();
});

test('an empty installation offers one clear creation action; an unavailable topic index offers retry', async ({
  page,
}) => {
  const state = await fixture(page, { failed: true });
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: '暂时无法打开专题' }),
  ).toBeVisible();
  state.recover();
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await expect(page.locator('.reader-card')).toHaveCount(4);
  expect(state.errors).toEqual([]);
});

test('first use stays focused on creating a topic', async ({ page }) => {
  await fixture(page, { empty: true });
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: '把关注的内容，汇集成专题' }),
  ).toBeVisible();
  await page.getByRole('button', { name: '新建专题', exact: true }).click();
  await expect(page.locator('#chat-page')).toBeVisible();
  await expect(page.locator('[data-topic-chat]')).toContainText('创建你的专题');
  await expect(page.locator('#chat-input')).toBeFocused();
  await expect(page.locator('[data-topic-requirement]')).toHaveCount(0);
});

for (const width of [320, 390, 768, 1440]) {
  test(`topic reading and navigation fit ${width}px without duplicate entry points`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await fixture(page);
    await page.goto('/');
    await expect(page.locator('.reader-card')).toHaveCount(4);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await openNavigation(page);
    await page.locator(`[data-open-topic="${second}"]`).click();
    await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
      '产品设计',
    );
    await expect(page.locator('.platform-navigation-drawer')).not.toBeVisible();
    await openTopicManagement(page);
    await expect(
      page.getByRole('heading', { name: '关注内容', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: '返回内容', exact: true }).click();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await expect(page.locator('.reader-card')).toHaveCount(4);
    await expect(
      page.getByRole('link', { name: '稍后阅读', exact: true }),
    ).toHaveCount(0);
    if (width === 1440) {
      await page.locator('.topic-workspace-heading h1').click();
      await page.screenshot({
        path: testInfo.outputPath('topic-reading-desktop.png'),
        fullPage: true,
      });
    }
  });
}
