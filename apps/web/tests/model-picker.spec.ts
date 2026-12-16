import {
  zoomTest,
  nativeZoomScreenshot,
  expectZoomControl,
} from './browser-zoom';
import { test, expect, type Page } from '@playwright/test';
import { assertAccessible } from './accessibility-check';

const profile = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const models = ['provider/current', 'provider/alternative', 'another/reasoner'];
async function fixture(page: Page, language = 'zh', decisionConfigured = true) {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  let llm = {
    enabled: true,
    autoRepair: false,
    activeProfileId: profile,
    profiles: [profile, other].map((id, i) => ({
      id,
      name: i ? '其他来源' : '模型网关',
      endpoint: 'https://models.example/v1',
      model: models[0],
      protocol: 'responses',
      timeoutSeconds: 300,
      contextTokens: 0,
      hasApiKey: false,
    })),
    routing: {
      advancedProfileId: profile,
      decisionProfileId: decisionConfigured ? profile : undefined,
      rules: [],
    },
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = { items: [] };
    if (path === '/api/settings') data = { language };
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      data = { sources: [], serverTime: new Date().toISOString() };
    if (path === '/api/settings/llm') data = { llm };
    if (path === '/api/settings/llm/models') data = { models };
    if (path === '/api/settings/llm/profiles') {
      const input = route.request().postDataJSON();
      llm = {
        ...llm,
        routing: input.routing,
        activeProfileId: input.generalProfileId,
      };
      data = { llm };
    }
    await route.fulfill({ json: data });
  });
}

for (const language of ['zh', 'en']) {
  test(`${language} model assignment drafts survive a cancelled language change`, async ({ page }) => {
    await fixture(page, language, false);
    let languageWrites = 0;
    await page.route('**/api/settings/language', async route => {
      languageWrites++;
      await route.fulfill({json:{language:route.request().postDataJSON().language}});
    });
    await page.goto('/#settings/llm');
    const model = page.locator('#llm-general-model');
    await expect(model).toHaveValue(models[0]);
    await model.fill('manual/retained-language-draft');
    await model.press('Escape');
    let confirmations = 0;
    page.on('dialog', async dialog => { confirmations++; await dialog.dismiss(); });
    await page.locator('#nav-language').selectOption(language === 'zh' ? 'en' : 'zh');
    await expect.poll(() => confirmations).toBe(1);
    await expect(model).toHaveValue('manual/retained-language-draft');
    expect(languageWrites).toBe(0);
  });

  test(`${language} model assignments align their fields and keep the primary save in view`, async ({
    page,
  }, info) => {
    await fixture(page, language, false);
    await page.goto('/#settings/llm');
    await expect(page.locator('#llm-general-model')).toHaveValue(models[0]);
    await expect(page.locator('#llm-general')).toHaveAccessibleName(
      language === 'en' ? /Provider/ : /选择来源/,
    );
    await expect(page.locator('#llm-decision-details')).not.toHaveAttribute(
      'open',
    );
    for (const width of [1512, 1590, 1700, 1817, 2048, 2560]) {
      await page.setViewportSize({ width, height: 1080 });
      const rows = await page
        .locator('.llm-purpose-grid > .llm-assignment')
        .evaluateAll((elements) =>
          elements.map((element) => {
            const fields = [
              ...element.querySelectorAll(
                '.llm-assignment-fields > .llm-field',
              ),
            ].map((field) => {
              const r = field.getBoundingClientRect();
              return { left: r.left, top: r.top, right: r.right };
            });
            return { fields, height: element.getBoundingClientRect().height };
          }),
        );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(
          Math.max(...row.fields.map((f) => f.top)) -
            Math.min(...row.fields.map((f) => f.top)),
        ).toBeLessThan(1);
        expect(row.height).toBeLessThan(260);
        row.fields.forEach((field, index) => {
          expect(
            Math.abs(field.left - rows[0]!.fields[index]!.left),
          ).toBeLessThan(1);
          expect(field.right).toBeLessThanOrEqual(width);
        });
      }
      const save = (await page.locator('.llm-save-bar button').boundingBox())!;
      expect(save.y + save.height).toBeLessThanOrEqual(1080);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      await page.screenshot({
        path: info.outputPath(`model-assignments-${language}-${width}.png`),
        fullPage: true,
      });
    }
  });
}

