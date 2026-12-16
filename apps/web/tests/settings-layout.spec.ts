import { expect, test, type Page, type Locator } from '@playwright/test';
import { openNavigation } from './navigation';
import { assertAccessible } from './accessibility-check';

async function fixture(page: Page, language: string, explicit = true) {
  const writes: string[] = [];
  await page.addInitScript((lang) => {
    if (localStorage.getItem('ui_language') === null)
      localStorage.setItem('ui_language', lang);
  }, language);
  await page.route('**/api/**', (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') writes.push(path);
    let json: unknown = { items: [] };
    if (path === '/api/overview' || path === '/api/sources/catalog')
      json = { sources: [], serverTime: '2026-12-04T00:00:00Z' };
    if (path === '/api/settings')
      json = {
        language,
        languageExplicit: explicit,
        proxy: {
          configured: false,
          url: null,
          source: null,
          hasCredentials: false,
        },
        privateNetworkAllowlist: [],
        articleTranslation: { enabled: false, taskId: null },
      };
    if (path === '/api/settings/llm')
      json = { llm: { profiles: [], routing: { rules: [] } } };
    if (path === '/api/settings/language' && request.method() === 'PUT') {
      language = request.postDataJSON().language;
      explicit = true;
      json = { language, languageExplicit: explicit };
    }
    if (path === '/api/components') json = { components: [] };
    if (path === '/api/storage/overview') json = { sources: [], volume: null };
    if (path === '/api/storage/retention')
      json = {
        days: 0,
        defaultDays: 0,
        effectiveDays: 0,
        revision: 1,
        lastDeleted: 0,
      };
    return route.fulfill({ json });
  });
  return writes;
}

