import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
import { expectZoomControl, zoomTest } from './browser-zoom';

async function fixture(page: Page, language = 'zh') {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  const method = {
    id: 'token',
    label: 'Token',
    available: true,
    verification: 'optional',
    requiredCapabilities: [],
  };
  const connection = (id: string, label: string, source = false) => ({
    id,
    label,
    driverKey: 'demo',
    accountName: null,
    identity: 'unknown',
    configured: true,
    verification: 'unverified',
    credentials: [],
    methods: [method],
    defaultMethod: 'token',
    sourceIds: source ? ['source'] : [],
    sourceNames: source ? ['演示来源'] : [],
  });
  const state = {
    connections: [
      connection('first', '第一个账号', true),
      connection('second', '第二个账号'),
    ],
    writes: [] as Array<{ id: string; label: string }>,
    catalogs: 0,
    checks: 0,
    invalidAck: false,
    dropResponse: false,
    savedLabel: undefined as string | undefined,
    gate: undefined as Promise<void> | undefined,
    readGate: undefined as Promise<void> | undefined,
    failRead: false,
    rejectSave: false,
    catalogGate: undefined as Promise<void> | undefined,
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      json = { sources: [], serverTime: '2026-12-04T00:00:00Z' };
    if (path === '/api/settings') json = { language };
    if (path === '/api/auth/sites') {
      state.catalogs++;
      json = {
        items: [
          {
            key: 'demo',
            name: '演示站点',
            accounts: state.connections,
            methods: [method],
            defaultMethod: 'token',
            canLogin: true,
            unboundSourceCount: 0,
          },
        ],
      };
      json = structuredClone(json);
      await state.catalogGate;
    }
    if (path.startsWith('/api/auth/connections/')) {
      const id = path.split('/').at(-1)!;
      let entry = state.connections.find((item) => item.id === id)!;
      if (request.method() === 'PATCH') {
        state.writes.push({ id, label: request.postDataJSON().label });
        if (state.rejectSave)
          return route.fulfill({
            status: 409,
            json: { error: 'AUTH_BUSY', message: '账号正在使用' },
          });
        await state.gate;
        entry.label = state.savedLabel ?? request.postDataJSON().label;
        if (state.dropResponse) return route.abort('failed');
        json = state.invalidAck ? { ok: true } : entry;
      } else if (request.method() === 'DELETE') {
        state.connections = state.connections.filter((item) => item.id !== id);
        json = {};
      } else {
        state.checks++;
        await state.readGate;
        if (state.failRead)
          return route.fulfill({
            status: 503,
            json: { error: 'SERVICE_UNAVAILABLE' },
          });
        json = entry;
      }
    }
    await route.fulfill({ json });
  });
  await page.goto('/#settings/auth');
  await expect(page.locator('.auth-account')).toHaveCount(2);
  return state;
}

async function manage(page: Page, id = 'first') {
  await page.locator(`[data-auth-connection="${id}"] .auth-manage`).click();
  return page.locator('#account-dialog');
}

test.describe('linked source shortcut', () => {
  test.use({ hasTouch: true });
  for (const language of ['zh', 'en'])
    for (const [width, height] of [
      [320, 480],
      [650, 320],
      [1512, 900],
    ] as const) {
      test(`${language} source shortcut lands directly on linked sources at ${width}x${height}`, async ({
        page,
        browserName,
      }) => {
        await page.setViewportSize({ width, height });
        const state = await fixture(page, language);
        state.connections[0]!.sourceIds = Array.from(
          { length: 24 },
          (_, i) => 'source-' + i,
        );
        state.connections[0]!.sourceNames = Array.from(
          { length: 24 },
          (_, i) => '演示来源 ' + i,
        );
        await page.reload();
        const shortcut = page.locator(
          '[data-auth-connection="first"] .auth-source-link',
        );
        await expect(shortcut).toContainText('24');
        await shortcut.tap();
        const dialog = page.locator('#account-dialog');
        const heading = dialog.locator('.account-source-section h3');
        await expect(heading).toBeFocused();
        const box = (await heading.boundingBox())!;
        const header = (await dialog.locator('.drawer-top').boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
        expect(box.y + box.height).toBeLessThanOrEqual(height);
        await heading.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
        await expect(
          dialog.locator('[data-account-source]').first(),
        ).toBeFocused();
        await dialog
          .locator('[data-account-source]')
          .last()
          .scrollIntoViewIfNeeded();
        const close = dialog.locator('[data-close-account]');
        await expect(dialog.locator('[data-account-context]')).toContainText(
          '第一个账号',
        );
        const closeBox = (await close.boundingBox())!;
        expect(closeBox.y).toBeGreaterThanOrEqual(0);
        expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(height);
        expect(
          await close.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return el.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            );
          }),
        ).toBe(true);
        await close.click();
        await expect(dialog).toBeHidden();
        await expect(shortcut).toBeFocused();
        expect(state.writes).toEqual([]);
      });
    }
});