test('assignment actions preserve provider ownership, manual drafts and inheritance without saving', async ({
  page,
}) => {
  await fixture(page, 'zh', false);
  const refreshed: string[] = [],
    saved: string[] = [];
  await page.route('**/api/settings/llm/models', async (route) => {
    refreshed.push(route.request().postDataJSON().profileId);
    await route.fulfill({ json: { models } });
  });
  await page.route('**/api/settings/llm/profiles', async (route) => {
    saved.push(route.request().method());
    await route.fallback();
  });
  await page.goto('/#settings/llm');
  const input = page.locator('#llm-general-model');
  await expect(input).toHaveValue(models[0]);
  await page.locator('#llm-general').selectOption(other);
  await input.fill('manual/keep-this-draft');
  await input.press('Escape');
  await page.locator('#llm-general-reasoning').selectOption('high');
  const previous = refreshed.length;
  await page.locator('[data-refresh-role=general]').click();
  await expect.poll(() => refreshed.length).toBe(previous + 1);
  expect(refreshed.at(-1)).toBe(other);
  await expect(input).toHaveValue('manual/keep-this-draft');
  await expect(page.locator('#llm-general-reasoning')).toHaveValue('high');
  await page.locator('#llm-routing-advanced').selectOption('');
  await expect(page.locator('[data-refresh-role=advanced]')).toBeHidden();
  await expect(page.locator('[data-test-role=advanced]')).toBeHidden();
  await page.locator('#llm-routing-advanced').selectOption(other);
  await expect(page.locator('[data-refresh-role=advanced]')).toBeEnabled();
  await page.locator('#llm-decision-details summary').click();
  await expect(page.locator('[data-refresh-role=decision]')).toBeDisabled();
  await page.locator('#llm-routing-decision').selectOption(other);
  await expect(page.locator('[data-refresh-role=decision]')).toBeEnabled();
  expect(saved).toEqual([]);
});

test.describe('touch assignment actions', () => {
  test.use({ hasTouch: true });
  for (const width of [320, 768, 1512]) {
    test(`catalog refresh and verification remain tappable at ${width}px`, async ({
      page,
    }) => {
      await fixture(page, 'en', false);
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/#settings/llm');
      await expect(page.locator('#llm-general-model')).toHaveValue(models[0]);
      expect(
        await page.evaluate(() => matchMedia('(pointer: coarse)').matches),
      ).toBe(true);
      const refresh = page.locator('[data-refresh-role=general]');
      await refresh.tap();
      for (const selector of [
        '[data-refresh-role=general]',
        '[data-test-role=general]',
        '.llm-profile-actions button',
      ]) {
        const control = page.locator(selector).first();
        const rect = (await control.boundingBox())!;
        // Firefox's fractional document offset can round a 44px box down by 0.00003px.
        expect(
          await control.evaluate((el) => getComputedStyle(el).minHeight),
        ).toBe('44px');
        expect(rect.height).toBeGreaterThanOrEqual(43.99);
      }
      await expect(page.locator('#llm-general-model')).toHaveValue(models[0]);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
    });
  }
});

test('other settings do not load model catalogs and opening model settings retains a draft across tabs', async ({
  page,
}) => {
  await fixture(page);
  const requests: string[] = [];
  await page.route('**/api/settings/llm/models', async (route) => {
    requests.push(route.request().postDataJSON().profileId);
    await route.fulfill({ json: { models } });
  });
  await page.goto('/#settings/auth');
  await expect(page.locator('#llm-enabled')).toBeChecked();
  for (const section of ['language', 'repair', 'proxy', 'reports']) {
    await page.locator(`[data-settings-section="${section}"]`).click();
  }
  expect(requests).toEqual([]);
  await page.locator('[data-settings-section="llm"]').click();
  const input = page.locator('#llm-general-model');
  await expect(input).toHaveValue(models[0]);
  await input.click();
  await expect(
    page.locator('#llm-general-models').getByRole('option'),
  ).toHaveCount(3);
  await input.fill('manual/unsaved-selection');
  await input.press('Escape');
  const requested = requests.length;
  await page.locator('[data-settings-section="language"]').click();
  await page.locator('[data-settings-section="llm"]').click();
  await expect(input).toHaveValue('manual/unsaved-selection');
  expect(requests).toHaveLength(requested);
});

