import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
import {
  expectZoomControl,
  nativeZoomScreenshot,
  zoomTest,
} from './browser-zoom';
const connectionId = '44444444-4444-4444-8444-444444444444';
async function fixture(page: Page, language = 'zh') {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  const state = {
    table: {
      id: 'alpha',
      title: '记录表',
      description: '',
      schema: { type: 'object' },
      revision: 1,
      publisherTaskId: undefined as string | undefined,
    },
    schemaWrites: [] as Array<{
      definition: {
        id: string;
        title: string;
        description: string;
        schema: unknown;
        publisherTaskId?: string;
      };
      revision: number;
    }>,
    rowWrites: [] as unknown[],
    connectionWrites: [] as string[],
    tokenWrites: 0,
    tokenValues: [] as string[],
    connectionIds: [] as string[],
    connections: new Map<
      string,
      { id: string; name: string; url: string; hasToken: boolean }
    >(),
    dropConnection: false,
    catalogs: 0,
    rowReads: 0,
    connectionReads: 0,
    failRows: false,
    dropToken: false,
    badTokenResponse: false,
    badRowResponse: false,
    invalidRowJson: false,
    badConnectionResponse: false,
    writeGate: undefined as Promise<void> | undefined,
    readGate: undefined as Promise<void> | undefined,
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      json = { sources: [], serverTime: '2026-12-04T00:00:00Z' };
    if (path === '/api/settings') json = { language };
    if (path === '/api/tasks')
      json = {
        items: [
          {
            id: connectionId,
            name: '发布工作流',
            enabled: false,
            nodeCount: 0,
          },
        ],
      };
    if (path === '/api/tables') {
      if (request.method() === 'POST') {
        const body = request.postDataJSON();
        state.schemaWrites.push(body);
        await state.writeGate;
        state.table = {
          ...body.definition,
          revision: state.table.revision + 1,
        };
        json = { table: state.table };
      } else {
        state.catalogs++;
        json = { items: [state.table] };
      }
    }
    if (path === '/api/tables/alpha/rows') {
      if (request.method() === 'PUT') {
        state.rowWrites.push(request.postDataJSON());
        await state.writeGate;
        if (state.invalidRowJson)
          return route.fulfill({ contentType: 'application/json', body: '{' });
        json = state.badRowResponse
          ? { ok: true }
          : { row: { ...request.postDataJSON(), version: '2' } };
      } else {
        state.rowReads++;
        if (state.schemaWrites.length || state.rowWrites.length)
          await state.readGate;
        if (
          state.failRows &&
          (state.schemaWrites.length || state.rowWrites.length)
        )
          return route.fulfill({
            status: 503,
            json: { message: '记录读取暂不可用' },
          });
        json = {
          items: [{ key: 'one', value: { title: '已有内容' }, version: '1' }],
          nextOffset: null,
        };
      }
    }
    if (/^\/api\/task-mcp(?:\/[a-f0-9-]{36})?$/.test(path)) {
      if (request.method() !== 'GET') {
        state.connectionWrites.push(request.method());
        await state.writeGate;
        const id =
          request.method() === 'POST'
            ? `55555555-5555-4555-8555-${String(state.connectionWrites.length).padStart(12, '0')}`
            : path.split('/').at(-1)!;
        state.connectionIds.push(id);
        state.connections.set(id, {
          id,
          ...request.postDataJSON(),
          hasToken: state.connections.get(id)?.hasToken ?? false,
        });
        if (state.dropConnection) {
          state.dropConnection = false;
          return route.abort('failed');
        }
        json = state.badConnectionResponse ? { ok: true } : { id };
      } else {
        state.connectionReads++;
        if (state.connectionWrites.length) await state.readGate;
        json = { items: [...state.connections.values()] };
      }
    }
    if (/^\/api\/task-mcp\/[a-f0-9-]{36}\/token$/.test(path)) {
      state.tokenWrites++;
      state.tokenValues.push(request.postDataJSON().token);
      if (state.dropToken) return route.abort('failed');
      const entry = state.connections.get(path.split('/').at(-2)!);
      if (entry) entry.hasToken = true;
      json = state.badTokenResponse ? { ok: true } : { hasToken: true };
    }
    await route.fulfill({ json });
  });
  await page.goto('/#tasks');
  return state;
}
async function open(page: Page, resource: 'table' | 'connection') {
  await page.locator('.task-resource-menu > summary').click();
  await page
    .getByRole('button', {
      name:
        resource === 'table'
          ? /^(数据表|Data tables)$/
          : /^(外部 MCP 连接|MCP connections)$/,
      exact: true,
    })
    .click();
  const dialog = page.getByRole('dialog');
  if (resource === 'table') {
    await dialog.locator('[data-table-select]').selectOption('alpha');
    await dialog.locator('[data-definition] > summary').click();
  } else {
    await expect(
      dialog.getByLabel(/^(名称|Name)$/, { exact: true }),
    ).toBeEnabled();
    await dialog.getByLabel(/^(名称|Name)$/, { exact: true }).fill('连接草稿');
    await dialog
      .getByLabel('URL', { exact: true })
      .fill('https://example.test/mcp');
  }
  return dialog;
}