for (const language of ['zh', 'en']) {
  test(`${language} cancelling a language change preserves another settings draft without a write`, async ({
    page,
  }) => {
    const writes = await fixture(page, language);
    await page.goto('/#settings/proxy');
    const proxy = page.locator('#proxy-input');
    await expect(proxy).toBeEnabled();
    await proxy.fill('https://proxy.fixture.example:8080');
    let confirmations = 0;
    page.on('dialog', async (dialog) => {
      expect(dialog.type()).toBe('confirm');
      confirmations++;
      await dialog.dismiss();
    });
    await page
      .locator('#nav-language')
      .selectOption(language === 'zh' ? 'en' : 'zh');
    await expect.poll(() => confirmations).toBe(1);
    await expect(proxy).toHaveValue('https://proxy.fixture.example:8080');
    await expect(page.locator('#nav-language')).toHaveValue(language);
    expect(writes).toEqual([]);
  });

  for (const surface of [
    'chat',
    'provider',
    'discovery',
    'retention',
  ] as const) {
    test(`${language} language change retains the ${surface} draft when cancelled`, async ({
      page,
    }) => {
      const writes = await fixture(page, language);
      await page.goto(
        '/#' +
          {
            chat: 'chat',
            provider: 'settings/llm',
            discovery: 'research',
            retention: 'settings/storage',
          }[surface],
      );
      let field: Locator;
      if (surface === 'chat') field = page.locator('#chat-input');
      else if (surface === 'provider') {
        await expect(page.locator('#llm-add')).toBeEnabled();
        await page.locator('#llm-add').click();
        field = page.locator('#llm-key');
      } else if (surface === 'discovery') {
        await page.locator('[data-research-action="quick"]').click();
        field = page.locator('[data-research-quick] textarea');
      } else {
        await page.locator('#retention-mode').selectOption('days');
        field = page.locator('#retention-days');
      }
      const draft = surface === 'retention' ? '17' : 'fixture-only-draft';
      await field.fill(draft);
      let confirmations = 0;
      page.on('dialog', async (dialog) => {
        confirmations++;
        await dialog.dismiss();
      });
      await page
        .locator('#nav-language')
        .selectOption(language === 'zh' ? 'en' : 'zh');
      await expect.poll(() => confirmations).toBe(1);
      await expect(field).toHaveValue(draft);
      expect(writes).toEqual([]);
      if (surface === 'provider')
        expect(
          await page.evaluate(() =>
            JSON.stringify({ ...localStorage, ...sessionStorage }),
          ),
        ).not.toContain(draft);
    });
  }

  test(`${language} confirmed language discard reloads exactly once and retains the route`, async ({
    page,
  }) => {
    const writes = await fixture(page, language);
    await page.goto('/#settings/proxy');
    const field = page.locator('#proxy-input');
    await expect(field).toBeEnabled();
    await field.fill('https://proxy.fixture.example:8080');
    let confirmations = 0;
    page.on('dialog', async (dialog) => {
      confirmations++;
      await dialog.accept();
    });
    const target = language === 'zh' ? 'en' : 'zh';
    await page.locator('#nav-language').selectOption(target);
    await expect(page.locator('html')).toHaveAttribute(
      'lang',
      target === 'zh' ? 'zh-CN' : 'en',
    );
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue('');
    await expect(page).toHaveURL(/#settings\/proxy$/);
    expect(confirmations).toBe(1);
    expect(writes).toEqual(['/api/settings/language']);
  });

  test(`${language} saving the current language leaves other settings drafts intact`, async ({
    page,
  }) => {
    const writes = await fixture(page, language);
    await page.goto('/#settings/proxy');
    const proxy = page.locator('#proxy-input');
    await expect(proxy).toBeEnabled();
    await proxy.fill('https://proxy.fixture.example:8080');
    await page.locator('[data-settings-section="language"]').click();
    await page.locator('#language-form [type=submit]').click();
    await expect(page.locator('#language-note')).toBeVisible();
    await page.locator('[data-settings-section="proxy"]').click();
    await expect(proxy).toHaveValue('https://proxy.fixture.example:8080');
    expect(writes).toEqual(['/api/settings/language']);
  });
}

test('new input while a language write is pending defers the reload and locks duplicate language actions', async ({
  page,
}) => {
  const writes = await fixture(page, 'zh');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  await page.route('**/api/settings/language', async (route) => {
    requests++;
    await gate;
    await route.fallback();
  });
  await page.goto('/#settings/proxy');
  const proxy = page.locator('#proxy-input');
  await expect(proxy).toBeEnabled();
  await page.locator('#nav-language').selectOption('en');
  await expect.poll(() => requests).toBe(1);
  await expect(page.locator('#nav-language')).toBeDisabled();
  await expect(page.locator('#default-language')).toBeDisabled();
  await proxy.fill('https://newer-draft.fixture.example:8080');
  const response = page.waitForResponse('**/api/settings/language');
  release();
  await (await response).finished();
  await expect(page.locator('#nav-language')).toBeEnabled();
  await expect(proxy).toHaveValue('https://newer-draft.fixture.example:8080');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(page.locator('#toast')).toContainText('当前操作仍保留');
  expect(writes).toEqual(['/api/settings/language']);
  page.on('dialog', (dialog) => dialog.accept());
  await page.locator('[data-settings-section="language"]').click();
  await page.locator('#language-form [type=submit]').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  expect(requests).toBe(2);
});

for (const ack of [{}, { language: 'unsupported' }, { language: 'en' }, null]) {
  test(`unconfirmed language acknowledgement preserves drafts and can be checked without another write: ${JSON.stringify(ack)}`, async ({
    page,
  }) => {
    await fixture(page, 'zh');
    let requests = 0;
    await page.route('**/api/settings/language', async (route) => {
      requests++;
      await route.fulfill({ json: ack });
    });
    await page.goto('/#settings/proxy');
    const proxy = page.locator('#proxy-input');
    await expect(proxy).toBeEnabled();
    await proxy.fill('https://proxy.fixture.example:8080');
    page.on('dialog', (dialog) => dialog.accept());
    await page.locator('#nav-language').selectOption('en');
    await expect(page.locator('#toast')).toContainText('未能确认语言更新');
    await expect(proxy).toHaveValue('https://proxy.fixture.example:8080');
    await page.locator('[data-settings-section="language"]').click();
    await expect(page.locator('#language-note')).toContainText('未能确认');
    let observed = 'zh';
    await page.route('**/api/settings', (route) =>
      route.fulfill({ json: { language: observed, languageExplicit: true } }),
    );
    await page.locator('#check-language').click();
    await expect(page.locator('#check-language')).toBeEnabled();
    await expect(page.locator('#language-note')).toContainText('未能确认');
    observed = 'en';
    await page.locator('#check-language').click();
    await expect(page.locator('#check-language')).toBeHidden();
    await expect(page.locator('#language-note')).toContainText('刷新后应用');
    await page.locator('[data-settings-section="proxy"]').click();
    await expect(proxy).toHaveValue('https://proxy.fixture.example:8080');
    expect(requests).toBe(1);
  });
}

for (const language of ['zh', 'en']) {
  test(`${language} compact navigation cancels language discard while retaining the editor`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    const writes = await fixture(page, language);
    await page.goto('/#settings/proxy');
    const proxy = page.locator('#proxy-input');
    await expect(proxy).toBeEnabled();
    await proxy.fill('https://mobile-draft.fixture.example:8080');
    await openNavigation(page);
    let confirmations = 0;
    page.on('dialog', async (dialog) => {
      confirmations++;
      await dialog.dismiss();
    });
    await page
      .locator('#nav-language')
      .selectOption(language === 'zh' ? 'en' : 'zh');
    await expect.poll(() => confirmations).toBe(1);
    await page.keyboard.press('Escape');
    await expect(proxy).toHaveValue(
      'https://mobile-draft.fixture.example:8080',
    );
    expect(writes).toEqual([]);
  });

  for (const theme of ['light', 'dark'] as const)
    test.describe(`${language} ${theme} touch language recovery`, () => {
      test.use({ hasTouch: true });
      test(`${language} ${theme} failed language save exposes readable recovery at 320x400`, async ({
        page,
      }, info) => {
        await page.setViewportSize({ width: 320, height: 400 });
        await page.emulateMedia({ colorScheme: theme });
        await fixture(page, language);
        await page.route('**/api/settings/language', (route) =>
          route.abort('failed'),
        );
        await page.goto('/#settings/language');
        const target = language === 'zh' ? 'en' : 'zh';
        await page.locator('#default-language').selectOption(target);
        await page.locator('#language-form [type=submit]').tap();
        const check = page.locator('#check-language');
        await expect(check).toBeEnabled();
        await expect(check).toBeFocused();
        await expect(page.locator('#default-language')).toHaveValue(target);
        const note = (await page.locator('#language-note').boundingBox())!;
        const action = (await check.boundingBox())!;
        expect(action.height).toBeGreaterThanOrEqual(43.99);
        expect(note.y).toBeGreaterThanOrEqual(56);
        expect(action.y + action.height).toBeLessThanOrEqual(400);
        expect(
          await check.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return [4, r.height / 2, r.height - 4].every((y) =>
              el.contains(
                document.elementFromPoint(r.x + r.width / 2, r.y + y),
              ),
            );
          }),
        ).toBe(true);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(320);
        await assertAccessible(page, info, 'language-recovery');
        await page.screenshot({
          path: info.outputPath('language-recovery.png'),
        });
      });
    });
}

