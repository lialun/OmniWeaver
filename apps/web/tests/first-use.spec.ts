import { openNavigation } from './navigation';
import { expect, test, type Page } from '@playwright/test';
import { assertAccessible, auditAcrossThemes } from './accessibility-check';

async function emptyPlatform(page: Page) {
  const writes: string[] = [];
  await page.route('**/api/**', (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') writes.push(path);
    let json: unknown = { items: [] };
    if (path === '/api/overview' || path === '/api/sources/catalog')
      json = { sources: [], serverTime: '2026-12-03T00:00:00Z' };
    if (path === '/api/settings')
      json = {
        language: 'zh',
        proxy: { configured: false },
        privateNetworkAllowlist: [],
        articleTranslation: { enabled: false, taskId: null },
      };
    if (path === '/api/settings/llm')
      json = { llm: { profiles: [], routing: { rules: [] } } };
    if (path === '/api/research/search-provider') json = { provider: null };
    return route.fulfill({ json });
  });
  return writes;
}

for (const theme of ['light', 'dark'] as const)
  for (const width of [390, 1440])
    for (const route of [
      'topics',
      'sources',
      'research',
      'tasks',
      'accounts',
      'models',
    ] as const)
      test(`${theme} first-use ${route} has a reachable primary action at ${width}px`, async ({
        page,
      }, info) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 844 });
        const writes = await emptyPlatform(page);
        const hash =
          route === 'topics'
            ? ''
            : route === 'accounts'
              ? 'settings/accounts'
              : route === 'models'
                ? 'settings/llm'
                : route;
        await page.goto('/' + (hash ? '#' + hash : ''));
        if (route === 'topics')
          await expect(
            page.getByRole('heading', { name: '把关注的内容，汇集成专题' }),
          ).toBeVisible();
        if (route === 'sources')
          await expect(
            page.getByText('还没有数据源', { exact: true }),
          ).toBeVisible();
        if (route === 'research')
          await expect(page.locator('[data-research-empty]')).toBeVisible();
        if (route === 'tasks')
          await expect(
            page.getByText('当前范围还没有工作流。', { exact: true }),
          ).toBeVisible();
        if (route === 'accounts')
          await expect(
            page.getByRole('heading', { name: '还没有接入网站' }),
          ).toBeVisible();
        if (route === 'tasks') {
          await expect(page.locator('[data-map-scope]')).toBeHidden();
          await expect(page.locator('[data-map-relations]')).toBeHidden();
          await expect(page.locator('.workflow-map-legend')).toBeHidden();
          await expect(page.locator('[data-map-refresh]')).toBeVisible();
        }
        if (route === 'accounts') {
          await expect(page.locator('.auth-toolbar')).toBeHidden();
          await expect(page.locator('#auth-summary')).toBeHidden();
        }
        if (route === 'sources') {
          await expect(page.locator('.source-tools')).toBeHidden();
          await expect(page.locator('#stats')).toBeHidden();
          await expect(page.locator('.data-panel')).toBeHidden();
          await expect(page.locator('.source-panel-footer')).toBeHidden();
        }
        if (route === 'models')
          await expect(page.locator('#llm-add')).toBeEnabled();
        if (
          theme === 'light' &&
          (width === 1440 || route === 'sources' || route === 'accounts')
        )
          await page.screenshot({ path: info.outputPath('first-use.png') });
        await assertAccessible(
          page,
          info,
          `first-use-${route}-${theme}-${width}`,
        );
        if (route === 'research') {
          await page
            .getByRole('button', { name: '直接找来源', exact: true })
            .click();
          await expect(
            page.locator('[data-research-quick] textarea'),
          ).toBeFocused();
          await page
            .locator('[data-research-quick] textarea')
            .fill('测试新的信息方向');
          await page.getByRole('button', { name: '取消', exact: true }).click();
          await page
            .getByRole('button', { name: '直接找来源', exact: true })
            .click();
          await expect(
            page.locator('[data-research-quick] textarea'),
          ).toHaveValue('测试新的信息方向');
        } else if (route === 'models') {
          await page.locator('#llm-add').click();
          await expect(page.locator('#llm-editor-title')).toBeFocused();
          await page.keyboard.press('Tab');
          await expect(page.locator('#llm-name')).toBeFocused();
        } else {
          if (route === 'tasks') {
            await expect(page.locator('[data-task-create]')).toHaveCount(0);
            await openNavigation(page);
            await page.locator('#nav-chat').click();
            await page.locator('[data-chat-starter="create-workflow"]').click();
          } else {
            const action =
              route === 'topics'
                ? '新建专题'
                : route === 'sources'
                  ? '添加数据源'
                  : '在 AI 对话中接入网站';
            await page
              .getByRole('button', { name: action, exact: true })
              .click();
          }
          await expect(page.locator('#chat-page')).toBeVisible();
          await expect(
            page.locator('#chat-messages .chat-guide'),
          ).toBeVisible();
          await expect
            .poll(() =>
              page.evaluate(
                () => !!document.activeElement?.closest('#chat-page'),
              ),
            )
            .toBe(true);
          await expect(page.locator('#chat-input')).toBeEmpty();
        }
        expect(writes).toEqual([]);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth > innerWidth,
          ),
        ).toBe(false);
      });

