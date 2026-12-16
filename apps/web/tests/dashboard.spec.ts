import { auditAcrossThemes } from './accessibility-check';
import { openNavigation } from './navigation';
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

const id = '00000000-0000-4000-8000-000000000001';
const now = new Date().toISOString();
const source = {
  id,
  name: '财联社 · A股',
  type: 'api',
  description: '',
  contentKind: 'document',
  dependencies: {},
  url: 'https://www.cls.cn/depth?id=1003',
  config: {},
  useProxy: false,
  enabled: true,
  intervalSeconds: 1200,
  createdAt: now,
  updatedAt: now,
  nextRunAt: new Date(Date.now() + 1_200_000).toISOString(),
  itemCount: 32,
  recentItemCount: 32,
  lastSuccessAt: now,
  running: false,
  lastRun: {
    id: 'run-1',
    sourceId: id,
    codeHash: 'test',
    status: 'succeeded',
    startedAt: now,
    finishedAt: now,
    itemCount: 32,
    error: null,
  },
  consecutiveFailures: 0,
  failingSince: null,
  persistentFailure: false,
};
const items = Array.from({ length: 32 }, (_, i) => ({
  id: `item-${i}`,
  sourceId: id,
  externalId: String(i),
  title: i === 0 ? 'A股市场观察：资金与行业变化' : `第 ${i} 条财经消息`,
  summary:
    i === 0
      ? '<img src=x onerror="window.__injected=1">仅应作为文字显示'
      : i === 1
        ? '第 1 条财经消息'
        : '这是公开页面提供的摘要。',
  url: 'https://www.cls.cn/detail/123',
  publishedAt: now,
  firstSeenAt: now,
  lastSeenAt: now,
  author: '来源作者',
  extra: { publisher: '财联社', contentScope: 'summary' },
  contentHtml:
    i === 0
      ? '<p>Rich <strong>article</strong> body</p><script>window.__injected=1</script><img src=x onerror="window.__injected=1">'
      : undefined,
}));

async function mock(
  page: Page,
  failed = false,
  repairStatus:
    'succeeded' | 'needs_user' | 'no_change' | 'maintenance' = 'succeeded',
) {
  const data = structuredClone(source);
  const collected = [...items];
  const deleted: { externalId: string; deletedAt: string }[] = [];
  let sourceDeleted = false;
  if (failed) {
    data.lastRun.status = 'failed';
    data.lastRun.error = 'HTTP_TIMEOUT' as never;
    data.consecutiveFailures = 1;
    data.failingSince = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    data.persistentFailure = false;
  }
  const secretNames = ['github_token'];
  let proxy = {
    configured: false,
    url: null as string | null,
    hasCredentials: false,
    source: null as 'database' | 'environment' | null,
  };
  const emptyModel = {
    endpoint: '',
    model: '',
    hasApiKey: false,
    useProxy: false,
    protocol: 'chat-completions',
    contextTokens: 0,
    timeoutSeconds: 300,
  };
  let enabled = false;
  let autoRepair = false;
  let activeProfileId: string | null = null;
  let profiles: Array<typeof emptyModel & { id: string; name: string }> = [];
  let profileCount = 0;
  const llmView = () => ({
    llm: {
      ...(profiles.find((profile) => profile.id === activeProfileId) ??
        emptyModel),
      activeProfileId,
      profiles,
      enabled,
      autoRepair,
    },
  });
  const repairs = [
    {
      id: 'repair-1',
      sourceId: id,
      status: 'unfixable' as const,
      failureCode: 'SOURCE_SCHEMA_CHANGED',
      failureMessage: '接口返回缺少 list',
      diagnosis: '字段路径发生变化，但没有可安全替换的实现。',
      model: 'gpt-test',
      startedAt: now,
      createdAt: now,
      finishedAt: now,
      committed: false,
      sourceUpdatedAt: null,
      runId: null,
      conversationId: null,
    },
  ];
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    let result: unknown;
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      result = { sources: sourceDeleted ? [] : [data], serverTime: now };
    else if (
      url.pathname === '/api/auth/connections' ||
      url.pathname === '/api/auth/sites'
    )
      result = { items: [] };
    else if (url.pathname === '/api/settings') result = { proxy };
    else if (url.pathname === '/api/settings/llm/test') {
      result = {
        ok: true,
        latencyMs: 12,
        model: route.request().postDataJSON().model,
        reply: 'OK',
      };
    } else if (url.pathname === '/api/settings/llm/profiles') {
      const input = route.request().postDataJSON();
      let savedProfileId: string | undefined;
      if (input.action === 'save') {
        const previous = profiles.find((profile) => profile.id === input.id);
        const profile = {
          ...emptyModel,
          ...previous,
          id: input.id ?? `profile-${++profileCount}`,
          name: input.name,
          endpoint: input.endpoint,
          model: input.model ?? previous?.model ?? '',
          protocol: input.protocol,
          useProxy: input.useProxy,
          contextTokens: input.contextTokens,
          timeoutSeconds: input.timeoutSeconds,
          hasApiKey:
            input.apiKey === null
              ? false
              : Boolean(input.apiKey || previous?.hasApiKey),
        };
        profiles = [
          ...profiles.filter((item) => item.id !== profile.id),
          profile,
        ];
        activeProfileId ??= profile.id;
        savedProfileId = profile.id;
      }
      if (input.action === 'activate') activeProfileId = input.id;
      if (input.action === 'delete') {
        profiles = profiles.filter((item) => item.id !== input.id);
        if (input.id === activeProfileId)
          activeProfileId = input.replacementId ?? null;
      }
      result = { ...llmView(), savedProfileId };
    } else if (url.pathname === '/api/settings/llm') {
      if (route.request().method() === 'PUT') {
        const payload = route.request().postDataJSON();
        enabled = payload.enabled ?? enabled;
        autoRepair = payload.autoRepair ?? autoRepair;
      }
      result = llmView();
    } else if (url.pathname === '/api/settings/llm/models') {
      result = { models: ['fixture-small', 'fixture-tools', 'z-fixture'] };
    } else if (url.pathname === '/api/settings/llm/model-info') {
      result = {
        modelInfo: {
          matchedId: url.searchParams.get('model'),
          contextTokens: 128_000,
          maxOutputTokens: 8192,
        },
      };
    } else if (url.pathname === '/api/settings/proxy') {
      const value = route.request().postDataJSON().proxyUrl as string | null;
      proxy = value
        ? {
            configured: true,
            url: value.replace(/\/\/[^@/]+@/, '//'),
            hasCredentials: value.includes('@'),
            source: 'database',
          }
        : {
            configured: false,
            url: null,
            hasCredentials: false,
            source: null,
          };
      result = { proxy };
    } else if (url.pathname.endsWith('/secrets')) {
      if (route.request().method() === 'PUT') {
        const values = route.request().postDataJSON().values as Record<
          string,
          string
        >;
        for (const name of Object.keys(values))
          if (!secretNames.includes(name)) secretNames.push(name);
      }
      result = { names: [...secretNames].sort() };
    } else if (url.pathname.includes('/secrets/')) {
      const name = decodeURIComponent(url.pathname.split('/').pop()!);
      const index = secretNames.indexOf(name);
      if (index >= 0) secretNames.splice(index, 1);
      result = { names: [...secretNames].sort() };
    } else if (url.pathname.startsWith('/api/repairs/')) {
      result = repairs.find(
        (repair) => repair.id === url.pathname.split('/').pop(),
      );
    } else if (url.pathname.endsWith('/repairs')) {
      result = repairs;
    } else if (url.pathname.endsWith('/repair')) {
      const record = {
        id: `repair-${repairs.length + 1}`,
        sourceId: id,
        status: repairStatus,
        failureCode: 'SOURCE_SCHEMA_CHANGED',
        failureMessage: '接口返回缺少 list',
        diagnosis:
          repairStatus === 'needs_user'
            ? '请授权该数据接口。'
            : repairStatus === 'no_change'
              ? '使用当前来源正式采集已通过。'
              : repairStatus === 'maintenance'
                ? '共享适配器需要平台维护。'
                : '已按新字段修复。',
        model: 'gpt-test',
        startedAt: now,
        createdAt: now,
        finishedAt: now,
        committed: repairStatus === 'succeeded',
        sourceUpdatedAt: now,
        runId: null,
        conversationId: null,
      };
      repairs.unshift(record);
      result = { started: true, repairId: record.id, conversationId: null };
    } else if (url.pathname === `/api/sources/${id}/item-exclusions`) {
      if (route.request().method() === 'DELETE') {
        const { externalId } = route.request().postDataJSON();
        const index = deleted.findIndex(
          (record) => record.externalId === externalId,
        );
        if (index >= 0) deleted.splice(index, 1);
        result = { removed: index >= 0 };
      } else result = deleted;
    } else if (
      url.pathname.startsWith('/api/items/') &&
      route.request().method() === 'DELETE'
    ) {
      const index = collected.findIndex(
        (item) => url.pathname === `/api/items/${item.id}`,
      );
      const [removed] = collected.splice(index, 1);
      deleted.unshift({ externalId: removed.externalId, deletedAt: now });
      data.itemCount--;
      result = { deleted: true, mediaCleaned: true };
    } else if (url.pathname.endsWith('/items')) {
      const offset = Number(url.searchParams.get('offset') || 0);
      result = collected.slice(
        offset,
        offset + Number(url.searchParams.get('limit') || 30),
      );
    } else if (url.pathname.endsWith('/runs')) result = [data.lastRun];
    else if (url.pathname.endsWith('/run')) {
      data.lastRun.status = 'succeeded';
      data.lastRun.error = null;
      result = data.lastRun;
    } else if (route.request().method() === 'PUT') {
      const payload = route.request().postDataJSON();
      data.enabled = payload.enabled;
      if (typeof payload.useProxy === 'boolean')
        data.useProxy = payload.useProxy;
      result = data;
    } else if (
      url.pathname === `/api/sources/${id}` &&
      route.request().method() === 'DELETE'
    ) {
      sourceDeleted = true;
      result = { deleted: true };
    } else
      result = {
        ...data,
        code: 'code',
      };
    await route.fulfill({ json: result });
  });
}