test('late settings data does not fetch catalogs after leaving the model page', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0,
    catalogs = 0;
  await page.route('**/api/settings/llm', async (route) => {
    reads++;
    await gate;
    await route.fallback();
  });
  await page.route('**/api/settings/llm/models', async (route) => {
    catalogs++;
    await route.fulfill({ json: { models } });
  });
  await page.goto('/#settings/llm');
  await expect.poll(() => reads).toBe(1);
  await page.locator('#nav-all').click();
  release();
  await expect(page.locator('#llm-enabled')).toBeChecked();
  expect(catalogs).toBe(0);
  await page.locator('#nav-settings').click();
  await expect(page.locator('#llm-general-model')).toHaveValue(models[0]);
  await expect.poll(() => catalogs).toBeGreaterThan(0);
});

test('navigation closes an open model catalog and returning keeps its draft without reopening the popup', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#settings/llm');
  const input = page.locator('#llm-general-model');
  await expect(input).toHaveValue(models[0]);
  for (const destination of ['settings/auth', 'sources']) {
    await input.focus();
    await input.fill('manual/retained-navigation-draft');
    await expect(
      page.locator('.model-picker-panel:popover-open'),
    ).toBeVisible();
    await page.evaluate((hash) => {
      location.hash = hash;
    }, destination);
    await expect(
      page.locator(
        destination === 'sources' ? '#collection-view' : '#settings-auth',
      ),
    ).toBeVisible();
    await expect(page.locator('.model-picker-panel:popover-open')).toHaveCount(
      0,
    );
    await page.evaluate(() => {
      location.hash = 'settings/llm';
    });
    await expect(input).toBeVisible();
    await expect(input).toHaveValue('manual/retained-navigation-draft');
    await expect(page.locator('.model-picker-panel:popover-open')).toHaveCount(
      0,
    );
  }
});