test('an unread or failed source inventory never claims the installation is empty and retries in place', async ({
  page,
}, info) => {
  await emptyPlatform(page);
  let release!: () => void,
    failed = true;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/{overview,sources/catalog}*', async (route) => {
    await gate;
    return failed
      ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
      : route.fulfill({
          json: { sources: [], serverTime: '2026-12-03T00:00:00Z' },
        });
  });
  await page.goto('/#sources');
  await expect(
    page.getByText('正在读取数据源…', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('还没有数据源', { exact: true })).toHaveCount(0);
  release();
  await expect(
    page.getByText('数据源暂时无法读取', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('还没有数据源', { exact: true })).toHaveCount(0);
  await expect(page.locator('#connection-error')).toContainText(
    '尚未读取到概览数据',
  );
  await expect(page.locator('#connection-error')).not.toContainText(
    '已保留上次',
  );
  await auditAcrossThemes(page, info, 'first-use-sources-unavailable');
  failed = false;
  await page.locator('#retry').click();
  await expect(page.getByText('还没有数据源', { exact: true })).toBeVisible();
  await expect(page.locator('#connection-error')).toBeHidden();
});

test('unavailable account inventory offers retry before first-connection setup', async ({
  page,
}, info) => {
  const writes = await emptyPlatform(page);
  let failed = true;
  await page.route('**/api/auth/sites', (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
      : route.fulfill({ json: { items: [] } }),
  );
  await page.goto('/#settings/accounts');
  await expect(page.locator('#retry-auth')).toBeVisible();
  await expect(page.locator('#connect-site-chat')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: '还没有接入网站' }),
  ).toHaveCount(0);
  await auditAcrossThemes(page, info, 'first-use-accounts-unavailable');
  failed = false;
  await page.locator('#retry-auth').click();
  await expect(page.locator('#connect-site-chat')).toBeVisible();
  expect(writes).toEqual([]);
});

test('unavailable discovery inventory stays distinct from a successful empty result and refresh recovers', async ({
  page,
}, info) => {
  const writes = await emptyPlatform(page);
  let failed = true;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/research/tasks', (route) =>
    gate.then(() =>
      failed
        ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
        : route.fulfill({ json: { items: [] } }),
    ),
  );
  await page.goto('/#research');
  await expect(page.locator('[data-research-inventory-status]')).toBeVisible();
  await expect(page.locator('[data-research-empty]')).toBeHidden();
  release();
  await expect(page.locator('#research-page > .research-error')).toBeVisible();
  await expect(page.locator('[data-research-inventory-status]')).toBeHidden();
  await expect(page.locator('[data-research-empty]')).toBeHidden();
  await auditAcrossThemes(page, info, 'first-use-research-unavailable');
  failed = false;
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.locator('[data-research-empty]')).toBeVisible();
  await expect(page.locator('#research-page > .research-error')).toBeHidden();
  expect(writes).toEqual([]);
});

test('workflow map failure has one recovery action and details reread the recovered inventory', async ({
  page,
}, info) => {
  const writes = await emptyPlatform(page);
  let failed = true;
  await page.route('**/api/tasks', (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
      : route.fulfill({ json: { items: [] } }),
  );
  await page.goto('/#tasks');
  await expect(page.locator('[data-map-retry]')).toBeVisible();
  await expect(
    page.getByText('当前范围还没有工作流。', { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: '重试', exact: true }),
  ).toHaveCount(1);
  await auditAcrossThemes(page, info, 'first-use-workflows-unavailable');
  failed = false;
  await page.locator('[data-map-retry]').click();
  await expect(
    page.getByText('当前范围还没有工作流。', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await expect(page.locator('[data-task-list-notice]')).toBeHidden();
  await expect(
    page.getByRole('heading', { name: '从一个目标开始', exact: true }),
  ).toBeVisible();
  expect(writes).toEqual([]);
});