test('keeps deletion in item actions and manages exclusions in the same source', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/#sources');
  const first = page.locator(`[data-item="${items[0].id}"]`);
  const trigger = page.getByRole('button', {
    name: `「${items[0].title}」的更多操作`,
  });
  const action = page
    .locator('#item-actions-popover')
    .getByRole('button', { name: '删除', exact: true });
  const next = page.locator(`[data-item="${items[1].id}"]`);
  await expect(next.locator('.article-preview')).toHaveCount(0);
  await expect(action).toBeHidden();
  await expect(trigger).toHaveCSS('opacity', '0');
  await trigger.focus();
  await expect(trigger).toHaveCSS('opacity', '1');
  await trigger.press('Enter');
  await expect(action).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(action).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await action.click();
  const confirmation = page.getByRole('dialog', { name: '删除这条内容？' });
  await expect(confirmation).toContainText(items[0].title);
  await expect(
    confirmation.getByRole('button', { name: '取消' }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(first).toBeVisible();
  await trigger.click();
  await action.click();
  await confirmation.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirmation).toBeHidden();
  await expect(first).toHaveCount(0);
  await expect(next).toBeFocused();
  await expect(
    page.getByRole('status').filter({ hasText: /^已删除$/ }),
  ).toBeVisible();
  await page.getByRole('tab', { name: '删除记录' }).click();
  const history = page.getByRole('tabpanel', { name: '删除记录' });
  await expect(
    page.getByRole('searchbox', { name: '筛选已加载的内容' }),
  ).toBeHidden();
  await expect(history.locator('code')).toHaveText(items[0].externalId);
  await history.getByRole('button', { name: '允许重新采集' }).click();
  await expect(history.getByText('暂无删除记录')).toBeVisible();
  await page.getByRole('tab', { name: /采集内容/ }).click();
  await expect(first).toHaveCount(0);
});

test('preserves a narrow-screen filter through deletion and handles a busy source', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await mock(page);
  const itemUrl = `**/api/items/${items[0].id}`;
  await page.route(
    itemUrl,
    (route) =>
      route.fulfill({
        status: 409,
        json: { error: 'SOURCE_BUSY' },
      }),
    { times: 1 },
  );
  await page.route(
    /\/api\/sources\/[^/]+\/items\?/,
    (route) =>
      route.fulfill({
        status: 503,
        json: { error: 'UNAVAILABLE' },
      }),
    { times: 1 },
  );
  await page.goto('/#sources');
  await expect(page.getByText('内容加载失败')).toBeVisible();
  await page.getByRole('button', { name: '重新加载' }).click();
  const filter = page.getByRole('searchbox', { name: '筛选已加载的内容' });
  await filter.fill(items[0].title);
  const trigger = page.getByRole('button', {
    name: `「${items[0].title}」的更多操作`,
  });
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveCSS('opacity', '1');
  const box = await trigger.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(44);
  await trigger.click();
  await page
    .locator('#item-actions-popover')
    .getByRole('button', { name: '删除', exact: true })
    .click();
  const confirmation = page.getByRole('dialog', { name: '删除这条内容？' });
  await confirmation.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirmation.getByRole('alert')).toContainText('来源正在运行');
  await confirmation.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirmation).toBeHidden();
  await expect(filter).toHaveValue(items[0].title);
  await expect(filter).toBeFocused();
  await page.getByRole('tab', { name: '删除记录' }).click();
  await expect(
    page.getByRole('tabpanel', { name: '删除记录' }).locator('code'),
  ).toHaveText(items[0].externalId);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    375,
  );
});

test('shows sources, paginated data, safe detail and run history', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/#sources');
  await expect(page.locator('.source-card')).toHaveCount(1);
  await expect(page.locator('.article-row')).toHaveCount(30);
  await page.getByRole('button', { name: /加载更多/ }).click();
  await expect(page.locator('.article-row')).toHaveCount(32);
  await page.locator('.article-row').first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.locator('#article-title')).toHaveText(items[0].title);
  await expect(page.locator('.article-summary img')).toHaveCount(0);
  await expect(page.locator('.article-summary')).toContainText('<img');
  await expect(page.locator('.article-html')).toContainText(
    'Rich article body',
  );
  await expect(page.locator('.article-html script')).toHaveCount(0);
  await expect(page.locator('.article-html img')).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __injected?: number }).__injected,
    ),
  ).toBeUndefined();
  await expect(page.getByRole('link', { name: '阅读原文' })).toHaveAttribute(
    'href',
    items[0].url,
  );
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await page.getByRole('tab', { name: '运行记录' }).click();
  await expect(page.locator('.run-entry')).toContainText('成功');
});

test('filters content, runs collection and toggles the schedule', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/#sources');
  await expect(page.locator('.article-row')).toHaveCount(30);
  await page.locator('#filter').fill('A股市场观察');
  await expect(page.locator('.article-row')).toHaveCount(1);
  await page.locator('#filter').fill('没有这条信息');
  await expect(page.getByText('没有匹配的内容')).toBeVisible();
  await page.locator('#filter').fill('');
  await page.getByRole('button', { name: '立即采集' }).click();
  await expect(page.getByRole('status')).toContainText('采集完成');
  await page.getByRole('button', { name: '暂停定时' }).click();
  await expect(page.getByText('自动采集已暂停')).toBeVisible();
  await page.getByRole('button', { name: '启用定时' }).click();
  await expect(page.getByRole('button', { name: '暂停定时' })).toBeVisible();
  await page.locator('#source-management-toggle').click();
  await page.getByRole('checkbox', { name: '通过代理' }).check();
  await expect(page.getByRole('status')).toContainText('已启用代理');
  await expect(page.getByRole('checkbox', { name: '通过代理' })).toBeChecked();
  await page.getByRole('checkbox', { name: '通过代理' }).uncheck();
  await expect(page.getByRole('status')).toContainText('已关闭代理');
});