for (const opener of ['.auth-manage', '.auth-source-link']) {
  for (const refresh of [false, true]) {
    test(`account close returns to ${opener} after ${refresh ? 'a confirmed remark update' : 'opening a linked account'}`, async ({ page }) => {
      const state = await fixture(page);
      const trigger = page.locator(`[data-auth-connection="first"] ${opener}`);
      await trigger.click();
      const dialog = page.locator('#account-dialog');
      await expect(dialog).toBeVisible();
      await dialog.evaluate(element => element.addEventListener('close', () => element.setAttribute('data-test-closed', 'true'), { once: true }));
      if (refresh) {

        await dialog.getByLabel('账号备注', { exact: true }).fill('更新后的备注');
        await dialog.getByRole('button', { name: '保存备注', exact: true }).click();

        await expect(page.locator('[data-auth-connection="first"]')).toContainText('更新后的备注');
        await dialog.press('Escape');
      } else await dialog.locator('[data-close-account]').click();
      await expect(dialog).toBeHidden();
      await expect(dialog).toHaveAttribute('data-test-closed', 'true');
      await expect(trigger).toBeFocused();
      expect(state.writes).toHaveLength(refresh ? 1 : 0);
    });
  }
}

test('a clean dismissal restores the chosen account even when pointer activation did not focus its button', async ({ page }) => {
  await fixture(page);
  const dialog = await manage(page, 'second');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-auth-connection="second"] .auth-manage')).toBeFocused();
});