test('prefilled model pickers browse all choices, filter only new input and retain manual IDs', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#settings/llm');
  for (const role of ['general', 'advanced', 'decision']) {
    const input = page.locator(`#llm-${role}-model`);
    const list = page.locator(`#llm-${role}-models`);
    await expect(input).toHaveValue(models[0]);
    await input.click();
    await expect(list.getByRole('option')).toHaveText(models);
    await expect(
      list.getByRole('option', { name: models[0], exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    await list.getByRole('option', { name: models[1], exact: true }).click();
    await expect(input).toHaveValue(models[1]);
    await expect(input).toHaveAttribute('aria-expanded', 'false');
    await expect(input).toBeFocused();
    await input.click();
    await expect(list.getByRole('option')).toHaveCount(3);
    await input.fill('reasoner');
    await expect(list.getByRole('option')).toHaveText([models[2]]);
    await input.press('ArrowDown');
    await input.press('Enter');
    await expect(input).toHaveValue(models[2]);
    await input.fill('manual/private-model');
    await expect(list.getByRole('option')).toHaveCount(0);
    await expect(list.locator('..')).toContainText('没有匹配的模型');
    await input.press('Escape');
    await expect(input).toHaveValue('manual/private-model');
    await input.click();
    await expect(list.getByRole('option')).toHaveCount(3);
    await input.press('Tab');
    await expect(input).toHaveAttribute('aria-expanded', 'false');
  }
  const saved = page.waitForRequest((r) =>
    r.url().endsWith('/api/settings/llm/profiles'),
  );
  await page.getByRole('button', { name: '保存模型分配' }).click();
  expect((await saved).postDataJSON().routing).toMatchObject({
    generalModel: 'manual/private-model',
    advancedModel: 'manual/private-model',
    decisionModel: 'manual/private-model',
  });
  await page.reload();
  await expect(page.locator('#llm-general-model')).toHaveValue(
    'manual/private-model',
  );
  await page.locator('#llm-general-model').focus();
  await expect(
    page.locator('#llm-general-models').getByRole('option'),
  ).toHaveCount(3);
});

test('catalog loading, failure and stale responses keep drafts and provider ownership', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/settings/llm/models', async (route) => {
    if (route.request().postDataJSON().profileId === profile) {
      await gate;
      await route.fulfill({ json: { models: ['stale/model'] } });
    } else await route.fulfill({ json: { models: ['new/model'] } });
  });
  await page.goto('/#settings/llm');
  const input = page.locator('#llm-general-model');
  await input.click();
  await expect(page.locator('.model-picker-panel:popover-open')).toContainText(
    '正在获取',
  );
  await input.fill('retained/manual');
  await page.locator('#llm-general-reasoning').selectOption('high');
  await page.locator('#llm-general').selectOption(other);
  release();
  await input.click();
  await expect(
    page.locator('#llm-general-models').getByRole('option'),
  ).toHaveText(['new/model']);
  await input.fill('retained/manual');
  await page.route('**/api/settings/llm/models', (route) =>
    route.fulfill({ status: 503, json: { error: 'MODELS_UNAVAILABLE' } }),
  );
  await page.locator('[data-refresh-role=general]').click();
  await input.click();
  await expect(page.locator('.model-picker-panel:popover-open')).toContainText(
    '列表获取失败',
  );
  await expect(input).toHaveValue('retained/manual');
  await expect(page.locator('#llm-general-reasoning')).toHaveValue('high');
  await page.route('**/api/settings/llm/models', (route) =>
    route.fulfill({ json: { models: [] } }),
  );
  await page.locator('[data-refresh-role=general]').click();
  await input.click();
  await expect(page.locator('.model-picker-panel:popover-open')).toContainText(
    '来源未提供模型列表',
  );
  await expect(input).toHaveValue('retained/manual');
});

test('model popovers stay inside the viewport across widths, short heights and themes', async ({
  page,
}, info) => {
  await fixture(page);
  const catalog = [
    ...models,
    ...Array.from({ length: 49 }, (_, i) => `provider/model-${i}`),
  ];
  await page.route('**/api/settings/llm/models', (route) =>
    route.fulfill({ json: { models: catalog } }),
  );
  await page.goto('/#settings/llm');
  for (const theme of ['light', 'dark']) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [620, 480],
      [768, 1024],
      [1024, 568],
      [1280, 720],
      [1440, 900],
      [1817, 850],
      [1920, 1080],
      [2560, 1440],
      [3840, 2160],
    ]) {
      await page.setViewportSize({ width, height });
      const input = page.locator('#llm-general-model');
      await input.click();
      const popup = page.locator('.model-picker-panel:popover-open');
      await expect(popup.getByRole('option')).toHaveCount(52);
      await input.press('ArrowUp');
      await expect(popup.getByRole('option').last()).toBeInViewport();
      const box = (await popup.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y + box.height).toBeLessThanOrEqual(height);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      await page.screenshot({
        path: info.outputPath(`picker-${width}-${theme}.png`),
        fullPage: true,
      });
      await input.press('Escape');
    }
  }
});