test('source configuration preserves arbitrary adapter options through the shared form', async ({
  page,
}) => {
  await mock(page);
  const config = {
    sdk: 'custom-fixture',
    nested: { window: 5 },
    flags: ['one', 'two'],
  };
  let saved: Record<string, unknown> | undefined;
  await page.route(`**/api/sources/${id}`, async (route) => {
    if (route.request().method() === 'PUT')
      saved = route.request().postDataJSON();
    await route.fulfill({
      json: {
        ...source,
        url: 'https://source.example/',
        config,
        description: 'Fixture source',
        browserProvider: 'obscura',
        scheduleGroup: 'existing-group',
        dependencies: {},
        ...(saved ?? {}),
        updatedAt: saved ? new Date(Date.parse(now) + 1000).toISOString() : now,
      },
    });
  });
  await page.goto('/#sources');
  await page.locator('#source-management-toggle').click();
  await page.locator('#source-config').click();
  const dialog = page.locator('#source-config-dialog');
  const schedule = dialog.getByLabel('采集错峰组');
  await expect(schedule).toHaveValue('existing-group');
  await schedule.fill('shared-budget');
  await dialog.getByText('高级配置', { exact: true }).click();
  await expect(dialog.getByLabel('config JSON')).toHaveValue(
    JSON.stringify(config, null, 2),
  );
  const next = { ...config, nested: { window: 7 }, newOption: true };
  const browser = dialog.getByLabel('采集浏览器');
  await expect(browser).toHaveValue('obscura');
  await browser.selectOption('chrome');
  await dialog.getByLabel('config JSON').fill(JSON.stringify(next));
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('#source-detail')).toContainText('Fixture source');
  expect(saved).toEqual({
    config: next,
    browserProvider: 'chrome',
    scheduleGroup: 'shared-budget',
    description: 'Fixture source',
    contentKind: 'document',
    dependencies: {},
  });
});

test('rich messages resolve managed image IDs and reject malformed IDs and active HTML', async ({
  page,
}) => {
  await mock(page);
  const assetId = 'a'.repeat(64);
  await page.route('**/api/sources/*/items*', (route) =>
    route.fulfill({
      json: [
        {
          ...items[0],
          title: '飞书图文消息',
          contentHtml: `<div><strong>图文正文</strong></div><img data-asset-id="${assetId}" alt="群图片" onerror="window.__injected=1"><img data-asset-id="../../private" alt="invalid"><a data-asset-id="${assetId}" href="https://untrusted.example">附件</a><a data-asset-id="../../bad">无效附件</a><script>window.__injected=1</script>`,
        },
      ],
    }),
  );
  await page.route(`**/api/assets/${assetId}`, (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  );
  await page.goto('/#sources');
  await page.locator('.article-row').first().click();
  await expect(page.locator('.article-html strong')).toHaveText('图文正文');
  const image = page.locator('.article-html img');
  await expect(image).toHaveCount(1);
  await expect(image).toHaveAttribute('src', `/api/assets/${assetId}`);
  await expect(image).toHaveJSProperty('naturalWidth', 1);
  await expect(
    page.getByRole('link', { name: '附件', exact: true }),
  ).toHaveAttribute('href', `/api/assets/${assetId}`);
  await expect(
    page.locator('.article-html').getByText('无效附件', { exact: true }),
  ).toHaveCount(0);
  await expect(page.locator('.article-html script')).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as { __injected?: number }).__injected,
    ),
  ).toBeUndefined();
});

test('collecting one source does not mark another source as collecting', async ({
  page,
}) => {
  await mock(page);
  const other = {
    ...source,
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Reddit · r/rust',
    url: 'https://www.reddit.com/r/rust/',
  };
  await page.route('**/api/{overview,sources/catalog}*', (route) =>
    route.fulfill({ json: { sources: [source, other], serverTime: now } }),
  );
  let releaseRun!: () => void;
  const runGate = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });
  await page.route('**/api/sources/*/run', async (route) => {
    await runGate;
    await route.fulfill({ json: source.lastRun });
  });
  await page.goto('/#sources');
  await expect(page.locator('.source-card')).toHaveCount(2);
  await page.getByRole('button', { name: '立即采集' }).click();
  await expect(page.locator('.source-card.selected')).toContainText('采集中');
  await page
    .locator('.source-card')
    .filter({ hasText: 'Reddit · r/rust' })
    .click();
  await expect(page.locator('.source-card.selected')).toContainText(
    'Reddit · r/rust',
  );
  await expect(page.locator('.source-card.selected')).not.toContainText(
    '采集中',
  );
  await expect(
    page.locator('#source-detail .source-identity-name'),
  ).not.toContainText('采集中');
  await expect(page.getByRole('button', { name: '立即采集' })).toBeVisible();
  releaseRun();
  await expect(page.getByRole('status')).toContainText('采集完成');
});

test('failed runs are visible and mobile layout stays inside the viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mock(page, true);
  await page.goto('/#sources');
  await expect(page.locator('.run-error')).toContainText('采集超时');
  await expect(page.locator('.run-error')).not.toContainText('HTTP_TIMEOUT');
  await page.getByRole('button', { name: /查看记录/ }).click();
  await expect(page.locator('.run-failure')).toContainText('采集超时');
  await expect(page.locator('.run-failure')).not.toContainText('HTTP_TIMEOUT');
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test('a website displays unbound source requirements once', async ({
  page,
}) => {
  await mock(page);
  await page.route('**/api/auth/sites', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            key: 'github',
            name: 'GitHub',
            accounts: [],
            methods: [],
            defaultMethod: null,
            canLogin: false,
            unboundSourceCount: 8,
          },
        ],
      },
    }),
  );
  await page.goto('/#sources');
  await openNavigation(page);
  await page.click('#nav-settings');
  const site = page.locator('[data-auth-site="github"]');
  await expect(site).toHaveCount(1);
  await expect(site).toContainText('8 个数据源');
  await expect(site).toContainText('尚未选择账号');
});

test('a source explicitly selects an account connection and sends only its reference', async ({
  page,
}) => {
  await mock(page);
  await page.route('**/api/auth/connections', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: 'account-1',
            driverKey: 'demo',
            label: '工作账号',
            credentials: [],
          },
          {
            id: 'account-2',
            driverKey: 'demo',
            label: '个人账号',
            credentials: [],
          },
        ],
      },
    }),
  );
  let saved: unknown;
  await page.route(`**/api/sources/${id}`, async (route) => {
    if (route.request().method() === 'PUT')
      saved = route.request().postDataJSON();
    await route.fulfill({
      json: { ...source, code: 'export default async function(){return []}' },
    });
  });
  await page.goto('/#sources');
  await page.locator('#source-management-toggle').click();
  await page.locator('#source-login').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox').selectOption('account-2');
  await dialog.getByRole('button', { name: '验证并关联', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(saved).toEqual({
    auth: { driverKey: 'demo', connectionId: 'account-2' },
  });
});

