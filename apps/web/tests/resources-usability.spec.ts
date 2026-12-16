import { expect, test, type Page } from '@playwright/test';

async function shell(page: Page) {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({
      json:
        path === '/api/overview' || path === '/api/sources/catalog'
          ? { sources: [], serverTime: '2026-12-03T00:00:00Z' }
          : path === '/api/settings'
            ? { language: 'zh' }
            : { items: [] },
    });
  });
}
async function openResource(page: Page, name: string) {
  await page.goto('/#tasks');
  await page.locator('.task-resource-menu > summary').click();
  await page.getByRole('button', { name, exact: true }).click();
  return page.getByRole('dialog');
}
const tables = ['alpha', 'beta'].map((id, i) => ({
  id,
  title: `记录表 ${i + 1}`,
  description: '',
  schema: { type: 'object' },
  revision: 1,
}));

test('table switching clears the previous row and protects an edited draft', async ({
  page,
}) => {
  await shell(page);
  await page.route('**/api/tables', (route) =>
    route.fulfill({ json: { items: tables } }),
  );
  await page.route('**/api/tables/*/rows*', (route) =>
    route.fulfill({
      json: {
        items: [{ key: 'one', value: { title: '原表内容' }, version: '1' }],
        nextOffset: null,
      },
    }),
  );
  const dialog = await openResource(page, '数据表');
  const select = dialog.locator('[data-table-select]');
  await select.selectOption('alpha');
  await dialog.locator('.task-table-record > summary').click();
  await dialog.getByRole('button', { name: '编辑记录', exact: true }).click();
  await expect(dialog.getByLabel('稳定记录标识', { exact: true })).toHaveValue(
    'one',
  );
  await select.selectOption('beta');
  await expect(dialog.getByLabel('稳定记录标识', { exact: true })).toHaveValue(
    '',
  );
  await expect(dialog.getByLabel('记录数据', { exact: true })).toHaveValue(
    '{}',
  );
  await dialog
    .getByLabel('记录数据', { exact: true })
    .fill('{"local":"draft"}');
  page.once('dialog', (prompt) => prompt.dismiss());
  await select.selectOption('alpha');
  await expect(select).toHaveValue('beta');
  await expect(dialog.getByLabel('记录数据', { exact: true })).toHaveValue(
    '{"local":"draft"}',
  );
});

test('old table rows disappear immediately while another table is loading', async ({
  page,
}) => {
  await shell(page);
  await page.route('**/api/tables', (route) =>
    route.fulfill({ json: { items: tables } }),
  );
  await page.route('**/api/tables/alpha/rows*', (route) =>
    route.fulfill({
      json: {
        items: [{ key: 'old', value: {}, version: '1' }],
        nextOffset: null,
      },
    }),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tables/beta/rows*', async (route) => {
    await gate;
    await route.fulfill({ json: { items: [], nextOffset: null } });
  });
  const dialog = await openResource(page, '数据表');
  await dialog.locator('[data-table-select]').selectOption('alpha');
  await dialog.locator('.task-table-record > summary').click();
  await expect(
    dialog.getByRole('button', { name: '编辑记录', exact: true }),
  ).toBeVisible();
  await dialog.locator('[data-table-select]').selectOption('beta');
  await expect(
    dialog.getByRole('button', { name: '编辑记录', exact: true }),
  ).toHaveCount(0);
  await expect(dialog.locator('[data-rows]')).toHaveAttribute(
    'aria-busy',
    'true',
  );
  release();
  await expect(dialog.locator('[data-rows]')).toContainText('没有匹配的记录');
});

test('connection credential retry targets the created connection and blocks switching during save', async ({
  page,
}) => {
  await shell(page);
  let created = 0,
    updated = 0,
    credentials = 0;
  let id = '';
  await page.route('**/api/task-mcp', (route) => {
    if (route.request().method() === 'POST') {
      created++;
      return route.fulfill({ json: { id } });
    }
    return route.fulfill({
      json: {
        items: updated
          ? [
              {
                id,
                name: '文档连接',
                url: 'https://example.com/mcp',
                hasToken: credentials > 1,
              },
            ]
          : [],
      },
    });
  });
  await page.route(/\/api\/task-mcp\/[a-f0-9-]{36}$/, (route) => {
    updated++;
    id = new URL(route.request().url()).pathname.split('/').at(-1)!;
    return route.fulfill({ json: { id } });
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/api\/task-mcp\/[a-f0-9-]{36}\/token$/, async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      token: 'fixture-secret',
      url: 'https://example.com/mcp',
    });
    credentials++;
    if (credentials === 1) {
      await gate;
      return route.fulfill({
        status: 503,
        json: { error: 'temporarily unavailable' },
      });
    }
    return route.fulfill({ json: { hasToken: true } });
  });
  const dialog = await openResource(page, '外部 MCP 连接');
  await dialog.getByLabel('名称', { exact: true }).fill('文档连接');
  await dialog
    .getByLabel('URL', { exact: true })
    .fill('https://example.com/mcp');
  await dialog
    .getByLabel('Bearer Token', { exact: true })
    .fill('fixture-secret');
  await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(
    dialog.getByRole('button', { name: '正在保存…', exact: true }),
  ).toBeDisabled();
  await expect(dialog.getByLabel('选择连接', { exact: true })).toBeDisabled();
  release();
  await expect(dialog.locator('[data-output]')).toContainText(
    '连接信息已保存，但密钥保存结果尚未确认',
  );
  await expect(dialog.getByLabel('Bearer Token', { exact: true })).toHaveValue(
    'fixture-secret',
  );
  await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(dialog.locator('[data-output]')).toHaveText('连接已保存');
  expect(created).toBe(0);
  expect(updated).toBe(2);
  expect(credentials).toBe(2);
  await expect(dialog.getByLabel('Bearer Token', { exact: true })).toHaveValue(
    '',
  );
});