test('late authoritative language data defers reload while the user is composing', async ({
  page,
}) => {
  const writes = await fixture(page, 'zh');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  await page.route('**/api/settings', async (route) => {
    reads++;
    await gate;
    await route.fulfill({ json: { language: 'en', languageExplicit: true } });
  });
  await page.goto('/#chat');
  const composer = page.locator('#chat-input');
  await expect(composer).toBeEnabled();
  await composer.fill('保留正在输入的内容');
  await expect.poll(() => reads).toBeGreaterThan(0);
  const response = page.waitForResponse('**/api/settings');
  release();
  await (await response).finished();
  await expect(page.locator('#toast')).toContainText('当前操作仍保留');
  await expect(composer).toHaveValue('保留正在输入的内容');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(page.locator('#nav-language')).toHaveValue('en');
  expect(writes).toEqual([]);
});

test('an explicit language write owns older settings responses and does not reload an already matching interface', async ({
  page,
}) => {
  const writes = await fixture(page, 'zh');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let delayed = true,
    reads = 0;
  await page.route('**/api/settings', async (route) => {
    if (!delayed) return route.fallback();
    reads++;
    await gate;
    await route.fulfill({
      json: {
        language: 'en',
        languageExplicit: true,
        proxy: {
          configured: false,
          url: null,
          source: null,
          hasCredentials: false,
        },
        privateNetworkAllowlist: [],
        articleTranslation: { enabled: false, taskId: null },
      },
    });
  });
  await page.goto('/#settings/language');
  await expect.poll(() => reads).toBeGreaterThan(0);
  await page.locator('#language-form [type=submit]').click();
  await expect(page.locator('#language-note')).toContainText('已生效');
  expect(writes).toEqual(['/api/settings/language']);
  const response = page.waitForResponse('**/api/settings');
  delayed = false;
  release();
  await (await response).finished();
  await expect(page.locator('#settings-language #translation-form')).toHaveCount(0);
  await expect(page.locator('#default-language')).toHaveValue('zh');
  await expect(page.locator('#nav-language')).toHaveValue('zh');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(page.locator('#language-note')).toContainText('已生效');
});