test('model catalog supports keyboard browsing, dismissal and accessible names', async ({
  page,
}, info) => {
  await fixture(page);
  await page.goto('/#settings/llm');
  const input = page.locator('#llm-general-model');
  for (const theme of ['light', 'dark']) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await input.focus();
    await input.press('ArrowUp');
    await expect(input).toHaveAttribute(
      'aria-activedescendant',
      'llm-general-models-2',
    );
    await input.press('Enter');
    await expect(input).toHaveValue(models[2]);
    await input.click();
    await assertAccessible(page, info, `model-picker-${theme}`);
    await page.locator('[data-model-browse]').first().click();
    await expect(input).toHaveAttribute('aria-expanded', 'false');
    await page.locator('[data-model-browse]').first().click();
    await expect(
      page.locator('#llm-general-models').getByRole('option'),
    ).toHaveCount(3);
    await page.getByRole('heading', { name: '模型分配', exact: true }).click();
    await expect(input).toHaveAttribute('aria-expanded', 'false');
  }
});

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(`${language} ${theme} native model zoom`, () => {
      zoomTest.use({ colorScheme: theme });
      zoomTest(
        'native model settings zoom keeps chosen models and keyboard choices reachable',
        async ({ page, zoom }, info) => {
          await page.addInitScript(
            (lang) => localStorage.setItem('ui_language', lang),
            language,
          );
          await fixture(page, language);
          await page.goto('/#settings/llm');
          const input = page.locator('#llm-general-model');
          await expect(input).toHaveValue(models[0]);
          await input.focus();
          for (const factor of [2, 4, 1]) {
            expect(await zoom(factor)).toBeCloseTo(factor, 6);
            await nativeZoomScreenshot(
              page,
              info.outputPath(`models-zoom-before-${factor}.png`),
            );
            await expectZoomControl(input);
            const chosen =
              factor === 2
                ? models[1]!
                : factor === 4
                  ? models[2]!
                  : models[0]!;
            await input.fill(chosen);
            const option = page
              .locator('#llm-general-models')
              .getByRole('option');
            await expect(option).toHaveText([chosen]);
            await expect
              .poll(() =>
                option.evaluate((el) => {
                  const r = el.getBoundingClientRect();
                  const top =
                    document
                      .querySelector('.platform-mobile-navigation')
                      ?.getBoundingClientRect().bottom ?? 0;
                  return (
                    r.top >= top &&
                    r.bottom <= innerHeight &&
                    r.left >= 0 &&
                    r.right <= innerWidth
                  );
                }),
              )
              .toBe(true);
            await input.press('ArrowDown');
            await input.press('Enter');
            await expect(input).toHaveValue(chosen);
            await expect(input).toBeFocused();
            expect(
              await page.evaluate(() => document.documentElement.scrollWidth),
            ).toBe(await page.evaluate(() => innerWidth));
            await nativeZoomScreenshot(
              page,
              info.outputPath(`models-zoom-${factor}.png`),
            );
          }
        },
      );
    });

test('an owner can recover a model connection by detaching its adapter without calling a model', async ({
  page,
}) => {
  await fixture(page);
  const llm = {
    enabled: true,
    autoRepair: false,
    activeProfileId: profile,
    profiles: [
      {
        id: profile,
        name: 'Fixture',
        endpoint: 'https://fixture.example/api',
        hasApiKey: true,
        model: 'fixture',
        protocol: 'chat-completions',
        adapterKey: 'trial',
        timeoutSeconds: 300,
        contextTokens: 0,
      },
    ],
    adapters: [{ key: 'trial', name: 'Trial adapter', revision: 'test' }],
  };
  await page.route('**/api/settings/llm', (route) =>
    route.fulfill({ json: { llm } }),
  );
  let tests = 0;
  await page.route('**/api/settings/llm/test', (route) => {
    tests++;
    return route.abort();
  });
  let saved: unknown;
  await page.route('**/api/settings/llm/profiles', (route) => {
    saved = route.request().postDataJSON();
    return route.fulfill({
      json: {
        llm: { ...llm, profiles: [{ ...llm.profiles[0], adapterKey: null }] },
        savedProfileId: profile,
      },
    });
  });
  await page.goto('/#settings/llm');
  await page.locator('[data-llm-edit="' + profile + '"]').click();
  const adapter = page.locator('#llm-adapter');
  await expect(adapter).toHaveValue('trial');
  await adapter.selectOption('');
  await page.locator('#llm-save').click();
  await expect(page.locator('#llm-form')).toBeHidden();
  expect(saved).toMatchObject({
    action: 'save',
    id: profile,
    adapterKey: null,
  });
  expect(saved).not.toHaveProperty('apiKey');
  expect(tests).toBe(0);
});