test('a changed MCP credential endpoint reports a rejected save and retains the form', async ({
  page,
}) => {
  await shell(page);
  await page.route('**/api/task-mcp', (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route(/\/api\/task-mcp\/[a-f0-9-]{36}$/, (route) =>
    route.fulfill({
      json: { id: new URL(route.request().url()).pathname.split('/').at(-1) },
    }),
  );
  let writes = 0;
  await page.route(/\/api\/task-mcp\/[a-f0-9-]{36}\/token$/, (route) => {
    writes++;
    expect(route.request().postDataJSON().url).toBe(
      'https://original.example/mcp',
    );
    return route.fulfill({ status: 409, json: { error: 'INPUT_CONFLICT' } });
  });
  const dialog = await openResource(page, '外部 MCP 连接');
  await dialog.getByLabel('名称', { exact: true }).fill('Original connection');
  await dialog
    .getByLabel('URL', { exact: true })
    .fill('https://original.example/mcp');
  await dialog
    .getByLabel('Bearer Token', { exact: true })
    .fill('fixture-original-only');
  await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(dialog.locator('[data-output]')).toContainText(
    '连接地址已变化，密钥未保存',
  );
  await expect(dialog.locator('[data-output]')).not.toContainText('尚未确认');
  await expect(dialog.getByLabel('Bearer Token', { exact: true })).toHaveValue(
    'fixture-original-only',
  );
  await expect(dialog.getByLabel('URL', { exact: true })).toHaveValue(
    'https://original.example/mcp',
  );
  expect(writes).toBe(1);
});

test('table inventory failures retry without presenting an empty editable catalog', async ({
  page,
}) => {
  await shell(page);
  let failed = true;
  await page.route('**/api/tables', (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: '暂时无法读取数据表' } })
      : route.fulfill({ json: { items: [] } }),
  );
  const dialog = await openResource(page, '数据表');
  await expect(dialog.locator('[data-catalog-retry]')).toBeVisible();
  await expect(dialog.locator('[data-new]')).toBeDisabled();
  await expect(
    dialog.locator('[data-table-form] button[type=submit]'),
  ).toBeDisabled();
  failed = false;
  await dialog.locator('[data-catalog-retry]').click();
  await expect(dialog.locator('[data-new]')).toBeEnabled();
  await expect(dialog.locator('[data-info]')).toContainText('还没有数据表');
  await expect(dialog.locator('[data-row-form]')).toBeHidden();
});

test('table schema save locks its target and returns to a clean baseline', async ({
  page,
}) => {
  await shell(page);
  let current = structuredClone(tables);
  let writes = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tables', async (route) => {
    if (route.request().method() === 'POST') {
      writes++;
      const { definition } = route.request().postDataJSON();
      await gate;
      current = [{ ...definition, revision: 2 }, current[1]];
      return route.fulfill({ json: { table: current[0] } });
    }
    return route.fulfill({ json: { items: current } });
  });
  await page.route('**/api/tables/*/rows*', (route) =>
    route.fulfill({ json: { items: [], nextOffset: null } }),
  );
  const dialog = await openResource(page, '数据表');
  await dialog.locator('[data-table-select]').selectOption('alpha');
  await dialog.locator('[data-definition] > summary').click();
  await dialog.getByLabel('名称', { exact: true }).fill('更新后的名称');
  await dialog.getByRole('button', { name: '保存表结构', exact: true }).click();
  await expect(
    dialog.getByRole('button', { name: '正在保存…', exact: true }),
  ).toBeDisabled();
  await expect(dialog.locator('[data-table-select]')).toBeDisabled();
  await expect(dialog.getByLabel('名称', { exact: true })).toBeDisabled();
  release();
  await expect(dialog.locator('[data-error]')).toHaveText('表结构已保存');
  await expect(dialog.locator('[data-error]')).not.toHaveClass(/task-error/);
  await dialog.locator('[data-table-select]').selectOption('beta');
  await expect(dialog.locator('[data-table-select]')).toHaveValue('beta');
  expect(writes).toBe(1);
});