test('saving the implicit default language records an explicit preference and a same-value read alone does not confirm that write', async ({
  page,
}) => {
  await fixture(page, 'zh', false);
  let requests = 0;
  await page.route('**/api/settings/language', async (route) => {
    requests++;
    if (requests === 1) return route.fulfill({ json: { language: 'zh' } });
    await route.fallback();
  });
  await page.goto('/#settings/proxy');
  const proxy = page.locator('#proxy-input');
  await expect(proxy).toBeEnabled();
  await proxy.fill('https://retained-default.fixture.example:8080');
  await page.locator('[data-settings-section="language"]').click();
  const save = page.locator('#language-form [type=submit]');
  await save.click();
  await expect(page.locator('#check-language')).toBeVisible();
  await page.locator('#check-language').click();
  await expect(page.locator('#check-language')).toBeEnabled();
  await expect(page.locator('#language-note')).toContainText('未能确认');
  expect(requests).toBe(1);
  await save.click();
  await expect(page.locator('#check-language')).toBeHidden();
  await expect(page.locator('#language-note')).toContainText('已生效');
  await save.click();
  await expect.poll(() => requests).toBe(3);
  await expect(save).toBeEnabled();
  await page.locator('[data-settings-section="proxy"]').click();
  await expect(proxy).toHaveValue(
    'https://retained-default.fixture.example:8080',
  );
});