test('settings page saves, masks and clears the global proxy', async ({
  page,
}) => {
  await mock(page);
  let savedRules: unknown;
  let releaseRules!: () => void;
  const rulesGate = new Promise<void>((resolve) => (releaseRules = resolve));
  let releaseProxy!: () => void;
  const proxyGate = new Promise<void>((resolve) => (releaseProxy = resolve));
  let proxyWrites = 0;
  await page.route('**/api/settings/proxy', async (route) => {
    if (route.request().method() === 'PUT') {
      proxyWrites++;
      if (proxyWrites === 1) await proxyGate;
    }
    return route.fallback();
  });
  await page.route(
    '**/api/settings/private-network-allowlist',
    async (route) => {
      savedRules = route.request().postDataJSON();
      await rulesGate;
      await route.fulfill({
        json: { rules: ['192.168.0.0/16', '10.0.0.1/32'] },
      });
    },
  );
  await page.goto('/#sources');
  await openNavigation(page);
  await page.getByRole('button', { name: '系统设置' }).click();
  await expect(page.getByRole('heading', { name: /系统设置/ })).toBeVisible();
  await page.getByRole('tab', { name: '网络代理', exact: true }).click();
  await expect(page.getByText('尚未配置代理')).toBeVisible();
  await page.locator('#proxy-input').fill('http://user:pass@127.0.0.1:7890');
  await page.getByRole('button', { name: '保存代理', exact: true }).click();
  await expect(page.locator('#proxy-input')).toBeDisabled();
  await expect(page.locator('#clear-proxy')).toBeDisabled();
  await expect(page.locator('#proxy-form button[type=submit]')).toHaveText(
    '正在保存…',
  );
  releaseProxy();
  await expect(page.getByRole('status')).toContainText('代理配置已保存');
  await expect(page.locator('#proxy-status')).toHaveText('已配置 · 自定义');
  await expect(page.locator('#proxy-note')).toContainText(
    'http://127.0.0.1:7890',
  );
  await expect(page.locator('#proxy-note')).toContainText('认证信息已加密保留');
  await expect(page.locator('#proxy-input')).toHaveValue('');
  await page.getByRole('button', { name: '移除已保存代理' }).click();
  await expect(page.getByRole('status')).toContainText('已移除保存的代理配置');
  await expect(page.locator('#proxy-status')).toHaveText('未配置');
  await page
    .locator('#private-network-rules')
    .fill('192.168.*.*\n\n 10.0.0.1 ');
  await page.locator('#private-network-form [type=submit]').click();
  await expect(page.locator('#private-network-rules')).toBeDisabled();
  await expect(
    page.locator('#private-network-form [type=submit]'),
  ).toBeDisabled();
  releaseRules();
  await expect(page.locator('#private-network-rules')).toHaveValue(
    '192.168.0.0/16\n10.0.0.1/32',
  );
  expect(savedRules).toEqual({ rules: ['192.168.*.*', '10.0.0.1'] });
  await expect(page.locator('#private-network-rules')).toBeEnabled();
  await openNavigation(page);
  await page.locator('#nav-all').click();
  await expect(page.getByRole('heading', { name: /数据中心/ })).toBeVisible();
});

test('provider creation needs only a connection, keeps credentials private and selects models above', async ({
  page,
}, info) => {
  await mock(page);
  await page.goto('/#settings/llm');
  await page.getByRole('button', { name: '添加来源', exact: true }).click();
  await page.locator('#llm-name').fill('共享来源');
  await page.locator('#llm-endpoint').fill('https://llm.example/v1');
  await page.locator('#llm-key').fill('private-fixture-key');
  await expect(page.locator('#llm-model')).toHaveCount(0);
  await expect(page.locator('#test-llm')).toHaveCount(0);
  const saved = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url().endsWith('/api/settings/llm/profiles'),
  );
  await page.getByRole('button', { name: '保存来源', exact: true }).click();
  const input = (await saved).postDataJSON();
  expect(input.model).toBeUndefined();
  expect(input.endpoint).toBe('https://llm.example/v1');
  await expect(page.locator('#llm-general')).toHaveValue('profile-1');
  await expect(page.locator('#llm-general-model')).toBeVisible();
  await expect(page.locator('#llm-general-model')).toHaveValue('');
  await auditAcrossThemes(page, info, 'model-assignments');
  await page.getByRole('button', { name: '编辑 共享来源' }).click();
  await expect(page.locator('#llm-key')).toHaveValue('');
  await expect(page.locator('#settings-page')).not.toContainText(
    'private-fixture-key',
  );
  await auditAcrossThemes(page, info, 'model-provider-editor');
  await page.getByRole('button', { name: '清除 API Key' }).click();
  await page.getByRole('button', { name: '保存来源', exact: true }).click();
  await expect(page.locator('#llm-feedback')).toContainText('已保存');
  await page.locator('#llm-general-model').fill('unsaved-role-model');
  await page.getByRole('button', { name: '添加来源', exact: true }).click();
  await page.locator('#llm-endpoint').fill('https://second.example/v1');
  await page.getByRole('button', { name: '保存来源', exact: true }).click();
  await expect(page.locator('#llm-general-model')).toHaveValue(
    'unsaved-role-model',
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '编辑 共享来源' }).click();
  await expect(page.locator('#llm-endpoint')).toBeVisible();
  await expect(page.locator('#llm-test-result')).toBeHidden();
  await page.screenshot({
    path: '/tmp/ow-provider-editor-mobile.png',
    fullPage: true,
  });
});

test('AI repair records are visible and manual repair can be started', async ({
  page,
}) => {
  await mock(page, true);
  await page.goto('/#sources');
  await page.getByRole('tab', { name: /AI 修复记录/ }).click();
  await expect(page.locator('.repair-entry')).toContainText('本轮未恢复');
  await expect(page.locator('.repair-entry code')).toBeHidden();
  await page.locator('.repair-entry details > summary').click();
  await expect(page.locator('.repair-entry code')).toHaveText(
    'SOURCE_SCHEMA_CHANGED',
  );
  await expect(page.locator('.repair-entry')).toContainText('gpt-test');
  await expect(page.locator('.repair-entry')).not.toContainText(
    'proposed_code',
  );
  await page.getByRole('button', { name: '立即 AI 修复' }).click();
  await expect(page.getByRole('status')).toContainText('修复成功');
  await expect(page.locator('.repair-entry').first()).toContainText('修复成功');
});

test('manual repair ends polling and shows the required user action', async ({
  page,
}) => {
  await mock(page, true, 'needs_user');
  await page.goto('/#sources');
  await page.getByRole('button', { name: '立即 AI 修复' }).click();
  await expect(page.getByRole('status')).toContainText('需要人工处理');
  await expect(page.locator('.repair-entry').first()).toContainText(
    '需要人工处理',
  );
  await expect(page.locator('.repair-entry').first()).toContainText(
    '请授权该数据接口。',
  );
  await expect(
    page.getByRole('button', { name: '立即 AI 修复' }),
  ).toBeEnabled();
});

for (const [status, label] of [
  ['no_change', '无需修改 · 采集已恢复'],
  ['maintenance', '待平台维护'],
] as const)
  test(`manual repair stops polling after ${status}`, async ({ page }) => {
    await mock(page, true, status);
    await page.goto('/#sources');
    await page.getByRole('button', { name: '立即 AI 修复' }).click();
    await expect(page.getByRole('status')).toContainText(label);
    await expect(page.locator('.repair-entry').first()).toContainText(label);
    await expect(
      page.getByRole('button', { name: '立即 AI 修复' }),
    ).toBeEnabled();
  });

test('credentials can be added and removed without showing saved values', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/#sources');
  await page.locator('#source-management-toggle').click();
  await page.getByRole('button', { name: '凭据' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('github_token');
  await expect(dialog.locator('input[type="password"]')).toHaveCount(0);
  await page.locator('#secret-name').fill('api_key');
  await page.locator('#secret-value').fill('should-not-be-rendered');
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' &&
      response.url().endsWith('/secrets'),
  );
  await dialog.getByRole('button', { name: '保存凭据' }).click();
  expect((await saved).status()).toBe(200);
  await expect(page.getByRole('status')).toContainText('已加密保存');
  await expect(dialog.locator('[data-secret-delete="api_key"]')).toBeVisible();
  await expect(dialog).not.toContainText('should-not-be-rendered');
  await dialog.locator('[data-secret-delete="api_key"]').click();
  await expect(dialog.locator('.secret-row')).toHaveCount(1);
  await page.getByRole('button', { name: '关闭凭据' }).click();
  await expect(dialog).not.toBeVisible();
});