test('retrying a connection catalog preserves a new connection draft', async ({
  page,
}) => {
  await shell(page);
  let failed = true;
  await page.route('**/api/task-mcp', (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: '目录暂不可用' } })
      : route.fulfill({ json: { items: [] } }),
  );
  const dialog = await openResource(page, '外部 MCP 连接');
  await expect(dialog.locator('[data-catalog-retry]')).toBeVisible();
  await dialog.getByLabel('名称', { exact: true }).fill('还没有保存的连接');
  failed = false;
  await dialog.locator('[data-catalog-retry]').click();
  await expect(dialog.locator('[data-catalog-retry]')).toBeHidden();
  await expect(dialog.getByLabel('名称', { exact: true })).toHaveValue(
    '还没有保存的连接',
  );
  page.once('dialog', (prompt) => prompt.dismiss());
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
});

test('component capability failures retry inside the existing dialog', async ({
  page,
}) => {
  await shell(page);
  let attempts = 0;
  await page.route('**/api/components', (route) =>
    ++attempts === 1
      ? route.fulfill({ status: 503, json: { error: '组件列表暂不可用' } })
      : route.fulfill({
          json: {
            components: [
              {
                id: 'structured-tables',
                available: true,
                runtime: ['tables'],
                authoring: [],
                limits: '结构化数据存储',
              },
            ],
          },
        }),
  );
  const dialog = await openResource(page, '组件能力');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await expect(dialog).toContainText('structured-tables');
});

for (const width of [390, 1440]) {
  test(`populated tables show a compact record list and retain full data at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await shell(page);
    await page.route('**/api/tables', (route) =>
      route.fulfill({ json: { items: tables } }),
    );
    await page.route('**/api/tables/alpha/rows*', (route) =>
      route.fulfill({
        json: {
          items: Array.from({ length: 20 }, (_, i) => ({
            key: `record-${i}-${'long-key-'.repeat(12)}`,
            version: '1',
            value: {
              title: `内容 ${i + 1}`,
              body: '完整记录正文'.repeat(100),
              enabled: false,
              samples: Array.from({ length: 31 }, (_, n) => ({ value: n })),
            },
          })),
          nextOffset: null,
        },
      }),
    );
    const dialog = await openResource(page, '数据表');
    await dialog.locator('[data-table-select]').selectOption('alpha');
    const records = dialog.locator('.task-table-record');
    await expect(records).toHaveCount(20);
    await expect(records.locator('[open]')).toHaveCount(0);
    expect((await records.first().boundingBox())!.height).toBeLessThanOrEqual(
      64,
    );
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    await records.first().locator('summary').first().click();
    await expect(
      records.first().getByText('内容 1', { exact: true }),
    ).toBeVisible();
    await expect(
      records.first().getByText('false', { exact: true }),
    ).toBeVisible();
    await records.first().getByText('其余记录 · 1', { exact: true }).click();
    await expect(records.first().locator('pre')).toContainText('30');
    await dialog.getByRole('button', { name: '编辑记录', exact: true }).click();
    await expect(
      dialog.getByLabel('稳定记录标识', { exact: true }),
    ).toHaveValue(`record-0-${'long-key-'.repeat(12)}`);
    expect(
      JSON.parse(
        await dialog.getByLabel('记录数据', { exact: true }).inputValue(),
      ).samples,
    ).toHaveLength(31);
  });
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [320, 390, 650, 651, 768, 1024, 1440, 1920, 3840]) {
    for (const resource of ['数据表', '外部 MCP 连接']) {
      test(`${resource} keeps its editor within ${width}px in ${theme}`, async ({
        page,
      }, info) => {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: theme });
        await shell(page);
        const dialog = await openResource(page, resource);
        if (resource === '数据表') await dialog.locator('[data-new]').click();
        else
          await expect(
            dialog.getByLabel('名称', { exact: true }),
          ).toBeEnabled();
        const bounds = (await dialog.boundingBox())!;
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
        expect(
          Math.abs(bounds.x - (width - bounds.width) / 2),
        ).toBeLessThanOrEqual(1);
        const close = (await dialog.locator('[data-close]').boundingBox())!;
        expect(close.width).toBeGreaterThanOrEqual(44);
        expect(close.height).toBeGreaterThanOrEqual(44);
        if (resource === '外部 MCP 连接')
          expect(bounds.height).toBeLessThan(650);
        expect(
          await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBe(true);
        for (const control of await dialog
          .locator('input:visible, select:visible, textarea:visible')
          .all()) {
          const box = (await control.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(bounds.x);
          expect(box.x + box.width).toBeLessThanOrEqual(
            bounds.x + bounds.width + 1,
          );
        }
        if (resource === '数据表') {
          const save = dialog.getByRole('button', {
            name: '保存表结构',
            exact: true,
          });
          await save.scrollIntoViewIfNeeded();
          await expect(save).toBeInViewport();
          await dialog.evaluate((el) => (el.scrollTop = 0));
        }
        if (width === 320 || width === 1440)
          await page.screenshot({
            path: info.outputPath(`resource-${theme}-${width}.png`),
            fullPage: true,
          });
      });
    }
  }
}