for (const width of [320, 1512]) {
  test(`resource dialogs return to their visible menu trigger at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const writes = await fixture(page, 'zh');
    await page.goto('/#tasks');
    const summary = page.locator('.task-resource-menu > summary');
    for (const action of [
      'data-task-tables',
      'data-task-components',
      'data-task-connections',
    ]) {
      for (const keyboard of [false, true]) {
        if (keyboard) await summary.press('Enter');
        else await summary.click();
        const button = page.locator(`[${action}]`);
        await expect(button).toBeVisible();
        if (keyboard) await button.press('Enter');
        else await button.click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toBeVisible();
        if (keyboard) await dialog.press('Escape');
        else await dialog.locator('[data-close]').click();
        await expect(dialog).toHaveCount(0);
        await expect(summary).toBeFocused();
        expect(
          await summary.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return element.contains(
              document.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2,
              ),
            );
          }),
        ).toBe(true);
      }
    }
    expect(writes).toEqual([]);
  });
}

for (const language of ['zh', 'en']) {
  for (const width of [320, 900, 901, 1512]) {
    test(`${language} settings and workflow chrome leave useful content space at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 900 });
      const writes = await fixture(page, language);
      const geometry: {
        section: string;
        headingInset: number;
        panelWidth: number;
        firstActionTop: number;
      }[] = [];
      for (const section of ['language', 'proxy', 'llm', 'repair', 'storage']) {
        await page.goto('/#settings/' + section);
        const panel = page.locator('#settings-' + section);
        const heading = panel.locator(':scope > .panel-title h2');
        await expect(heading).toBeVisible();
        if (section === 'storage')
          await expect(panel.locator('#storage-sources-title')).toBeVisible();
        if (section === 'language')
          await expect(panel.locator('#default-language')).toBeEnabled();
        if (section === 'proxy')
          await expect(panel.locator('#proxy-input')).toBeEnabled();
        if (section === 'llm')
          await expect(panel.locator('#llm-add')).toBeEnabled();
        if (section === 'repair')
          await expect(
            panel.locator('#repair-form button[type=submit]'),
          ).toBeEnabled();
        const bounds = (await panel.boundingBox())!,
          title = (await heading.boundingBox())!;
        const nav = page.locator('.settings-nav');
        const navBounds = (await nav.boundingBox())!;
        geometry.push({
          section,
          headingInset: title.x - bounds.x,
          panelWidth: bounds.width,
          firstActionTop: navBounds.y,
        });
        // The panel should spend its width on fields instead of nested outer gutters.
        expect(title.x - bounds.x).toBeLessThanOrEqual(width <= 650 ? 24 : 36);
        const fields = await panel
          .locator('input:visible, select:visible, textarea:visible')
          .evaluateAll((elements) =>
            elements.map((element) => {
              const rect = element.getBoundingClientRect();
              return { left: rect.left, right: rect.right };
            }),
          );
        expect(
          fields.every(
            (field) =>
              field.left >= bounds.x &&
              field.right <= bounds.x + bounds.width + 1,
          ),
        ).toBe(true);
        if (width <= 900) {
          const chrome = (await page
            .locator('.platform-mobile-navigation')
            .boundingBox())!;
          expect(navBounds.y).toBeGreaterThanOrEqual(chrome.y + chrome.height);
          expect(navBounds.y).toBeLessThanOrEqual(
            chrome.y + chrome.height + 32,
          );
        } else
          await expect(
            page.locator('#settings-page > .page-heading h1'),
          ).toBeVisible();
        await expect(
          page.getByRole('heading', {
            level: 1,
            name: language === 'zh' ? '系统设置' : 'Settings',
            exact: true,
          }),
        ).toHaveCount(1);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
      }
      await page.screenshot({
        path: info.outputPath(`settings-spacing-${language}-${width}.png`),
      });
      await page.goto('/#tasks');
      const resources = page.locator('.task-resource-menu > summary');
      await expect(resources).toBeVisible();
      await expect(page.locator('[data-task-create]')).toHaveCount(0);
      if (width <= 900) {
        const chrome = (await page
          .locator('.platform-mobile-navigation')
          .boundingBox())!;
        expect((await resources.boundingBox())!.y).toBeLessThanOrEqual(
          chrome.y + chrome.height + 32,
        );
      }
      await expect(
        page.getByRole('heading', {
          level: 1,
          name: language === 'zh' ? '工作流' : 'Workflows',
          exact: true,
        }),
      ).toHaveCount(1);
      await page.locator('.task-resource-menu > summary').click();
      const tables = page.locator('[data-task-tables]');
      await tables.click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await page.getByRole('dialog').press('Escape');
      await expect(page.locator('.task-resource-menu > summary')).toBeFocused();
      await info.attach('settings-spacing', {
        body: JSON.stringify(geometry),
        contentType: 'application/json',
      });
      expect(writes).toEqual([]);
    });
  }

  test(`${language} settings input focus and draft survive the mobile heading breakpoint`, async ({
    page,
  }) => {
    const writes = await fixture(page, language);
    await page.setViewportSize({ width: 901, height: 900 });
    await page.goto('/#settings/proxy');
    const input = page.locator('#proxy-input');
    await expect(input).toBeEnabled();
    await input.fill('http://proxy.example:8080');
    await input.evaluate((field: HTMLInputElement) =>
      field.setSelectionRange(7, 12),
    );
    for (const width of [900, 320, 901]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(input).toBeFocused();
      await expect(input).toHaveValue('http://proxy.example:8080');
      expect(
        await input.evaluate((field: HTMLInputElement) => [
          field.selectionStart,
          field.selectionEnd,
        ]),
      ).toEqual([7, 12]);
      await expect
        .poll(() =>
          input.evaluate((field) => {
            const rect = field.getBoundingClientRect();
            return field.contains(
              document.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2,
              ),
            );
          }),
        )
        .toBe(true);
    }
    expect(writes).toEqual([]);
  });
}