for (const language of ['zh', 'en'])
  for (const resource of ['table', 'connection'] as const) {
    test(`${language} closing a pending ${resource} save explains that the request continues and cancel retains input`, async ({
      page,
    }) => {
      const state = await fixture(page, language);
      const dialog = await open(page, resource);
      if (resource === 'table')
        await dialog
          .getByLabel(/^(名称|Name)$/, { exact: true })
          .fill('保存中的表');
      else
        await dialog
          .getByLabel('Bearer Token', { exact: true })
          .fill('fixture-token');
      let release!: () => void;
      state.writeGate = new Promise<void>((r) => {
        release = r;
      });
      await dialog.locator('button[type=submit]').first().click();
      await expect
        .poll(() => state.schemaWrites.length + state.connectionWrites.length)
        .toBe(1);
      page.once('dialog', async (d) => {
        expect(d.message()).toMatch(/不会撤销|does not undo/);
        await d.dismiss();
      });
      await dialog.locator('[data-close]').click();
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByLabel(/^(名称|Name)$/, { exact: true }),
      ).toHaveValue(resource === 'table' ? '保存中的表' : '连接草稿');
      page.once('dialog', (d) => d.accept());
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      release();
      await expect
        .poll(() =>
          resource === 'table' ? state.table.title : String(state.tokenWrites),
        )
        .toBe(resource === 'table' ? '保存中的表' : '1');
      if (resource === 'connection')
        expect(state.tokenValues).toEqual(['fixture-token']);
      expect(state.schemaWrites.length + state.connectionWrites.length).toBe(1);
      expect(
        resource === 'table' ? state.rowReads : state.connectionReads,
      ).toBe(1);
    });
  }

for (const kind of ['schema', 'row'] as const) {
  test(`a confirmed ${kind} save followed by a failed row refresh stays visibly saved and retries only the read`, async ({
    page,
  }, info) => {
    const state = await fixture(page);
    const dialog = await open(page, 'table');
    if (kind === 'schema')
      await dialog.getByLabel('名称', { exact: true }).fill('已经保存的名称');
    else {
      await dialog.locator('.task-table-record > summary').click();
      await dialog.locator('[data-edit-row]').click();
      await dialog
        .getByLabel('记录数据', { exact: true })
        .fill('{"title":"已保存内容"}');
    }
    state.failRows = true;
    await dialog
      .getByRole('button', {
        name: kind === 'schema' ? '保存表结构' : '保存记录',
        exact: true,
      })
      .click();
    await expect(dialog.locator('[data-error]')).toContainText(
      kind === 'schema' ? '表结构已保存' : '记录已保存',
    );
    await expect(dialog.locator('[data-error]')).toContainText('重新读取记录');
    await expect(dialog.locator('[data-row-retry]')).toBeVisible();
    const writes = state.schemaWrites.length + state.rowWrites.length;
    await auditAcrossThemes(page, info, `saved-${kind}-refresh-failed`);
    state.failRows = false;
    await dialog.locator('[data-row-retry]').click();
    await expect(dialog.locator('[data-row-retry]')).toBeHidden();
    expect(state.schemaWrites.length + state.rowWrites.length).toBe(writes);
    let confirmations = 0;
    page.on('dialog', async (d) => {
      confirmations++;
      await d.dismiss();
    });
    await dialog.locator('[data-close]').click();
    await expect(dialog).toHaveCount(0);
    expect(confirmations).toBe(0);
  });
}

