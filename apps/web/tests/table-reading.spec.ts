import { expect, test, type Page } from '@playwright/test';
import {
  zoomTest,
  expectZoomControl,
  nativeZoomScreenshot,
} from './browser-zoom';
import { auditAcrossThemes } from './accessibility-check';

async function fixture(page: Page, language = 'zh') {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  const state = {
    reads: [] as Array<{ table: string; query: string; offset: number }>,
    fail: false,
    writes: [] as unknown[],
    values: {} as Record<string, unknown>,
    gate: undefined as Promise<void> | undefined,
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url()),
      path = url.pathname;
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      json = { sources: [], serverTime: '2026-12-04T00:00:00Z' };
    if (path === '/api/settings') json = { language };
    if (path === '/api/tables')
      json = {
        items: ['alpha', 'beta'].map((id) => ({
          id,
          title: id,
          description: '',
          schema: { type: 'object' },
          revision: 1,
        })),
      };
    const rows = path.match(/^\/api\/tables\/(alpha|beta)\/rows$/);
    if (rows) {
      if (route.request().method() === 'PUT') {
        const row = route.request().postDataJSON();
        state.writes.push(row);
        state.values[row.key] = row.value;
        return route.fulfill({ json: { row: { ...row, version: '2' } } });
      }
      const query = url.searchParams.get('query') ?? '',
        offset = Number(url.searchParams.get('offset'));
      state.reads.push({ table: rows[1], query, offset });
      await state.gate;
      if (state.fail)
        return route.fulfill({
          status: 503,
          json: { message: '暂时无法读取记录' },
        });
      json = {
        items: Array.from({ length: 2 }, (_, i) => ({
          key: rows[1] + '-' + (offset + i + 1),
          value: state.values[rows[1] + '-' + (offset + i + 1)] ?? {
            title: query + '内容' + (offset + i + 1),
          },
          version: '1',
        })),
        nextOffset: offset < 4 ? offset + 2 : null,
      };
    }
    await route.fulfill({ json });
  });
  await page.goto('/#tasks');
  await page.locator('.task-resource-menu > summary').click();
  await page
    .getByRole('button', { name: /^(数据表|Data tables)$/, exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-table-select]').selectOption('alpha');
  await expect(dialog.locator('.task-table-record')).toHaveCount(2);
  return { state, dialog };
}

for (const language of ['zh', 'en'])
  for (const width of [390, 1440]) {
    test(`${language} table pages return through the submitted query and keep newer search input at ${width}`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      const { state, dialog } = await fixture(page, language);
      await dialog.locator('[data-query]').fill('已提交');
      await dialog.locator('[data-search]').click();
      await expect(dialog.locator('[data-rows]')).toContainText('alpha-1');
      await expect.poll(() => state.reads.at(-1)?.query).toBe('已提交');
      await dialog.locator('[data-query]').fill('尚未提交');
      await dialog.locator('[data-next]').click();
      await expect(dialog.locator('[data-rows]')).toContainText('alpha-3');
      expect(state.reads.at(-1)).toEqual({
        table: 'alpha',
        query: '已提交',
        offset: 2,
      });
      await expect(
        dialog.locator('.task-table-record > summary').first(),
      ).toBeFocused();
      await dialog.locator('[data-prev]').click();
      await expect(dialog.locator('[data-rows]')).toContainText('alpha-1');
      expect(state.reads.at(-1)).toEqual({
        table: 'alpha',
        query: '已提交',
        offset: 0,
      });
      await expect(dialog.locator('[data-query]')).toHaveValue('尚未提交');
      await dialog.locator('[data-next]').click();
      await expect(dialog.locator('[data-rows]')).toContainText('alpha-3');
      await dialog.locator('[data-next]').click();
      await expect(dialog.locator('[data-rows]')).toContainText('alpha-5');
      await expect(dialog.locator('[data-next]')).toBeHidden();
      await expect(dialog.locator('[data-prev]')).toBeVisible();
      await dialog.locator('[data-prev]').click();
      await expect(dialog.locator('[data-rows]')).toContainText('alpha-3');
      await expect(dialog.locator('[data-info]')).toContainText('3–4');
      if (language === 'zh' && width === 390) {
        await page.screenshot({ path: info.outputPath('table-page-390.png') });
        await auditAcrossThemes(page, info, 'table-pagination');
      }
    });
  }

test('a failed next page keeps readable expanded rows and retries only that page', async ({
  page,
}, info) => {
  const { state, dialog } = await fixture(page);
  await dialog.locator('.task-table-record > summary').first().click();
  state.fail = true;
  await dialog.locator('[data-next]').click();
  await expect(dialog.locator('[data-row-retry]')).toBeVisible();
  await expect(dialog.locator('[data-rows]')).toContainText('alpha-1');
  await expect(dialog.locator('.task-table-record').first()).toHaveAttribute(
    'open',
  );
  await expect(dialog.locator('[data-info]')).toContainText('1–2');
  await auditAcrossThemes(page, info, 'table-page-error');
  state.fail = false;
  await dialog.locator('[data-row-retry]').click();
  await expect(dialog.locator('[data-rows]')).toContainText('alpha-3');
  await expect(dialog.locator('[data-row-retry]')).toBeHidden();
  expect(state.reads.map((r) => r.offset)).toEqual([0, 2, 2]);
});