test('confirms source deletion, shows deletion progress and removes the source without collecting', async ({
  page,
}) => {
  await mock(page);
  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });
  let deleteRequests = 0;
  let runRequests = 0;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === `/api/sources/${id}/run` && request.method() === 'POST')
      runRequests++;
  });
  await page.route(`**/api/sources/${id}`, async (route) => {
    if (route.request().method() === 'DELETE') {
      deleteRequests++;
      await deleteGate;
    }
    await route.fallback();
  });
  await page.goto('/#sources/' + id);
  const card = page.locator('.source-card');
  await page.locator('#source-management-toggle').click();
  const button = page.getByRole('button', { name: '删除来源' });
  await expect(card).toHaveCount(1);
  page.once('dialog', (dialog) => dialog.dismiss());
  await button.click();
  await expect(button).toBeEnabled();
  expect(deleteRequests).toBe(0);
  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('确定删除来源');
    await dialog.accept();
  });
  try {
    await button.click();
    await expect(card).toContainText('删除中');
    await expect(card).not.toContainText('采集中');
    await expect(page.locator('#source-detail')).toContainText('删除中');
    await expect(page.locator('#source-detail')).not.toContainText('正在采集');
    await expect(button).toBeDisabled();
  } finally {
    releaseDelete();
  }
  await expect(page.getByRole('status')).toContainText('已删除来源');
  await expect(card).toHaveCount(0);
  await expect(page.locator('[data-item]')).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe('#sources');
  expect(deleteRequests).toBe(1);
  expect(runRequests).toBe(0);
});

test('empty sources and unavailable backend have honest states', async ({
  page,
}) => {
  await page.route('**/api/{overview,sources/catalog}*', (route) =>
    route.fulfill({ json: { sources: [], serverTime: now } }),
  );
  await page.route('**/api/settings', (route) =>
    route.fulfill({
      json: {
        language: 'zh',
        proxy: {
          configured: false,
          url: null,
          hasCredentials: false,
          source: null,
        },
      },
    }),
  );
  await page.goto('/#sources');
  await expect(page.getByText('还没有数据源')).toBeVisible();
  await page.unroute('**/api/{overview,sources/catalog}*');
  await page.route('**/api/{overview,sources/catalog}*', (route) =>
    route.fulfill({ status: 503, json: { error: 'unavailable' } }),
  );
  await page.getByRole('button', { name: '刷新数据' }).click();
  await expect(page.getByText('采集概览暂时不可用')).toBeVisible();
});