test('a confirmed schema adopts its returned revision and target without a catalog reread', async ({
  page,
}) => {
  const state = await fixture(page);
  const dialog = await open(page, 'table');
  const initialCatalogs = state.catalogs;
  await dialog.getByLabel('名称', { exact: true }).fill('第一次');
  await dialog.getByRole('button', { name: '保存表结构', exact: true }).click();
  await expect(dialog.locator('[data-error]')).toHaveText('表结构已保存');
  await dialog.getByLabel('名称', { exact: true }).fill('第二次');
  await dialog.getByRole('button', { name: '保存表结构', exact: true }).click();
  await expect(dialog.locator('[data-error]')).toHaveText('表结构已保存');
  expect(state.schemaWrites.map((w) => w.revision)).toEqual([1, 2]);
  expect(state.catalogs).toBe(initialCatalogs);
});

test('a schema saved while another row draft exists keeps that separate unsaved draft', async ({
  page,
}) => {
  const state = await fixture(page);
  const dialog = await open(page, 'table');
  await dialog.locator('.task-table-record > summary').click();
  await dialog.locator('[data-edit-row]').click();
  await dialog
    .getByLabel('记录数据', { exact: true })
    .fill('{"unsaved":"row draft"}');
  await dialog.getByLabel('名称', { exact: true }).fill('表结构更改');
  let release!: () => void;
  state.readGate = new Promise<void>((r) => {
    release = r;
  });
  await dialog.getByRole('button', { name: '保存表结构', exact: true }).click();
  await expect.poll(() => state.rowReads).toBe(2);
  let prompts = 0;
  page.once('dialog', async (d) => {
    prompts++;
    await d.dismiss();
  });
  await dialog.locator('[data-close]').click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('记录数据', { exact: true })).toHaveValue(
    '{"unsaved":"row draft"}',
  );
  expect(prompts).toBe(1);
  release();
});

test('a credential transport error preserves the token and reports its unconfirmed result', async ({
  page,
}) => {
  const state = await fixture(page);
  const dialog = await open(page, 'connection');
  await dialog
    .getByLabel('Bearer Token', { exact: true })
    .fill('fixture-token');
  state.dropToken = true;
  await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(dialog.locator('[data-output]')).toContainText('连接信息已保存');
  await expect(dialog.locator('[data-output]')).toContainText(
    '密钥保存结果尚未确认',
  );
  await expect(dialog.getByLabel('Bearer Token', { exact: true })).toHaveValue(
    'fixture-token',
  );
  expect(state.connectionWrites).toHaveLength(1);
  expect(state.tokenWrites).toBe(1);
});

test('a malformed connection response cannot send a credential to an unconfirmed target', async ({
  page,
}) => {
  const state = await fixture(page);
  const dialog = await open(page, 'connection');
  state.badConnectionResponse = true;
  await dialog
    .getByLabel('Bearer Token', { exact: true })
    .fill('fixture-token');
  await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(dialog.locator('[data-output]')).toContainText(
    '保存结果尚未确认',
  );
  expect(state.tokenWrites).toBe(0);
  await expect(dialog.getByLabel('Bearer Token', { exact: true })).toHaveValue(
    'fixture-token',
  );
});

test('retrying a new connection after a lost metadata response reuses its identity instead of creating another record', async ({
  page,
}) => {
  const state = await fixture(page);
  const dialog = await open(page, 'connection');
  await dialog
    .getByLabel('Bearer Token', { exact: true })
    .fill('fixture-token');
  state.dropConnection = true;
  await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(dialog.locator('[data-output]')).toContainText(
    '保存结果尚未确认',
  );
  expect(state.connections.size).toBe(1);
  expect(state.tokenWrites).toBe(0);
  await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(dialog.locator('[data-output]')).toHaveText('连接已保存');
  expect(state.connections.size).toBe(1);
  expect(state.connectionIds[0]).toBe(state.connectionIds[1]);
  expect(state.tokenValues).toEqual(['fixture-token']);
});