test('a late page result cannot replace another table or its newer input focus', async ({
  page,
}) => {
  const { state, dialog } = await fixture(page);
  await dialog.locator('[data-query]').fill('旧表查询');
  let release!: () => void;
  state.gate = new Promise<void>((r) => {
    release = r;
  });
  await dialog.locator('[data-next]').click();
  await expect(dialog.locator('[data-rows]')).toHaveAttribute(
    'aria-busy',
    'true',
  );
  await expect(dialog.locator('[data-rows]')).toContainText('alpha-1');
  state.gate = undefined;
  await dialog.locator('[data-table-select]').selectOption('beta');
  await expect(dialog.locator('[data-rows]')).toContainText('beta-1');
  await expect(dialog.locator('[data-query]')).toHaveValue('');
  await dialog.locator('[data-query]').fill('新表草稿');
  await dialog.locator('[data-query]').focus();
  release();
  await expect(dialog.locator('[data-query]')).toBeFocused();
  await expect(dialog.locator('[data-rows]')).not.toContainText('alpha-');
  expect(state.reads.at(-1)).toEqual({ table: 'beta', query: '', offset: 0 });
});

test('opening row editing moves keyboard focus to the mounted editor and preserves a draft through page navigation', async ({
  page,
}) => {
  const { dialog } = await fixture(page);
  await dialog.locator('.task-table-record > summary').first().click();
  await dialog.locator('[data-edit-row]').first().click();
  await expect(
    dialog.getByLabel('稳定记录标识', { exact: true }),
  ).toBeFocused();
  await dialog.getByLabel('记录数据', { exact: true }).fill('{"draft":true}');
  await dialog.locator('[data-next]').click();
  await expect(dialog.locator('[data-rows]')).toContainText('alpha-3');
  await expect(dialog.getByLabel('记录数据', { exact: true })).toHaveValue(
    '{"draft":true}',
  );
});

test('saving an edited row refreshes the current page without applying an unsent search draft', async ({
  page,
}) => {
  const { state, dialog } = await fixture(page);
  await dialog.locator('[data-next]').click();
  await expect(dialog.locator('[data-rows]')).toContainText('alpha-3');
  await dialog.locator('.task-table-record > summary').first().click();
  await dialog.locator('[data-edit-row]').first().click();
  await dialog
    .getByLabel('记录数据', { exact: true })
    .fill('{"title":"已保存的新内容"}');
  await dialog.locator('[data-query]').fill('还未查询');
  await dialog.getByRole('button', { name: '保存记录', exact: true }).click();
  await expect(dialog.locator('[data-error]')).toHaveText('记录已保存');
  await expect(dialog.locator('[data-info]')).toContainText('3–4');
  await expect(dialog.locator('[data-query]')).toHaveValue('还未查询');
  expect(state.reads.at(-1)).toEqual({ table: 'alpha', query: '', offset: 2 });
  expect(state.writes).toEqual([
    { key: 'alpha-3', value: { title: '已保存的新内容' } },
  ]);
  await dialog.locator('.task-table-record > summary').first().click();
  await expect(dialog.locator('[data-rows]')).toContainText('已保存的新内容');
});

test('a late page response preserves newer search focus and its unsent text', async ({
  page,
}) => {
  const { state, dialog } = await fixture(page);
  let release!: () => void;
  state.gate = new Promise<void>((r) => {
    release = r;
  });
  await dialog.locator('[data-next]').click();
  await expect(dialog.locator('[data-rows]')).toHaveAttribute(
    'aria-busy',
    'true',
  );
  await dialog.locator('[data-query]').fill('新的搜索草稿');
  await dialog.locator('[data-query]').focus();
  release();
  await expect(dialog.locator('[data-rows]')).toContainText('alpha-3');
  await expect(dialog.locator('[data-query]')).toBeFocused();
  await expect(dialog.locator('[data-query]')).toHaveValue('新的搜索草稿');
});

for (const language of ['zh', 'en']) {
  test(`${language} populated table navigation fits supported width transitions and short screens`, async ({
    page,
  }, info) => {
    test.setTimeout(40000);
    const { dialog } = await fixture(page, language);
    await dialog.locator('[data-next]').click();
    await expect(dialog.locator('[data-info]')).toContainText('3–4');
    for (const width of [
      320, 390, 568, 599, 600, 601, 650, 651, 768, 900, 901, 1024, 1280, 1440, 1920, 2560,
      3840,
    ]) {
      await page.setViewportSize({ width, height: width < 768 ? 320 : 900 });
      for (const selector of ['[data-query]', '[data-prev]', '[data-next]']) {
        const control = dialog.locator(selector);
        await control.scrollIntoViewIfNeeded();
        const b = (await control.boundingBox())!;
        expect(b.x).toBeGreaterThanOrEqual(0);
        expect(b.x + b.width).toBeLessThanOrEqual(width + 1);
        expect(
          await control.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return el.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            );
          }),
        ).toBe(true);
      }
      expect(
        await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
    }
    await page.screenshot({
      path: info.outputPath(`table-width-${language}.png`),
    });
  });
}

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const) {
    zoomTest.describe(`${language} ${theme} native table browsing`, () => {
      zoomTest.use({ colorScheme: theme });
      zoomTest(
        'native zoom keeps table paging and the search draft usable',
        async ({ page, zoom }, info) => {
          const { dialog } = await fixture(page, language);
          const input = dialog.locator('[data-query]');
          await input.fill('尚未提交的查询');
          for (const factor of [2, 4, 1]) {
            await input.focus();
            expect(await zoom(factor)).toBeCloseTo(factor, 6);
            await expectZoomControl(input);
            await dialog.locator('[data-next]').click();
            await expect(dialog.locator('[data-info]')).toContainText('3–4');
            await expectZoomControl(
              dialog.locator('.task-table-record > summary').first(),
            );
            await dialog.locator('[data-prev]').click();
            await expect(dialog.locator('[data-info]')).toContainText('1–2');
            await expect(dialog.locator('[data-query]')).toHaveValue(
              '尚未提交的查询',
            );
            if (factor === 4)
              await nativeZoomScreenshot(
                page,
                info.outputPath('table-native-400.png'),
              );
          }
        },
      );
    });
  }
