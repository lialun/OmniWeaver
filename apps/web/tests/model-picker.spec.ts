import { test, expect, type Page } from '@playwright/test';
import { assertAccessible } from './accessibility-check';

const profile = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const models = ['provider/current', 'provider/alternative', 'another/reasoner'];
async function fixture(page: Page) {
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
      decisionProfileId: profile,
      rules: [],
    },
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = { items: [] };
    if (path === '/api/settings') data = { language: 'zh' };
    if (path === '/api/overview')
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