for (const kind of ['schema', 'row', 'connection'] as const) {
  test(`a confirmed ${kind} write may close during its read refresh without warning that saved input is unsaved`, async ({
    page,
  }) => {
    const state = await fixture(page);
    const dialog = await open(
      page,
      kind === 'connection' ? 'connection' : 'table',
    );
    if (kind === 'schema')
      await dialog.getByLabel('名称', { exact: true }).fill('已保存的名称');
    if (kind === 'row') {
      await dialog.locator('.task-table-record > summary').click();
      await dialog.locator('[data-edit-row]').click();
      await dialog
        .getByLabel('记录数据', { exact: true })
        .fill('{"saved":true}');
    }
    let release!: () => void;
    state.readGate = new Promise<void>((r) => {
      release = r;
    });
    await dialog
      .getByRole('button', {
        name:
          kind === 'schema'
            ? '保存表结构'
            : kind === 'row'
              ? '保存记录'
              : '保存连接',
        exact: true,
      })
      .click();
    await expect
      .poll(() =>
        kind === 'connection' ? state.connectionReads : state.rowReads,
      )
      .toBe(2);
    await expect(
      dialog.locator(kind === 'connection' ? '[data-output]' : '[data-error]'),
    ).toContainText('已保存');
    let prompts = 0;
    page.on('dialog', async (d) => {
      prompts++;
      await d.dismiss();
    });
    await dialog.locator('[data-close]').click();
    await expect(dialog).toHaveCount(0);
    expect(prompts).toBe(0);
    release();
  });
}

for (const malformed of ['shape', 'json'] as const) {
  test(`an unreadable ${malformed} row response never clears the draft or claims success`, async ({
    page,
  }) => {
    const state = await fixture(page);
    const dialog = await open(page, 'table');
    await dialog.locator('.task-table-record > summary').click();
    await dialog.locator('[data-edit-row]').click();
    await dialog.getByLabel('记录数据', { exact: true }).fill('{"draft":true}');
    if (malformed === 'shape') state.badRowResponse = true;
    else state.invalidRowJson = true;
    await dialog.getByRole('button', { name: '保存记录', exact: true }).click();
    await expect(dialog.locator('[data-error]')).toContainText(
      '保存结果尚未确认',
    );
    await expect(dialog.locator('[data-error]')).not.toContainText(
      '格式不正确',
    );
    await expect(dialog.getByLabel('记录数据', { exact: true })).toHaveValue(
      '{"draft":true}',
    );
    expect(state.rowReads).toBe(1);
    expect(state.rowWrites).toHaveLength(1);
  });
}

test('an unreadable credential acknowledgement keeps the token even after the remote fixture stored it', async ({
  page,
}) => {
  const state = await fixture(page);
  const dialog = await open(page, 'connection');
  state.badTokenResponse = true;
  await dialog
    .getByLabel('Bearer Token', { exact: true })
    .fill('fixture-token');
  await dialog.getByRole('button', { name: '保存连接', exact: true }).click();
  await expect(dialog.locator('[data-output]')).toContainText(
    '密钥保存结果尚未确认',
  );
  await expect(dialog.getByLabel('Bearer Token', { exact: true })).toHaveValue(
    'fixture-token',
  );
  expect(state.tokenWrites).toBe(1);
  expect(state.connectionReads).toBe(1);
  expect([...state.connections.values()][0].hasToken).toBe(true);
});