test.describe('touch account actions', () => {
  test.use({ hasTouch: true });
  for (const width of [320, 1024]) {
    test(`touch management opens and returns to its action at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const state = await fixture(page);
      const trigger = page.locator('[data-auth-connection="first"] .auth-manage');
      await trigger.tap();
      const dialog = page.locator('#account-dialog');
      await expect(dialog).toBeVisible();
      await dialog.evaluate(element => element.addEventListener('close', () => element.setAttribute('data-test-closed', 'true'), { once: true }));
      await dialog.locator('[data-close-account]').tap();
      await expect(dialog).toHaveAttribute('data-test-closed', 'true');
      await expect(trigger).toBeFocused();
      expect(state.writes).toEqual([]);
    });
  }
});

for (const action of ['button', 'escape', 'backdrop'] as const)
  test(`a dirty account remark survives rejected ${action} dismissal`, async ({
    page,
  }) => {
    const state = await fixture(page);
    const dialog = await manage(page);
    await dialog.getByLabel('账号备注', { exact: true }).fill('未保存的备注');
    let confirmations = 0;
    page.on('dialog', async (event) => {
      confirmations++;
      await event.dismiss();
    });
    if (action === 'button')
      await dialog.locator('[data-close-account]').click();
    if (action === 'escape') await page.keyboard.press('Escape');
    if (action === 'backdrop') await page.mouse.click(2, 2);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('账号备注', { exact: true })).toHaveValue(
      '未保存的备注',
    );
    expect(confirmations).toBe(1);
    expect(state.writes).toEqual([]);
  });

test('leaving account details for a linked source protects the unrelated remark draft', async ({
  page,
}) => {
  const state = await fixture(page);
  const dialog = await manage(page);
  await dialog.getByLabel('账号备注', { exact: true }).fill('本地草稿');
  page.once('dialog', (event) => event.dismiss());
  await dialog.locator('[data-account-source]').click();
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/#settings\/auth$/);
  expect(state.writes).toEqual([]);
});

test('late account save completion cannot rename another open account or overwrite its draft', async ({
  page,
}) => {
  const state = await fixture(page);
  let release!: () => void;
  state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const dialog = await manage(page);
  await dialog
    .getByLabel('账号备注', { exact: true })
    .fill('第一个账号的新备注');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  page.once('dialog', (event) => event.accept());
  await dialog.locator('[data-close-account]').click();
  await expect(dialog).toBeHidden();
  await manage(page, 'second');
  const input = dialog.getByLabel('账号备注', { exact: true });
  await input.fill('第二个账号的未保存草稿');
  release();
  await expect(page.locator('[data-auth-connection="first"]')).toContainText(
    '第一个账号的新备注',
  );
  await expect(dialog.locator('#account-title')).toHaveText('第二个账号');
  await expect(input).toHaveValue('第二个账号的未保存草稿');
  await expect(input).toBeFocused();
  await expect(dialog.locator('[data-delete]')).toBeEnabled();
});

test('a confirmed remark adopts its response without catalog reload and closes cleanly after trimming', async ({
  page,
}) => {
  const state = await fixture(page);
  const initialReads = state.catalogs;
  const dialog = await manage(page);
  await dialog.getByLabel('账号备注', { exact: true }).fill('  已保存的备注  ');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect(dialog.locator('.account-saved')).toHaveText('备注已保存');
  await expect(dialog.getByLabel('账号备注', { exact: true })).toHaveValue(
    '已保存的备注',
  );
  await expect(dialog.locator('#account-title')).toHaveText('已保存的备注');
  expect(state.catalogs).toBe(initialReads);
  let prompts = 0;
  page.on('dialog', async (event) => {
    prompts++;
    await event.dismiss();
  });
  await dialog.locator('[data-close-account]').click();
  await expect(dialog).toBeHidden();
  expect(prompts).toBe(0);
});

test('a malformed successful remark response remains unconfirmed and retains its draft', async ({
  page,
}) => {
  const state = await fixture(page);
  state.invalidAck = true;
  const dialog = await manage(page);
  await dialog.getByLabel('账号备注', { exact: true }).fill('需要核对的备注');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect(dialog.locator('[role=alert]')).toContainText(
    '保存结果尚未确认',
  );
  await expect(dialog.getByLabel('账号备注', { exact: true })).toHaveValue(
    '需要核对的备注',
  );
  await expect(dialog.locator('.account-saved')).not.toContainText(
    '备注已保存',
  );
  expect(state.writes).toHaveLength(1);
});

test('a lost remark response has read-only reconciliation that preserves a newer draft', async ({
  page,
}, info) => {
  const state = await fixture(page);
  state.dropResponse = true;
  const dialog = await manage(page);
  const input = dialog.getByLabel('账号备注', { exact: true });
  await input.fill('已经写入的备注');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect(dialog.locator('[role=alert]')).toContainText(
    '保存结果尚未确认',
  );
  await input.fill('尚未保存的新草稿');
  await dialog
    .getByRole('button', { name: '核对已保存备注', exact: true })
    .click();
  await expect(dialog.locator('.account-saved')).toContainText(
    '已经写入的备注',
  );
  await expect(input).toHaveValue('尚未保存的新草稿');
  expect(state.writes).toHaveLength(1);
  expect(state.checks).toBe(1);
  await auditAcrossThemes(page, info, 'remark-reconciled-with-newer-draft');
});

test('a late save keeps the newer directory control focused when no dialog is open', async ({
  page,
}) => {
  const state = await fixture(page);
  let release!: () => void;
  state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const dialog = await manage(page);
  await dialog.getByLabel('账号备注', { exact: true }).fill('后台完成的备注');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  page.once('dialog', (event) => event.accept());
  await dialog.locator('[data-close-account]').click();
  const newer = page.locator('[data-auth-connection="second"] .auth-manage');
  await newer.focus();
  release();
  await expect(page.locator('[data-auth-connection="first"]')).toContainText(
    '后台完成的备注',
  );
  await expect(newer).toBeFocused();
});

test('a pending remark close explains non-cancellation and does not permit concurrent deletion', async ({
  page,
}) => {
  const state = await fixture(page);
  let release!: () => void;
  state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const dialog = await manage(page, 'second');
  await dialog.getByLabel('账号备注', { exact: true }).fill('保存中的备注');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect(dialog.locator('[data-delete]')).toBeDisabled();
  page.once('dialog', async (event) => {
    expect(event.message()).toContain('关闭不会撤销请求');
    await event.dismiss();
  });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  release();
  await expect(dialog.locator('.account-saved')).toHaveText('备注已保存');
  await expect(dialog.locator('[data-delete]')).toBeEnabled();
});

test('a mismatching saved read retains uncertainty and a failed recheck can retry without writing', async ({
  page,
}) => {
  const state = await fixture(page);
  state.dropResponse = true;
  state.savedLabel = '仍是另一个保存值';
  const dialog = await manage(page);
  const input = dialog.getByLabel('账号备注', { exact: true });
  await input.fill('未确认的请求备注');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  const check = dialog.getByRole('button', {
    name: '核对已保存备注',
    exact: true,
  });
  await expect(check).toBeVisible();
  state.failRead = true;
  await check.click();
  await expect(check).toBeEnabled();
  await expect(dialog.locator('[role=alert]')).toContainText(
    '保存结果尚未确认',
  );
  state.failRead = false;
  await check.click();
  await expect(dialog.locator('.account-saved')).toContainText(
    '仍是另一个保存值',
  );
  await expect(dialog.locator('[role=alert]')).toBeVisible();
  await expect(input).toHaveValue('未确认的请求备注');
  expect(state.writes).toHaveLength(1);
  expect(state.checks).toBe(2);
});

test('closing a pending read cancels it and cannot alter a newly opened account', async ({
  page,
}) => {
  const state = await fixture(page);
  state.dropResponse = true;
  const dialog = await manage(page);
  await dialog.getByLabel('账号备注', { exact: true }).fill('第一份备注');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect(dialog.locator('[data-check-remark]')).toBeVisible();
  let release!: () => void;
  state.readGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const aborted = page.waitForEvent(
    'requestfailed',
    (request) =>
      request.url().endsWith('/auth/connections/first') &&
      request.method() === 'GET',
  );
  await dialog.locator('[data-check-remark]').click();
  await expect.poll(() => state.checks).toBe(1);
  page.once('dialog', (event) => event.accept());
  await dialog.locator('[data-close-account]').click();
  await aborted;
  await manage(page, 'second');
  await dialog.getByLabel('账号备注', { exact: true }).fill('第二份草稿');
  release();
  await expect(dialog.locator('#account-title')).toHaveText('第二个账号');
  await expect(dialog.getByLabel('账号备注', { exact: true })).toHaveValue(
    '第二份草稿',
  );
  expect(state.writes).toHaveLength(1);
});

test('a concurrent account-directory refresh keeps a confirmed remark and another account deletion', async ({
  page,
}) => {
  const state = await fixture(page);
  let releaseSave!: () => void, releaseCatalog!: () => void;
  state.gate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  const dialog = await manage(page);
  await dialog.getByLabel('账号备注', { exact: true }).fill('保存后的备注');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  page.once('dialog', (event) => event.accept());
  await dialog.locator('[data-close-account]').click();
  await manage(page, 'second');
  await dialog.locator('[data-delete]').click();
  state.catalogGate = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });
  await page.locator('#account-delete-dialog [data-confirm]').click();
  await expect.poll(() => state.catalogs).toBe(2);
  releaseSave();
  await expect(page.locator('[data-auth-connection="first"]')).toContainText(
    '保存后的备注',
  );
  releaseCatalog();
  await expect(page.locator('[data-auth-connection="second"]')).toHaveCount(0);
  await expect(page.locator('[data-auth-connection="first"]')).toContainText(
    '保存后的备注',
  );
  expect(state.writes).toHaveLength(1);
});

test('a rejected replacement cannot erase earlier save uncertainty or a newer raw draft', async ({
  page,
}) => {
  const state = await fixture(page);
  state.dropResponse = true;
  const dialog = await manage(page);
  const input = dialog.locator('[name=label]');
  await input.fill('原始未确认备注');
  await dialog.locator('[type=submit]').click();
  await expect(dialog.locator('[data-check-remark]')).toBeVisible();
  state.rejectSave = true;
  await input.fill('被拒绝的新备注');
  await dialog.locator('[type=submit]').click();
  await expect(dialog.locator('[role=alert]')).toContainText(
    '保存结果尚未确认',
  );
  await input.fill('  ');
  await dialog.locator('[data-check-remark]').click();
  await expect(dialog.locator('.account-saved')).toContainText(
    '原始未确认备注',
  );
  await expect(input).toHaveValue('  ');
  expect(state.writes).toHaveLength(2);
  expect(state.checks).toBe(1);
});

for (const viewport of [
  { width: 320, height: 480 },
  { width: 650, height: 320 },
])
  test(`account progress and failure stay visible at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const state = await fixture(page);
    state.dropResponse = true;
    const dialog = await manage(page);
    await dialog.locator('[name=label]').fill('新的备注');
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await dialog.locator('[type=submit]').click();
    await expect(dialog.locator('.account-saved')).toContainText('保存中');
    await expectZoomControl(dialog.locator('.account-saved'));
    release();
    await expect(dialog.locator('[role=alert]')).toBeVisible();
    await expectZoomControl(dialog.locator('[role=alert]'));
  });

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'])
    zoomTest(
      `${language} ${theme} account save and recovery remain readable at native400percent`,
      async ({ page, zoom }) => {
        await page.emulateMedia({ colorScheme: theme });
        const state = await fixture(page, language);
        const dialog = await manage(page);
        expect(await zoom(4)).toBeCloseTo(4, 8);
        const input = dialog.locator('[name=label]');
        await input.fill('New remark');
        state.dropResponse = true;
        await dialog.locator('[type=submit]').click();
        const error = dialog.locator('[role=alert]');
        await expect(error).toBeVisible();
        await expectZoomControl(error);
        await dialog.locator('[data-check-remark]').click();
        await expect(dialog.locator('.account-saved')).toContainText(
          'New remark',
        );
        await expectZoomControl(dialog.locator('.account-saved'));
      },
    );