test('local proxy rejects cross-origin requests and requests without the UI header', async ({
  request,
}) => {
  expect((await request.get('/api/overview')).status()).toBe(403);
  const iconPath = `/api/sources/${id}/icon`;
  expect((await request.get(iconPath)).status()).not.toBe(403);
  expect(
    (
      await request.get(iconPath, {
        headers: { origin: 'https://other.example' },
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await request.get(iconPath, {
        headers: { 'sec-fetch-site': 'cross-site' },
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await request.get('/api/overview', {
        headers: { 'x-omniweaver-ui': '1', origin: 'https://other.example' },
      })
    ).status(),
  ).toBe(403);
});

test('the data center searches and filters sources without a separate attention tab', async ({
  page,
}) => {
  await mock(page, true);
  await page.goto('/#sources');
  await expect(page.getByRole('button', { name: /数据中心/ })).toBeVisible();
  await expect(page.getByText('需要关注', { exact: true })).toHaveCount(0);
  await page.locator('#source-search').fill('不存在的来源');
  await expect(page.getByText('没有匹配的数据源')).toBeVisible();
  await page.locator('#source-search').fill('财联社');
  await expect(page.locator('.source-card')).toHaveCount(1);
  await page.locator('#source-status-filter').selectOption('normal');
  await expect(page.getByText('没有匹配的数据源')).toBeVisible();
  await page.locator('#clear-source-filters').click();
  await expect(page.locator('.source-card')).toHaveCount(1);
});

test('source logo loads from the host and missing icons keep the source initial', async ({
  page,
}) => {
  await mock(page);
  await page.route('**/api/sources/*/icon?*', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAZkAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  );
  await page.goto('/#sources');
  const logo = page.locator('.site-icon-image').first();
  await expect(logo).toBeVisible();
  await expect
    .poll(() => logo.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(1);
  await page.route('**/api/sources/*/icon?*', (route) =>
    route.fulfill({ status: 404, body: '' }),
  );
  await page.reload();
  await expect(page.locator('.site-icon-image').first()).toBeHidden();
  await expect(page.locator('.source-avatar').first()).toHaveText('财');
});

test('a late credential-name response preserves a draft entered while loading', async ({
  page,
}) => {
  await mock(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/sources/${id}/secrets`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await gate;
    return route.fulfill({ json: { names: ['github_token'] } });
  });
  await page.goto('/#sources');
  const reading = page.waitForRequest(
    (request) =>
      request.method() === 'GET' && request.url().endsWith('/secrets'),
  );
  await page.locator('#source-management-toggle').click();
  await page.getByRole('button', { name: '凭据', exact: true }).click();
  await reading;
  const dialog = page.getByRole('dialog');
  await dialog.locator('#secret-name').fill('api_key');
  await dialog.locator('#secret-value').fill('fixture-draft-value');
  release();
  await expect(dialog.locator('.secret-row')).toContainText('github_token');
  await expect(dialog.locator('#secret-name')).toHaveValue('api_key');
  await expect(dialog.locator('#secret-value')).toHaveValue(
    'fixture-draft-value',
  );
  const written = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' && request.url().endsWith('/secrets'),
  );
  await dialog.getByRole('button', { name: '保存凭据', exact: true }).click();
  expect((await written).postDataJSON()).toEqual({
    values: { api_key: 'fixture-draft-value' },
  });
  await expect(dialog.locator('[data-secret-delete="api_key"]')).toBeVisible();
  await expect(dialog.locator('#secret-value')).toHaveValue('');
  await expect(dialog).not.toContainText('fixture-draft-value');
});

test('everyday and advanced assignments and extensible rules save together and survive reload', async ({
  page,
}) => {
  await mock(page);
  const general = '00000000-0000-4000-8000-000000000010';
  const advanced = '00000000-0000-4000-8000-000000000011';
  let llm = {
    activeProfileId: general,
    enabled: true,
    autoRepair: false,
    profiles: [general, advanced].map((id, index) => ({
      id,
      name: index ? '深度分析' : '常规处理',
      model: `fixture-${index}`,
      endpoint: 'https://models.example/v1',
      hasApiKey: true,
      contextTokens: 0,
      timeoutSeconds: 300,
    })),
    routing: {
      advancedProfileId: null as string | null,
      rules: [] as Array<{ usage: string; selection: string }>,
    },
  };
  const taskId = '00000000-0000-4000-8000-000000000099';
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: taskId,
            name: '新闻翻译',
            description: '采集新闻后生成中文译文，保留原文。',
            scope: 'platform',
          },
          {
            id: '00000000-0000-4000-8000-000000000098',
            name: '资讯观点分析',
            topic: { id: 'topic-fixture', name: 'AI 资讯' },
          },
        ],
      },
    }),
  );
  await page.route(`**/api/tasks/${taskId}`, (route) =>
    route.fulfill({
      json: {
        task: {
          definition: { nodes: [{ id: 'translate', name: '翻译正文' }] },
        },
      },
    }),
  );
  await page.route('**/api/settings/llm', (route) =>
    route.fulfill({ json: { llm } }),
  );
  await page.route('**/api/settings/llm/profiles', async (route) => {
    const input = route.request().postDataJSON();
    expect(input.action).toBe('routing');
    llm = {
      ...llm,
      activeProfileId: input.generalProfileId,
      routing: input.routing,
    };
    await route.fulfill({ json: { llm } });
  });
  llm.routing.rules = [
    { usage: `task:${taskId}:node:translate`, selection: 'general' },
  ];
  await page.goto('/#settings/llm');
  await expect(page.getByLabel('日常模型 · 选择来源', { exact: true })).toHaveValue(
    general,
  );
  await expect(
    page.locator('#llm-general-reasoning option:not([disabled])'),
  ).toHaveText(['关闭', '低', '中', '高', '极高']);
  await expect(page.locator('#llm-decision-details')).not.toHaveAttribute(
    'open',
    '',
  );
  await expect(page.locator('#llm-advanced-model')).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.screenshot({
    path: '/tmp/ow-ai-models-redesign-light.png',
    fullPage: true,
  });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.screenshot({
    path: '/tmp/ow-ai-models-redesign-dark.png',
    fullPage: true,
  });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
  await expect(page.getByLabel('高能力模型 · 选择来源', { exact: true })).toHaveValue('');
  await page.getByLabel('高能力模型 · 选择来源', { exact: true }).selectOption(advanced);
  await page.getByText('为个别任务指定模型', { exact: true }).click();
  await expect(page.locator('#llm-routing-rules input')).toHaveCount(0);
  await page.getByLabel('使用模型', { exact: true }).selectOption('advanced');
  await page.getByRole('button', { name: '保存模型分配' }).click();
  await expect(page.locator('#llm-feedback')).toContainText('模型分配已保存');
  expect(llm.routing).toEqual({
    advancedProfileId: advanced,
    rules: [{ usage: `task:${taskId}:node:translate`, selection: 'advanced' }],
  });
  await page.reload();
  await expect(page.getByLabel('高能力模型 · 选择来源', { exact: true })).toHaveValue(
    advanced,
  );
  await page.getByText('为个别任务指定模型', { exact: true }).click();
  await expect(page.getByLabel('哪个任务', { exact: true })).toHaveValue(
    `task:${taskId}`,
  );
  await expect(page.getByLabel('应用范围', { exact: true })).toHaveValue(
    'translate',
  );
  await expect(page.locator('[data-rule-summary]')).toHaveText(
    '新闻翻译 / 翻译正文 → 高能力模型',
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole('button', { name: '保存模型分配' }),
  ).toBeVisible();
  await page.screenshot({
    path: '/tmp/ow-model-routing-mobile.png',
    fullPage: true,
  });
  await page.getByRole('button', { name: '恢复自动分配', exact: true }).click();
  await page.getByRole('button', { name: '保存模型分配' }).click();
  await expect(page.locator('.llm-routing-rule')).toHaveCount(0);
  expect(llm.routing.rules).toEqual([]);
  await expect(
    page.locator('.rule-model option[value="decision"]'),
  ).toHaveCount(0);
  await page.locator('#llm-decision-details > summary').click();
  await page.locator('#llm-routing-decision').selectOption(general);
  await page.locator('#llm-decision-model').fill('fixture-decision');
  await page.locator('#llm-general-reasoning').selectOption('none');
  await page.locator('#llm-advanced-reasoning').selectOption('high');
  await page.locator('#llm-decision-reasoning').selectOption('low');
  await page.getByRole('button', { name: '保存模型分配' }).click();
  await expect(page.locator('#llm-feedback')).toContainText('模型分配已保存');
  expect(llm.routing).toMatchObject({
    decisionProfileId: general,
    decisionModel: 'fixture-decision',
    generalReasoning: 'none',
    advancedReasoning: 'high',
    decisionReasoning: 'low',
  });
  await page.reload();
  await expect(page.locator('#llm-general-reasoning')).toHaveValue('none');
  await expect(page.locator('#llm-decision-model')).toHaveValue(
    'fixture-decision',
  );
  const decisionProbe = page.waitForRequest((request) =>
    request.url().endsWith('/api/settings/llm/test'),
  );
  await page.locator('[data-test-role="decision"]').click();
  expect((await decisionProbe).postDataJSON()).toMatchObject({
    profileId: general,
    model: 'fixture-decision',
    reasoningEffort: 'low',
  });
  // Restore defaults to verify the original minimal routing payload below.
  await page.locator('#llm-routing-decision').selectOption('');
  for (const role of ['general', 'advanced', 'decision'])
    await page.locator(`[data-reasoning-reset="${role}"]`).click();
  // Both assignments use one provider connection and its discovered models.
  await page.getByLabel('高能力模型 · 选择来源', { exact: true }).selectOption(general);
  await expect(page.locator('#llm-advanced-models [role=option]')).toHaveCount(3);
  await page
    .getByLabel('日常使用的模型', { exact: true })
    .fill('fixture-small');
  await page
    .getByLabel('高能力使用的模型', { exact: true })
    .fill('fixture-tools');
  const saved = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url().endsWith('/api/settings/llm/profiles'),
  );
  await page.getByRole('button', { name: '保存模型分配' }).click();
  expect((await saved).postDataJSON()).toEqual({
    action: 'routing',
    generalProfileId: general,
    routing: {
      advancedProfileId: general,
      generalModel: 'fixture-small',
      advancedModel: 'fixture-tools',
      rules: [],
    },
  });
  expect(llm.profiles).toHaveLength(2);
  const probe = page.waitForRequest((request) =>
    request.url().endsWith('/api/settings/llm/test'),
  );
  await page.locator('[data-test-role="general"]').click();
  expect((await probe).postDataJSON()).toEqual({
    profileId: general,
    model: 'fixture-small',
    mode: 'tools',
  });
  await expect(page.locator('#llm-general-status')).toContainText(
    'fixture-small',
  );
  await page.locator('#llm-general-reasoning').selectOption('high');
  let releaseProbe!: () => void, beginProbe!: () => void;
  const probeGate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  const probeStarted = new Promise<void>((resolve) => {
    beginProbe = resolve;
  });
  await page.route('**/api/settings/llm/test', async (route) => {
    beginProbe();
    await probeGate;
    await route.fulfill({
      json: { ok: true, model: 'stale-model', latencyMs: 10 },
    });
  });
  await page.locator('[data-test-role=general]').click();
  await probeStarted;
  await page.locator('#llm-general-reasoning').selectOption('low');
  releaseProbe();
  await expect(page.locator('[data-test-role=general]')).toBeEnabled();
  await expect(page.locator('#llm-general-status')).toContainText('配置已修改');
  await expect(page.locator('#llm-general-status')).not.toContainText(
    'stale-model',
  );
  await page.locator('#llm-general-reasoning').selectOption('high');
  await page.route('**/api/settings/llm/test', (route) =>
    route.fulfill({
      status: 400,
      json: { error: 'LLM_HTTP_400', message: '当前模型不支持推理参数' },
    }),
  );
  await page.locator('[data-test-role=general]').click();
  await expect(page.locator('#llm-general-status')).toContainText(
    '清除推理设置后重试',
  );
  await expect(page.locator('#llm-general-reasoning')).toHaveValue('high');
  await page.locator('[data-reasoning-reset=general]').click();
  await expect(page.locator('#llm-general-reasoning')).toHaveValue('auto');
  await page.reload();
  await expect(page.getByLabel('日常使用的模型', { exact: true })).toHaveValue(
    'fixture-small',
  );
  await expect(
    page.getByLabel('高能力使用的模型', { exact: true }),
  ).toHaveValue('fixture-tools');
  await page.screenshot({
    path: '/tmp/ow-shared-models-mobile.png',
    fullPage: true,
  });
  // An AI-created usage survives a failed task list read and an unrelated save.
  llm.routing.rules = [
    { usage: 'custom.existing.usage', selection: 'advanced' },
  ];
  await page.route('**/api/tasks', (route) =>
    route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } }),
  );
  await page.reload();
  await page.getByText('为个别任务指定模型', { exact: true }).click();
  await expect(page.locator('#llm-rule-load-error')).toBeVisible();
  await expect(page.locator('#llm-routing-rules')).not.toContainText(
    'custom.existing.usage',
  );
  await page.getByRole('button', { name: '保存模型分配' }).click();
  await expect(page.locator('#llm-feedback')).toContainText('模型分配已保存');
  expect(llm.routing.rules).toEqual([
    { usage: 'custom.existing.usage', selection: 'advanced' },
  ]);
  await page.getByLabel('使用模型', { exact: true }).selectOption('');
  await page.getByRole('button', { name: '保存模型分配' }).click();
  await expect(page.locator('#llm-rules-empty')).toBeVisible();
  expect(llm.routing.rules).toEqual([]);
});

test('AI model settings use the available workspace at every width from 320 to 3840', async ({
  page,
}) => {
  test.setTimeout(900000);
  await mock(page);
  const profile = '00000000-0000-4000-8000-000000000010';
  await page.route('**/api/settings/llm', (route) =>
    route.fulfill({
      json: {
        llm: {
          activeProfileId: profile,
          enabled: true,
          autoRepair: false,
          profiles: [
            {
              id: profile,
              name: '示例来源',
              model: 'example-model',
              endpoint: 'https://example.test/v1',
              hasApiKey: true,
              contextTokens: 0,
              timeoutSeconds: 300,
            },
          ],
          routing: { advancedProfileId: null, rules: [] },
        },
      },
    }),
  );
  await page.goto('/#settings/llm');
  await expect(page.locator('#llm-routing-form')).toBeVisible();
  for (let width = 320; width <= 3840; width++) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await page.evaluate(() => {
      const panelElement =
        document.querySelector<HTMLElement>('#settings-llm')!;
      const panel = panelElement.getBoundingClientRect();
      const panelStyle = getComputedStyle(panelElement);
      const containerWidth =
        panelElement.clientWidth -
        parseFloat(panelStyle.paddingLeft) -
        parseFloat(panelStyle.paddingRight);
      const form = document
        .querySelector('#llm-routing-form')!
        .getBoundingClientRect();
      const providers = document
        .querySelector('.llm-provider-pane')!
        .getBoundingClientRect();
      const overflows = [
        ...document.querySelectorAll<HTMLElement>(
          '#settings-llm input,#settings-llm select,#settings-llm button',
        ),
      ]
        .filter(
          (e) =>
            e.getClientRects().length &&
            getComputedStyle(e).visibility !== 'hidden',
        )
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return r.left < panel.left - 1 || r.right > panel.right + 1;
        })
        .map((e) => e.id || e.tagName);
      return {
        viewport: innerWidth,
        document: document.documentElement.scrollWidth,
        right: panel.right,
        left: panel.left,
        panelWidth: panel.width,
        containerWidth,
        form: {
          left: form.left,
          right: form.right,
          top: form.top,
          bottom: form.bottom,
        },
        providers: {
          left: providers.left,
          right: providers.right,
          top: providers.top,
        },
        overflows,
      };
    });
    expect(
      bounds.document,
      `document overflow at ${width}px`,
    ).toBeLessThanOrEqual(width + 1);
    expect(
      width - bounds.right,
      `unused right workspace at ${width}px`,
    ).toBeLessThanOrEqual(32);
    expect(bounds.overflows, `controls outside panel at ${width}px`).toEqual(
      [],
    );
    if (bounds.containerWidth >= 1120) {
      expect(
        bounds.providers.left,
        `provider column at ${width}px`,
      ).toBeGreaterThan(bounds.form.right);
      expect(
        Math.abs(bounds.providers.top - bounds.form.top),
        `column alignment at ${width}px`,
      ).toBeLessThan(2);
    } else
      expect(
        bounds.providers.top,
        `stacked providers at ${width}px`,
      ).toBeGreaterThanOrEqual(bounds.form.bottom);
  }
  await page.locator('#llm-routing-advanced').selectOption(profile);
  await page.locator('#llm-decision-details > summary').click();
  await page.locator('#llm-routing-decision').selectOption(profile);
  for (const [width, height] of [
    [320, 568],
    [375, 667],
    [390, 844],
    [414, 896],
    [768, 1024],
    [1024, 768],
    [1280, 720],
    [1366, 768],
    [1440, 900],
    [1920, 1080],
    [2560, 1440],
    [3440, 1440],
    [3840, 2160],
  ]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        `${width}x${height} ${theme}`,
      ).toBeLessThanOrEqual(width + 1);
      await expect(page.locator('#llm-decision-model')).toBeVisible();
      await expect(page.locator('#llm-advanced-model')).toBeVisible();
      await page.screenshot({
        path: `/tmp/ow-ai-model-responsive-${width}-${height}-${theme}.png`,
        fullPage: true,
      });
    }
  }
});

test('automatic repair settings expose accessible switches and guidance', async ({
  page,
}, info) => {
  await mock(page);
  await page.goto('/#settings/repair');
  await expect(page.locator('#repair-form button[type=submit]')).toBeEnabled();
  await auditAcrossThemes(page, info, 'repair-settings');
});

test('a bare instance can permit workflow models without opening or enabling repair',async({page})=>{
  await mock(page);
  const writes:unknown[]=[];
  let backgroundEnabled=false;
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[],workspace:[]}}));
  await page.route('**/api/settings/llm',route=>{
    if(route.request().method()==='PUT'){
      const value=route.request().postDataJSON();
      writes.push(value);
      backgroundEnabled=value.backgroundEnabled;
    }
    return route.fulfill({json:{llm:{enabled:false,autoRepair:false,backgroundEnabled,profiles:[],activeProfileId:null}}});
  });
  await page.goto('/#settings/llm');
  const button=page.locator('#background-model-toggle');
  await expect(button).toBeEnabled();
  page.once('dialog',dialog=>dialog.dismiss());
  await button.click();
  expect(writes).toEqual([]);
  page.once('dialog',dialog=>dialog.accept());
  await button.click();
  await expect(button).toHaveText('关闭应用模型调用');
  await button.click();
  await expect(button).toHaveText('允许应用调用模型');
  expect(writes).toEqual([{backgroundEnabled:true},{backgroundEnabled:false}]);
});

test('a visible repair action never navigates to a hidden history tab',async({page})=>{
  await mock(page,true,'needs_user');
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[
    {id:'collection',title:'数据采集',state:'enabled',views:['source.list'],requires:[]},
    {id:'repair',title:'AI 修复',state:'enabled',views:['source.repair'],sourceAction:{view:'source.repair',operation:'sources_repair',when:'failed',title:'核对异常来源'},hiddenViews:['source.repair-history'],requires:['collection']},
  ]}}));
  await page.goto('/#sources');
  await expect(page.locator('#tab-repairs')).toBeHidden();
  await page.locator('#tab-runs').click();
  const action=page.getByRole('button',{name:'核对异常来源'});
  await action.click();
  await expect(page.locator('#toast')).toContainText('需要人工处理');
  await expect(page.locator('#tab-runs')).toHaveAttribute('aria-selected','true',{timeout:1500});
  expect(new URL(page.url()).hash).not.toContain('view=repairs');
});

for(const failed of [true,false])test('a source action uses its declared label and latest status, failed='+failed,async({page})=>{
  await mock(page,failed);
  const action=(when:string)=>({name:'biz_'+when,target:'source',title:'Service '+when,release:id+':1',sourceAction:{when,title:'<b>'+when+'</b>'}});
  await page.route('**/api/services?target=source**',route=>route.fulfill({json:{items:['failed','succeeded','neverRun','always'].map(action),nextOffset:null}}));
  await page.goto('/#sources');
  const root=page.locator('[data-source-actions]');
  await expect(root.getByRole('button')).toHaveCount(2);
  await expect(root.getByRole('button',{name:'<b>always</b>'})).toBeVisible();
  await expect(root.getByRole('button',{name:'<b>'+(failed?'failed':'succeeded')+'</b>'})).toBeVisible();
  await expect(root.locator('b')).toHaveCount(0);
});

test('a release explicitly withdrawing a repair action keeps history without rebinding the legacy button',async({page})=>{
  await mock(page,true,'needs_user');
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[
    {id:'collection',title:'数据采集',state:'enabled',views:['source.list'],requires:[]},
    {id:'repair',title:'AI 修复',state:'enabled',views:['source.repair','source.repair-history'],sourceAction:null,requires:['collection']},
  ]}}));
  await page.goto('/#sources');
  await expect(page.locator('#tab-repairs')).toBeVisible();
  await expect(page.locator('#run-source')).toBeVisible();
  await expect(page.locator('#repair-source')).toHaveCount(0);
});

test('a source repair layout can omit diagnostic details without hiding the outcome or changing chat history',async({page})=>{
  await mock(page,true);
  const view='source.repair-history';
  const defaults=['summary','nextStep','diagnosis','actions'];
  let revision=1;
  let sections=defaults;
  await page.route('**/api/applications',route=>{
    if(route.request().method()==='POST'){
      const input=route.request().postDataJSON();
      expect(input).toEqual({id:'repair',action:'arrange',view,revision,sections:revision===1?['nextStep','summary','actions']:null});
      revision++;
      sections=input.sections??defaults;
    }
    return route.fulfill({json:{revision,items:[
      {id:'collection',title:'数据采集',state:'enabled',views:['source.list'],requires:[]},
      {id:'repair',title:'AI 修复',state:'enabled',views:[view,'chat.repairs'],requires:['collection'],layouts:{[view]:{available:defaults,defaults,sections,customized:revision===2}}},
    ]}});
  });
  const settings=async()=>{
    await page.goto('/#applications');
    const panel=page.locator('#application-manager .application-row').filter({hasText:'AI 修复'});
    await panel.getByText('显示入口').click();
    await panel.getByText('数据源修复记录 · 调整记录内容').click();
    return panel;
  };
  const panel=await settings();
  await panel.getByRole('button',{name:'上移 · 下一步'}).click();
  await panel.getByRole('checkbox',{name:'诊断详情'}).uncheck();
  await panel.getByRole('button',{name:'保存排列'}).click();
  await expect.poll(()=>revision).toBe(2);
  await page.goto('/#sources');
  await page.locator('#tab-repairs').click();
  await expect(page.locator('.repair-entry')).toContainText('本轮未恢复');
  await expect(page.locator('.repair-entry details')).toHaveCount(0);
  await page.reload();
  const restored=await settings();
  await restored.getByRole('button',{name:'恢复默认排列'}).click();
  await expect.poll(()=>revision).toBe(3);
  await page.goto('/#sources');
  await page.locator('#tab-repairs').click();
  await expect(page.locator('.repair-entry details')).toHaveCount(1);
});

test('collection card fields follow the application layout and leave failures visible', async ({page}) => {
  await mock(page,true);
  const view = 'source.list';
  const defaults = ['sourceType','origin'];
  const available = [...defaults,'interval','itemCount'];
  let sections = defaults;
  let revision = 1;
  await page.route('**/api/applications',route=>{
    if(route.request().method()==='POST'){
      const input=route.request().postDataJSON();
      expect(input).toEqual({id:'collection',action:'arrange',view,revision,sections:['itemCount','sourceType']});
      sections=input.sections;
      revision++;
    }
    return route.fulfill({json:{revision,items:[{
      id:'collection',title:'数据采集',state:'enabled',views:[view],requires:[],
      layouts:{[view]:{available,defaults,sections,customized:revision>1}},
    }]}});
  });
  await page.goto('/#applications');
  const panel = page.locator('#application-manager .application-row').filter({hasText:'数据采集'});
  await panel.getByText('显示入口').click();
  await panel.getByText('数据中心 · 调整记录内容').click();
  await panel.getByRole('checkbox',{name:'来源站点'}).uncheck();
  await panel.getByRole('checkbox',{name:'内容数量'}).check();
  for(let i=0;i<3;i++) await panel.getByRole('button',{name:'上移 · 内容数量'}).click();
  await panel.getByRole('button',{name:'保存排列'}).click();
  await expect.poll(()=>revision).toBe(2);
  await page.goto('/#sources');
  const card=page.locator('.source-card');
  await expect(card.locator('p')).toHaveText(/32.*·.*API/);
  await expect(card).not.toContainText('cls.cn');
  await expect(card.locator('.badge')).toBeVisible();
});

test('a retained authenticated source is visibly paused when its accounts application is unavailable',async({page})=>{
  await mock(page);
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:2,items:[
    {id:'collection',title:'数据采集',state:'enabled',views:['source.list'],requires:[]},
    {id:'accounts',title:'外部账号与连接',state:'disabled',views:[],requires:[]},
  ]}}));
  await page.route('**/api/sources/catalog*', route=>route.fulfill({json:{sources:[{...source,auth:{connectionId:'saved',driverKey:'demo'}}],serverTime:now}}));
  await page.goto('/#sources');
  await expect(page.locator('.source-card .badge')).toHaveText('账号应用未启用');
  await expect(page.locator('#source-login')).toHaveCount(0);
  await expect(page.locator('#source-config')).toHaveCount(1);
});

for(const width of [390,1280])test('a declared read-only operation binds the selected source and rejects a stale form at '+width,async({page})=>{
  await page.setViewportSize({width,height:860});
  await mock(page,true,'needs_user');
  const entry={name:'collection__recent',title:'最近运行统计',target:'source',release:'collection@1.7.0',when:'failed'};
  const requests:unknown[]=[];
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:2,sourceActionsRevision:'fixture',items:[
    {id:'collection',title:'数据采集',state:'enabled',views:['source.list'],requires:[]},
  ],operationEntries:[entry,{...entry,name:'collection__hidden',when:'succeeded'}]}}));
  await page.route('**/api/services?target=source**',route=>route.fulfill({json:{items:[]}}));
  await page.route('**/api/applications/operations/collection__recent',route=>{
    const req=route.request();
    if(req.method()==='GET')return route.fulfill({json:{...entry,description:'查看本来源最近运行',inputSchema:{type:'object',required:['sourceId','limit'],properties:{sourceId:{type:'string'},limit:{title:'记录数量',type:'integer'}}}}});
    requests.push(req.postDataJSON());
    return requests.length===1?route.fulfill({json:{result:'<b>42</b>'}}):route.fulfill({status:409,json:{error:'APPLICATION_CONFLICT'}});
  });
  await page.goto('/#sources');
  await page.locator('[data-source-actions]').getByRole('button',{name:entry.title}).click();
  const form=page.locator('dialog.topic-service');
  await expect(form).toContainText(source.name);
  await expect(form.getByLabel('sourceId')).toHaveCount(0);
  expect(requests).toHaveLength(0);
  await form.getByLabel('记录数量').fill('2');
  await form.getByRole('button',{name:'运行工具'}).click();
  await expect(form.locator('dd')).toHaveText('<b>42</b>');
  await expect(form.locator('dd b')).toHaveCount(0);
  expect(requests).toEqual([{release:entry.release,input:{sourceId:id,limit:2}}]);
  await form.getByRole('button',{name:'运行工具'}).click();
  await expect(form).toContainText('工具已变更');
  await expect(form.getByRole('button',{name:'运行工具'})).toHaveCount(0);
  await expect(form.locator('dd')).toHaveCount(0);
});