test('the connection help explains its optional token and the effect of changing the saved address', async ({
  page,
}, info) => {
  const state = await fixture(page);
  state.connections.set(connectionId, {
    id: connectionId,
    name: '已有连接',
    url: 'https://old.example/mcp',
    hasToken: true,
  });
  const dialog = await open(page, 'connection');
  await expect(dialog.locator('[data-token-help]')).toContainText(
    '外部服务提供',
  );
  page.once('dialog', (confirmation) => confirmation.accept());
  await dialog.locator('[data-connection]').selectOption(connectionId);
  await expect(dialog.locator('[data-token-help]')).toContainText('留空会保留');
  await dialog
    .getByLabel('URL', { exact: true })
    .fill('https://new.example/mcp');
  await expect(dialog.locator('[data-token-help]')).toContainText('清除原密钥');
  await expect(
    dialog.getByLabel('Bearer Token', { exact: true }),
  ).toHaveAttribute(
    'aria-describedby',
    await dialog.locator('[data-token-help]').getAttribute('id'),
  );
  await auditAcrossThemes(page, info, 'connection-url-credential-guidance');
});

test('a change to workflow-published output hides old edit actions even if its read refresh fails', async ({
  page,
}) => {
  const state = await fixture(page);
  const dialog = await open(page, 'table');
  await dialog.locator('.task-table-record > summary').click();
  await expect(dialog.locator('[data-edit-row]')).toBeVisible();
  await dialog.locator('[name=publisher]').selectOption(connectionId);
  state.failRows = true;
  await dialog.getByRole('button', { name: '保存表结构', exact: true }).click();
  await expect(dialog.locator('[data-error]')).toContainText('表结构已保存');
  await expect(dialog.locator('[data-edit-row]')).toBeHidden();
  await expect(dialog.locator('[data-row-form]')).toBeHidden();
});

for (const viewport of [
  { width: 320, height: 480 },
  { width: 650, height: 320 },
  { width: 1440, height: 900 },
])
  for (const kind of ['schema', 'row', 'connection'] as const)
    test(`${kind} save feedback remains visible at ${viewport.width}x${viewport.height} without reclaiming newer focus`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const state = await fixture(page);
      const dialog = await open(
        page,
        kind === 'connection' ? 'connection' : 'table',
      );
      if (kind === 'row') {
        await dialog.locator('.task-table-record > summary').click();
        await dialog.locator('[data-edit-row]').click();
        await dialog
          .getByLabel('记录数据', { exact: true })
          .fill('{"title":"新内容"}');
      } else if (kind === 'schema')
        await dialog.getByLabel('名称', { exact: true }).fill('新名称');
      let release!: () => void;
      state.writeGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await dialog
        .getByRole('button', {
          name:
            kind === 'schema'
              ? '保存表结构'
              : kind === 'row'
                ? '保存记录'
                : '保存连接',
          exact: true,
        })
        .click();
      const feedback = dialog.locator(
        kind === 'connection' ? '[data-output]' : '[data-error]',
      );
      await expect(feedback).toContainText('正在保存');
      await expectZoomControl(feedback);
      const close = dialog.locator('[data-close]');
      await close.focus();
      release();
      await expect(feedback).toContainText('已保存');
      await expect(close).toBeFocused();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
      ).toBe(false);
    });

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'])
    for (const resource of ['table', 'connection'] as const)
      zoomTest(
        `${language} ${theme} native 400 percent ${resource} save keeps feedback readable`,
        async ({ page, zoom }, info) => {
          await page.emulateMedia({ colorScheme: theme });
          const state = await fixture(page, language);
          const dialog = await open(page, resource);
          expect(await zoom(4)).toBeCloseTo(4, 8);
          if (resource === 'table')
            await dialog
              .getByLabel(/^(名称|Name)$/, { exact: true })
              .fill('Saved title');
          let release!: () => void;
          state.writeGate = new Promise<void>((resolve) => {
            release = resolve;
          });
          await dialog.locator('button[type=submit]').first().click();
          const feedback = dialog.locator(
            resource === 'connection' ? '[data-output]' : '[data-error]',
          );
          await expect(feedback).toContainText(
            language === 'zh' ? '正在保存' : 'Saving',
          );
          await expectZoomControl(feedback);
          release();
          await expect(feedback).toContainText(
            language === 'zh' ? '已保存' : 'saved',
          );
          await expectZoomControl(feedback);
          await nativeZoomScreenshot(
            page,
            info.outputPath('saved-feedback.png'),
          );
        },
      );
