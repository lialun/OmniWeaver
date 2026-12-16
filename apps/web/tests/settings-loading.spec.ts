import { expect, test, type Page } from '@playwright/test';

const tasks = ['first', 'second'].map((id) => ({
  id,
  name: `翻译 ${id}`,
  onCollection: { contentKinds: ['document'] },
}));
const settings = {
  language: 'zh',
  proxy: { configured: false, url: null, source: null, hasCredentials: false },
  privateNetworkAllowlist: ['192.168.0.0/16'],
  articleTranslation: { enabled: false, taskId: 'first' },
};
async function shell(page: Page) {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({
      json:
        (path === '/api/overview' || path === '/api/sources/catalog')
          ? { sources: [], serverTime: '2026-12-03T00:00:00Z' }
          : path === '/api/settings'
            ? settings
            : path === '/api/tasks'
              ? { items: tasks }
              : { items: [] },
    });
  });
}
async function revisit(page: Page) {
  await page.locator('#nav-all').click();
  await page.locator('#nav-settings').click();
}

for (const width of [390, 900, 1099, 1100, 1280, 1440, 2560, 3840]) {
  test(`network settings use the available workspace and separate related forms at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await shell(page);
    await page.goto('/#settings/proxy');
    await expect(page.locator('#proxy-input')).toBeEnabled();
    const workspace = (await page.locator('.content').boundingBox())!;
    const settings = (await page.locator('#settings-page').boundingBox())!;
    expect(settings.width).toBeGreaterThanOrEqual(workspace.width - 50);
    const panel = (await page.locator('#settings-proxy').boundingBox())!;
    const proxy = (await page.locator('#proxy-form').boundingBox())!;
    const network = (await page
      .locator('#private-network-form')
      .boundingBox())!;
    if (width >= 1920) {
      expect(network.x).toBeGreaterThanOrEqual(proxy.x + proxy.width);
      expect(Math.abs(network.y - proxy.y)).toBeLessThan(2);
      expect(network.x + network.width).toBeGreaterThan(panel.x + panel.width - 70);
      expect(proxy.width).toBeGreaterThan(panel.width * 0.4);
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: info.outputPath(`network-workspace-${width}.png`),
      fullPage: true,
    });
  });
}

test('initial network reads lock unknown values and later reads retain edited rules', async ({
  page,
}) => {
  await shell(page);
  let release!: () => void;
  let gate = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  await page.route('**/api/settings', async (route) => {
    reads++;
    await gate;
    return route.fulfill({ json: settings });
  });
  await page.goto('/#settings/proxy');
  await expect(page.locator('#private-network-rules')).toBeDisabled();
  await expect(page.locator('#proxy-input')).toBeDisabled();
  release();
  await expect(page.locator('#private-network-rules')).toHaveValue(
    '192.168.0.0/16',
  );
  await expect(page.locator('#proxy-input')).toBeEnabled();
  await page.locator('#private-network-rules').fill('10.1.0.0/16');
  gate = new Promise<void>((resolve) => (release = resolve));
  const before = reads;
  await revisit(page);
  await expect.poll(() => reads).toBeGreaterThan(before);
  release();
  await expect(page.locator('#proxy-status')).not.toHaveText('读取中…');
  await expect(page.locator('#private-network-rules')).toHaveValue(
    '10.1.0.0/16',
  );
});

test('an older settings response cannot restore network values after successful writes', async ({
  page,
}) => {
  await shell(page);
  await page.goto('/#settings/proxy');
  await expect(page.locator('#private-network-rules')).toBeEnabled();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reading = false;
  await page.route('**/api/settings', async (route) => {
    reading = true;
    await gate;
    return route.fulfill({ json: settings });
  });
  const proxy = {
    configured: true,
    url: 'http://127.0.0.1:7890',
    source: 'database',
    hasCredentials: false,
  };
  await page.route('**/api/settings/proxy', (route) =>
    route.fulfill({ json: { proxy } }),
  );
  await page.route('**/api/settings/private-network-allowlist', (route) =>
    route.fulfill({ json: { rules: ['10.1.0.0/16'] } }),
  );
  await revisit(page);
  await expect.poll(() => reading).toBe(true);
  await page.locator('#proxy-input').fill(proxy.url);
  await page.locator('#proxy-form button[type=submit]').click();
  await expect(page.locator('#proxy-note')).toContainText(proxy.url);
  await page.locator('#private-network-rules').fill('10.1.*.*');
  await page.locator('#private-network-form button').click();
  await expect(page.locator('#private-network-rules')).toHaveValue(
    '10.1.0.0/16',
  );
  const response = page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/api/settings',
  );
  release();
  await (await response).finished();
  await expect(page.locator('#proxy-status')).toHaveText('已配置 · 自定义');
  await expect(page.locator('#proxy-note')).toContainText(proxy.url);
  await expect(page.locator('#private-network-rules')).toHaveValue(
    '10.1.0.0/16',
  );
});

test('a delayed task catalog retains the latest translation choice and cannot unlock a pending save', async ({
  page,
}) => {
  await shell(page);
  await page.route('**/api/applications', route=>route.fulfill({json:{revision:1,items:[
    {id:'collection',title:'数据采集',state:'enabled',requires:[],views:['source.list']},
    {id:'translation',title:'内容翻译',state:'enabled',requires:['collection'],views:['settings.translation']},
  ]}}));
  await page.goto('/#applications');
  await expect(page.locator('#translation-task')).toBeEnabled();
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>(
    (resolve) => (releaseCatalog = resolve),
  );
  let reading = false;
  await page.route('**/api/tasks', async (route) => {
    reading = true;
    await catalogGate;
    return route.fulfill({ json: { items: tasks } });
  });
  await page.locator('#nav-all').click();
  await page.locator('#nav-applications').click();
  await expect.poll(() => reading).toBe(true);
  await page.locator('#translation-task').selectOption('second');
  await page.locator('#article-translation').check();
  releaseCatalog();
  await expect(page.locator('#translation-task')).toHaveValue('second');
  await expect(page.locator('#article-translation')).toBeChecked();
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => (releaseSave = resolve));
  await page.route('**/api/settings/translation', async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      enabled: true,
      taskId: 'second',
    });
    await saveGate;
    return route.fulfill({ json: { ok: true } });
  });
  await page.locator('#translation-form button').click();
  await page.locator('#nav-all').click();
  await page.locator('#nav-applications').click();
  await expect(page.locator('#translation-task')).toBeDisabled();
  await expect(page.locator('#article-translation')).toBeDisabled();
  releaseSave();
  await expect(page.locator('#translation-task')).toBeEnabled();
});

test('failed translation inventories retry in place without replacing a saved binding', async ({
  page,
}) => {
  await shell(page);
  let failed = true;
  await page.route('**/api/tasks', (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: 'TASKS_UNAVAILABLE' } })
      : route.fulfill({ json: { items: tasks } }),
  );
  await page.route('**/api/applications', route=>route.fulfill({json:{revision:1,items:[
    {id:'collection',title:'数据采集',state:'enabled',requires:[],views:['source.list']},
    {id:'translation',title:'内容翻译',state:'enabled',requires:['collection'],views:['settings.translation']},
  ]}}));
  await page.goto('/#applications');
  await expect(page.locator('#translation-error')).toContainText(
    '翻译任务列表暂时无法读取',
  );
  await expect(page.locator('#translation-task')).toBeDisabled();
  failed = false;
  await page
    .locator('#translation-error')
    .getByRole('button', { name: '重新加载', exact: true })
    .click();
  await expect(page.locator('#translation-task')).toBeEnabled();
  await expect(page.locator('#translation-task')).toHaveValue('first');
  await expect(page.locator('#translation-error')).toBeHidden();
});

test('failed initial network settings have local retry and never become an editable empty policy', async ({
  page,
}) => {
  await shell(page);
  let failed = true;
  await page.route('**/api/settings', (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: 'SETTINGS_UNAVAILABLE' } })
      : route.fulfill({ json: settings }),
  );
  await page.goto('/#settings/proxy');
  await expect(
    page.locator('#proxy-note [data-reload-settings]'),
  ).toBeVisible();
  await expect(
    page.locator('#private-network-form button[type=submit]'),
  ).toBeDisabled();
  failed = false;
  await page.locator('#proxy-note [data-reload-settings]').click();
  await expect(page.locator('#private-network-rules')).toBeEnabled();
  await expect(page.locator('#private-network-rules')).toHaveValue(
    '192.168.0.0/16',
  );
});

test('the active settings category remains visible across responsive resizing and narrow entry', async ({
  page,
}) => {
  await shell(page);
  await page.setViewportSize({ width: 1440, height: 844 });
  await page.goto('/#settings/proxy');
  const selected = page.locator('#settings-tab-proxy');
  for (const width of [320, 390, 650, 651, 768, 1024, 1440, 1920, 3840]) {
    await page.setViewportSize({ width, height: 844 });
    await expect
      .poll(() =>
        selected.evaluate((el) => {
          const tab = el.getBoundingClientRect();
          const nav = el.parentElement!.getBoundingClientRect();
          return tab.left >= nav.left && tab.right <= nav.right;
        }),
      )
      .toBe(true);
  }
  await page.setViewportSize({ width: 320, height: 844 });
  await page.reload();
  await expect
    .poll(() =>
      selected.evaluate((el) => {
        const tab = el.getBoundingClientRect();
        const nav = el.parentElement!.getBoundingClientRect();
        return tab.left >= nav.left && tab.right <= nav.right;
      }),
    )
    .toBe(true);
});
