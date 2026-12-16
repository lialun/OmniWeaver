import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
import { zoomTest, expectZoomControl, nativeZoomScreenshot } from './browser-zoom';

const ids = { '归档甲': '00000000-0000-4000-8000-000000000081', '归档乙': '00000000-0000-4000-8000-000000000082' };
async function fixture(page: Page, language = 'zh') {
  await page.addInitScript(lang => localStorage.setItem('ui_language', lang), language);
  const state = {
    defaultDays: 0, revision: 1,
    days: Object.fromEntries(Object.values(ids).map(id => [id, null])) as Record<string, number | null>,
    previews: [] as Array<{ sourceId?: string; days: number | null }>,
    saves: [] as string[], dialogs: [] as string[],
    failPreview: false, failSave: false,
    hiddenSource: '',
    dropSave: undefined as 'before' | 'after' | undefined,
    malformedSave: false,
    failPolicyReads: false,
    policyReads: [] as Array<string | null>,
    policyGate: undefined as Promise<void> | undefined,
    gatedSource: '',
    previewGate: undefined as Promise<void> | undefined,
    saveGate: undefined as Promise<void> | undefined,
  };
  const tokens = new Map<string, { sourceId?: string; days: number | null }>();
  const at = '2026-12-04T00:00:00Z';
  const settings = (id?: string | null) => ({ days: id ? state.days[id] : state.defaultDays, defaultDays: state.defaultDays, effectiveDays: (id ? state.days[id] : state.defaultDays) ?? state.defaultDays, revision: state.revision, lastRunAt: null, lastDeleted: 0, pendingMediaCount: 0 });
  page.on('dialog', async dialog => { state.dialogs.push(dialog.type()); await dialog.dismiss(); });
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog')) json = { sources: [], serverTime: at };
    if (path === '/api/settings') json = { language };
    if (path === '/api/auth/sites') json = { items: [{ key: 'archive', name: '归档站', methods: [], accounts: [], canLogin: false }] };
    if (path === '/api/storage/status') json = { volume: null };
    if (path === '/api/storage/overview') json = { volume: null, sources: Object.entries(ids).filter(([, id]) => id !== state.hiddenSource).map(([name, id]) => ({ id, name, retentionDays: state.days[id], itemCount: 12, storage: { dataBytes: 2048, mediaBytes: 1024, measuredAt: at } })) };
    if (path.startsWith('/api/storage/sources/')) json = { storage: { dataBytes: 2048, mediaBytes: 1024, measuredAt: at }, files: [] };
    if (path === '/api/storage/retention/preview') {
      const input = request.postDataJSON();
      state.previews.push(input);
      const token = 'review-' + state.previews.length;
      await state.previewGate;
      if (state.failPreview) { state.failPreview = false; return route.fulfill({ status: 503, json: { message: '暂时无法计算影响，请重试。' } }); }
      tokens.set(token, input);
      json = { token, effectiveDays: input.days ?? state.defaultDays, sourceCount: input.sourceId ? 1 : 2, itemCount: (input.days ?? state.defaultDays) > 0 ? 3 : 0, protectedCount: 2, mediaBytes: 1024 };
    }
    if (path === '/api/storage/retention') {
      if (request.method() === 'PUT') {
        const { token } = request.postDataJSON(); state.saves.push(token);
        await state.saveGate;
        if (state.dropSave === 'before') { state.dropSave = undefined; return route.abort('failed'); }
        if (state.failSave) { state.failSave = false; return route.fulfill({ status: 409, json: { error: 'STORAGE_PREVIEW_CHANGED', message: 'STORAGE_PREVIEW_CHANGED' } }); }
        const input = tokens.get(token)!;
        if (input.sourceId) state.days[input.sourceId] = input.days;
        else state.defaultDays = input.days!;
        state.revision++; json = settings(input.sourceId);
        if (state.dropSave === 'after') { state.dropSave = undefined; return route.abort('failed'); }
        if (state.malformedSave) { state.malformedSave = false; json = { ok: true }; }
      } else {
        const sourceId = url.searchParams.get('sourceId');
        state.policyReads.push(sourceId);
        json = settings(sourceId);
        if (state.saves.length && (!state.gatedSource || state.gatedSource === (sourceId ?? ''))) await state.policyGate;
        if (state.failPolicyReads) return route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } });
      }
    }
    await route.fulfill({ json });
  });
  await page.goto('/#settings/storage');
  await expect(page.locator('#retention-mode')).toBeEnabled();
  return state;
}
async function openSource(page: Page, name: keyof typeof ids) {
  await page.locator(`[data-storage-source="${ids[name]}"]`).click();
  await expect(page.locator('#retention-mode')).toBeEnabled();
}
async function preview(page: Page) {
  await page.getByRole('button', { name: /^(预览变更|Preview change)$/ }).click();
  await expect(page.locator('#retention-confirm')).toBeVisible();
}

for (const language of ['zh', 'en']) for (const width of [390, 1512]) {
  test(`${language} source retention uses explicit preview and confirmation without editing from the overview at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const state = await fixture(page, language);
    await expect(page.locator('[data-storage-retention]')).toHaveCount(0);
    await openSource(page, '归档甲');
    const mode = page.locator('#retention-mode');
    await expect(mode).toHaveValue('inherit');
    await mode.selectOption('days');
    await page.locator('#retention-days').fill('37');
    expect(state.previews).toEqual([]); expect(state.saves).toEqual([]);
    await preview(page);
    expect(state.previews).toEqual([{ sourceId: ids['归档甲'], days: 37 }]);
    await expect(page.locator('.storage-policy-confirm')).toContainText(language === 'zh' ? '1 个来源' : '1 sources');
    await expect(page.locator('.storage-policy-confirm')).toContainText(language === 'zh' ? '永久删除' : 'permanently deleted');
    await page.screenshot({ path: info.outputPath(`source-retention-${language}-${width}.png`) });
    if (language === 'zh' && width === 390) await auditAcrossThemes(page, info, 'source-retention-review');
    await page.locator('#retention-cancel').click();
    await expect(mode).toHaveValue('inherit'); await expect(mode).toBeFocused();
    expect(state.days[ids['归档甲']]).toBeNull(); expect(state.saves).toEqual([]);
    await mode.selectOption('forever'); await preview(page);
    await expect(page.locator('.storage-policy-confirm')).toContainText(language === 'zh' ? '保留全部' : 'All content');
    expect(state.saves).toEqual([]);
    await page.locator('#retention-confirm').click();
    await expect(page.locator('#retention-notice')).toBeVisible();
    expect(state.days[ids['归档甲']]).toBe(0); expect(state.days[ids['归档乙']]).toBeNull(); expect(state.defaultDays).toBe(0);
    await page.locator('#storage-back').click();
    await expect(page.locator('#retention-mode')).toHaveValue('forever');
    await expect(page.locator(`[data-storage-source="${ids['归档甲']}"]`).locator('..').locator('..')).toContainText(language === 'zh' ? '保留全部' : 'Keep all');
    expect(state.dialogs).toEqual([]);
  });
}

test('an in-flight retention preview can be cancelled and its late result cannot reopen confirmation', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  let release!: () => void; state.previewGate = new Promise<void>(resolve => { release = resolve; });
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('30');
  await page.getByRole('button', { name: '预览变更' }).click();
  await expect.poll(() => state.previews.length).toBe(1);
  await expect(page.locator('#retention-cancel')).toBeEnabled();
  await page.locator('#retention-cancel').click();
  await expect(page.locator('#retention-mode')).toHaveValue('inherit');
  release(); state.previewGate = undefined;
  await preview(page);
  await expect(page.locator('#retention-confirm')).toBeVisible();
  expect(state.previews[1]).toEqual({ sourceId: ids['归档甲'], days: null });
  await page.locator('#retention-cancel').click(); expect(state.saves).toEqual([]);
});

test('leaving a pending source preview isolates the next source and preserves its focus', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  let release!: () => void; state.previewGate = new Promise<void>(resolve => { release = resolve; });
  await page.locator('#retention-mode').selectOption('forever'); await page.getByRole('button', { name: '预览变更' }).click();
  await expect.poll(() => state.previews.length).toBe(1);
  await page.locator('#storage-back').click(); await openSource(page, '归档乙');
  await page.locator('#retention-mode').focus(); release(); state.previewGate = undefined;
  await expect(page.locator('#retention-mode')).toHaveValue('inherit');
  await expect(page.locator('#retention-confirm')).toHaveCount(0);
  await expect(page.locator('#retention-mode')).toBeFocused();
  await preview(page); expect(state.previews.at(-1)).toEqual({ sourceId: ids['归档乙'], days: null });
  expect(state.saves).toEqual([]);
});

test('an expired source preview retains the draft and requires a new preview before another save', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  state.failSave = true; await page.locator('#retention-confirm').click();
  await expect(page.getByRole('alert')).toContainText('重新预览');
  await expect(page.locator('#retention-mode')).toHaveValue('days'); await expect(page.locator('#retention-days')).toHaveValue('37');
  await expect(page.locator('#retention-confirm')).toHaveCount(0);
  expect(state.days[ids['归档甲']]).toBeNull();
  await preview(page); await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-notice')).toBeVisible(); expect(state.saves).toEqual(['review-1', 'review-2']);
  expect(state.days[ids['归档甲']]).toBe(37); expect(state.defaultDays).toBe(0);
});

test('source overrides and default retention stay independent through inheritance changes and reload', async ({ page }) => {
  const state = await fixture(page);
  for (const [name, days] of [['归档甲', '30'], ['归档乙', '90']] as const) {
    await openSource(page, name);
    await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill(days);
    await preview(page); await page.locator('#retention-confirm').click();
    await expect(page.locator('#retention-notice')).toBeVisible();
    await page.locator('#storage-back').click();
    await expect(page.locator('#retention-mode')).toBeEnabled();
  }
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('180');
  await preview(page); expect(state.previews.at(-1)).toEqual({ days: 180 });
  await page.locator('#retention-confirm').click(); await expect(page.locator('#retention-notice')).toBeVisible();
  expect(state.days[ids['归档甲']]).toBe(30); expect(state.days[ids['归档乙']]).toBe(90);
  await openSource(page, '归档甲');
  await expect(page.locator('#retention-mode')).toHaveValue('days'); await expect(page.locator('#retention-days')).toHaveValue('30');
  await page.locator('#retention-mode').selectOption('inherit'); await preview(page);
  await expect(page.locator('.storage-policy-confirm')).toContainText('继承默认（保留 180 天）');
  await page.locator('#retention-confirm').click(); await expect(page.locator('#retention-notice')).toBeVisible();
  expect(state.days[ids['归档甲']]).toBeNull(); expect(state.defaultDays).toBe(180);
  await page.reload(); await openSource(page, '归档乙');
  await expect(page.locator('#retention-mode')).toHaveValue('days'); await expect(page.locator('#retention-days')).toHaveValue('90');
  expect(state.dialogs).toEqual([]);
});

test('invalid source days never reach preview, and preview failure retains the requested scope and input', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('0');
  await page.locator('#retention-preview').click();
  await expect(page.locator('#retention-days')).toBeFocused(); expect(state.previews).toEqual([]);
  await page.locator('#retention-days').fill('45'); state.failPreview = true;
  await page.locator('#retention-preview').click();
  await expect(page.getByRole('alert')).toContainText('暂时无法计算');
  await expect(page.locator('#retention-days')).toHaveValue('45');
  await expect(page.locator('#retention-preview')).toBeFocused();
  expect(state.saves).toEqual([]); await preview(page);
  expect(state.previews).toEqual([{ sourceId: ids['归档甲'], days: 45 }, { sourceId: ids['归档甲'], days: 45 }]);
  await page.locator('#retention-cancel').click();
  await expect(page.locator('#retention-mode')).toHaveValue('inherit');
});

test('a pending source save stays single and completing it does not reclaim focus from another settings page', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('45'); await preview(page);
  let release!: () => void; state.saveGate = new Promise<void>(resolve => { release = resolve; });
  await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-notice')).toContainText('正在保存');
  await expect(page.locator('#retention-title')).toBeFocused();
  await expect(page.locator('#retention-confirm')).toBeDisabled();
  await expect(page.locator('#retention-cancel')).toBeDisabled();
  await expect(page.locator('#storage-back')).toBeDisabled();
  await page.locator('[data-settings-section="auth"]').click();
  await expect(page.locator('#auth-search')).toBeVisible();
  await page.locator('#auth-search').focus(); release();
  await expect.poll(() => state.days[ids['归档甲']]).toBe(45);
  await expect(page.locator('#auth-search')).toBeFocused();
  await page.locator('[data-settings-section="storage"]').click();
  await expect(page.locator('#retention-days')).toHaveValue('45');
  await expect(page.locator('#retention-notice')).toContainText('已保存');
  expect(state.saves).toHaveLength(1); expect(state.defaultDays).toBe(0);
});

test('inactive day inputs do not block choosing keep-all or inheritance after an invalid custom value', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  for (const mode of ['forever', 'inherit']) for (const invalid of ['0', '36501']) {
    await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill(invalid);
    const before = state.previews.length;
    await page.locator('#retention-preview').click(); expect(state.previews).toHaveLength(before);
    await page.locator('#retention-mode').selectOption(mode);
    await preview(page);
    expect(state.previews.at(-1)).toEqual({ sourceId: ids['归档甲'], days: mode === 'inherit' ? null : 0 });
    await page.locator('#retention-cancel').click();
  }
  expect(state.saves).toEqual([]);
});

test('inheritance confirmation uses the effective period returned by this preview rather than an old settings read', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await expect(page.locator('#retention-mode option:checked')).toContainText('保留全部');
  state.defaultDays = 180; state.revision++;
  await preview(page);
  await expect(page.locator('.storage-policy-confirm')).toContainText('继承默认（保留 180 天）');
  await expect(page.locator('.storage-policy-confirm')).toContainText('永久删除');
  await expect(page.locator('#retention-confirm')).toHaveClass(/destructive/);
  await page.locator('#retention-cancel').click(); expect(state.saves).toEqual([]);
});

test('a preview without its effective period cannot present a save confirmation', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.route('**/api/storage/retention/preview', route => route.fulfill({ json: { token: 'old-preview', sourceCount: 1, itemCount: 3, protectedCount: 0, mediaBytes: null } }));
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('30');
  await page.locator('#retention-preview').click();
  await expect(page.getByRole('alert')).toContainText('未能确认');
  await expect(page.locator('#retention-confirm')).toHaveCount(0);
  await expect(page.locator('#retention-days')).toHaveValue('30'); expect(state.saves).toEqual([]);
});

for (const language of ['zh', 'en']) for (const theme of ['light', 'dark'] as const) {
  zoomTest.describe(`${language} ${theme} native source retention zoom`, () => {
    zoomTest.use({ colorScheme: theme });
    zoomTest('native zoom retains a source review and reachable cancel without saving', async ({ page, zoom }, info) => {
      const state = await fixture(page, language); await openSource(page, '归档甲');
      await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
      const cancel = page.locator('#retention-cancel'); await cancel.focus();
      for (const factor of [2, 4]) {
        expect(await zoom(factor)).toBeCloseTo(factor, 6);
        await expectZoomControl(cancel);
        await nativeZoomScreenshot(page, info.outputPath(`retention-${factor}.png`));
        await expect(page.locator('#retention-days')).toHaveValue('37');
      }
      await cancel.click(); await expectZoomControl(page.locator('#retention-mode'));
      await expect(page.locator('#retention-mode')).toHaveValue('inherit'); expect(state.saves).toEqual([]);
    });
  });
}

test('a source removed during detail loading cannot supply the default retention form with its scoped value', async ({ page }) => {
  const state = await fixture(page);
  state.days[ids['归档甲']] = 37;
  state.hiddenSource = ids['归档甲'];
  await page.locator(`[data-storage-source="${ids['归档甲']}"]`).click();
  await expect(page.locator('#storage-back')).toHaveCount(0);
  await expect(page.locator('#retention-mode')).toBeEnabled();
  await expect(page.locator('#retention-mode')).toHaveValue('forever');
  await expect(page.locator('#retention-title')).toHaveText('默认保留期限');
  expect(state.previews).toEqual([]); expect(state.saves).toEqual([]);
});

test('a removed source has a readable recovery message and returns focus to the surviving list search', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.route('**/api/storage/retention/preview', async route => {
    state.hiddenSource = ids['归档甲'];
    await route.fulfill({ status: 404, json: { error: 'SOURCE_NOT_FOUND', message: 'SOURCE_NOT_FOUND' } });
  });
  await page.locator('#retention-preview').click();
  await expect(page.getByRole('alert')).toHaveText('该来源已不可用，请返回列表刷新。');
  await expect(page.locator('#retention-confirm')).toHaveCount(0);
  await page.locator('#storage-back').click();
  await expect(page.locator(`[data-storage-source="${ids['归档甲']}"]`)).toHaveCount(0);
  await expect(page.locator('#storage-search')).toBeFocused(); expect(state.saves).toEqual([]);
});

for (const scope of ['default', 'source'] as const) {
  test(`a lost ${scope} save response checks current settings without submitting again`, async ({ page }) => {
    const state = await fixture(page);
    if (scope === 'source') await openSource(page, '归档甲');
    await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
    const before = state.policyReads.length;
    state.dropSave = 'after'; await page.locator('#retention-confirm').click();
    await expect(page.locator('#retention-notice')).toHaveText('已确认当前设置与本次提交一致。');
    await expect(page.locator('#retention-mode')).toHaveValue('days'); await expect(page.locator('#retention-days')).toHaveValue('37');
    expect(state.policyReads.length).toBeGreaterThan(before);
    expect(state.policyReads.at(-1)).toBe(scope === 'source' ? ids['归档甲'] : null);
    expect(state.saves).toHaveLength(1); await expect(page.getByRole('alert')).toHaveCount(0);
  });
}

test('an unconfirmed write with a different current value keeps the input and requires another explicit preview', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  state.dropSave = 'before'; await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-notice')).toContainText('当前读取的设置');
  await expect(page.locator('#retention-notice')).toContainText('继承默认（保留全部）');
  await expect(page.locator('#retention-unconfirmed')).toContainText('提交结果仍未确认');
  await expect(page.locator('#retention-days')).toHaveValue('37'); await expect(page.locator('#retention-preview')).toBeEnabled();
  expect(state.days[ids['归档甲']]).toBeNull(); expect(state.saves).toHaveLength(1);
  await preview(page); expect(state.previews).toHaveLength(2);
  await page.locator('#retention-cancel').click(); expect(state.saves).toHaveLength(1);
});

test('failed result reads keep confirmation unresolved and retry only the scoped GET', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  state.dropSave = 'after'; state.failPolicyReads = true; await page.locator('#retention-confirm').click();
  await expect(page.getByRole('alert')).toHaveText('暂时无法读取当前设置，保存结果仍未确认。请重试检查。');
  await expect(page.locator('#retention-mode')).toBeDisabled(); await expect(page.locator('#retention-days')).toHaveValue('37');
  await expect(page.locator('#retention-preview')).toHaveCount(0); await expect(page.locator('#retention-check')).toBeEnabled();
  await page.screenshot({ path: info.outputPath('unconfirmed-retention-390.png') });
  await auditAcrossThemes(page, info, 'unconfirmed-retention-result');
  const before = state.policyReads.length; state.failPolicyReads = false;
  let release!: () => void; state.policyGate = new Promise<void>(resolve => { release = resolve; });
  await page.locator('#retention-check').click();
  await expect(page.getByRole('alert')).toHaveCount(0); await expect(page.locator('#retention-notice')).toContainText('正在核对');
  release();
  await expect(page.locator('#retention-notice')).toHaveText('已确认当前设置与本次提交一致。');
  expect(state.policyReads.length).toBeGreaterThan(before); expect(state.policyReads.at(-1)).toBe(ids['归档甲']);
  expect(state.saves).toHaveLength(1); expect(state.previews).toHaveLength(1);
});

test('a late result check cannot replace another source or reclaim its focus', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  let release!: () => void; state.policyGate = new Promise<void>(resolve => { release = resolve; }); state.gatedSource = ids['归档甲'];
  state.dropSave = 'after'; await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-notice')).toContainText('正在核对');
  await page.locator('#storage-back').click(); await openSource(page, '归档乙');
  await page.locator('#retention-mode').focus(); release();
  await expect(page.locator('#retention-mode')).toHaveValue('inherit'); await expect(page.locator('#retention-mode')).toBeFocused();
  await expect(page.locator('#retention-notice')).toBeHidden(); await expect(page.locator('#retention-days')).toHaveValue('30');
  await preview(page); expect(state.previews.at(-1)).toEqual({ sourceId: ids['归档乙'], days: null });
  expect(state.saves).toHaveLength(1);
});

test('malformed successful write responses are reconciled instead of being presented as saved', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  state.malformedSave = true; await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-notice')).toHaveText('已确认当前设置与本次提交一致。');
  await expect(page.locator('#retention-days')).toHaveValue('37'); expect(state.saves).toHaveLength(1);
});

test('reading an already matching value confirms the current state without claiming the failed write committed', async ({ page }) => {
  const state = await fixture(page); state.days[ids['归档甲']] = 37; await openSource(page, '归档甲');
  await preview(page); state.dropSave = 'before'; await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-notice')).toHaveText('已确认当前设置与本次提交一致。');
  expect(state.revision).toBe(1); expect(state.saves).toHaveLength(1);
});

for (const mode of ['forever', 'inherit'] as const) {
  test(`an unconfirmed ${mode} choice is reconciled as an explicit value rather than a falsy flag`, async ({ page }) => {
    const state = await fixture(page); state.days[ids['归档甲']] = 37; await openSource(page, '归档甲');
    await page.locator('#retention-mode').selectOption(mode); await preview(page);
    state.dropSave = 'after'; await page.locator('#retention-confirm').click();
    await expect(page.locator('#retention-notice')).toHaveText('已确认当前设置与本次提交一致。');
    await expect(page.locator('#retention-mode')).toHaveValue(mode);
    expect(state.days[ids['归档甲']]).toBe(mode === 'inherit' ? null : 0); expect(state.saves).toHaveLength(1);
  });
}

test('a late check while viewing another settings page leaves the newer focus alone', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  let release!: () => void; state.policyGate = new Promise<void>(resolve => { release = resolve; }); state.gatedSource = ids['归档甲'];
  state.dropSave = 'after'; await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-notice')).toContainText('正在核对');
  await page.locator('[data-settings-section="auth"]').click(); await expect(page.locator('#auth-search')).toBeVisible(); await page.locator('#auth-search').focus();
  const completed = page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).searchParams.get('sourceId') === ids['归档甲']);
  release(); await (await completed).finished();
  await expect(page.locator('#auth-search')).toBeFocused();
  await page.locator('[data-settings-section="storage"]').click();
  await expect(page.locator('#retention-notice')).toHaveText('已确认当前设置与本次提交一致。'); expect(state.saves).toHaveLength(1);
});

test('malformed result reads keep the submitted input unresolved until a valid scoped read succeeds', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  await page.route('**/api/storage/retention?sourceId=*', route => route.fulfill({ json: { days: 37, defaultDays: 0, effectiveDays: 37 } }));
  state.dropSave = 'after'; await page.locator('#retention-confirm').click();
  await expect(page.getByRole('alert')).toContainText('保存结果仍未确认');
  await expect(page.locator('#retention-days')).toHaveValue('37'); await expect(page.locator('#retention-check')).toBeEnabled();
  await page.unroute('**/api/storage/retention?sourceId=*'); await page.locator('#retention-check').click();
  await expect(page.locator('#retention-notice')).toHaveText('已确认当前设置与本次提交一致。'); expect(state.saves).toHaveLength(1);
});

test('a differing read remains explicitly unconfirmed through another preview and cancellation', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  state.dropSave = 'before'; await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-notice')).toContainText('当前读取的设置');
  await expect(page.locator('#retention-check')).toBeEnabled();
  await page.locator('#retention-days').fill('90'); await preview(page);
  await expect(page.locator('#retention-unconfirmed')).toContainText('取消后续预览不会撤销');
  await page.locator('#retention-cancel').click();
  await expect(page.locator('#retention-check')).toBeEnabled();
  await expect(page.locator('#retention-title')).toBeFocused();
  await expect(page.locator('#retention-unconfirmed')).toBeVisible();
  state.days[ids['归档甲']] = 37; state.revision++;
  await page.locator('#retention-check').click();
  await expect(page.locator('#retention-unconfirmed')).toHaveCount(0);
  await expect(page.locator('#retention-days')).toHaveValue('37'); expect(state.saves).toHaveLength(1);
});

test('checking a previous submission keeps newer edits and partial invalid day input intact', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  state.dropSave = 'before'; await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-check')).toBeEnabled();
  await page.locator('#retention-days').fill('0'); state.failPolicyReads = true;
  await page.locator('#retention-check').click();
  await expect(page.getByRole('alert')).toContainText('保存结果仍未确认');
  await expect(page.locator('#retention-days')).toHaveValue('0');
  state.failPolicyReads = false; state.days[ids['归档甲']] = 37; state.revision++;
  await page.locator('#retention-check').click();
  await expect(page.locator('#retention-days')).toHaveValue('0'); await expect(page.locator('#retention-mode')).toHaveValue('days');
  await expect(page.locator('#retention-notice')).toContainText('新的输入尚未保存'); expect(state.saves).toHaveLength(1);
});

for (const rawDays of ['', '0', '90']) {
  test(`result checks preserve newer raw custom input ${JSON.stringify(rawDays)} across a differing read`, async ({ page }) => {
    const state = await fixture(page); await openSource(page, '归档甲');
    await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
    state.dropSave = 'before'; await page.locator('#retention-confirm').click();
    await expect(page.locator('#retention-check')).toBeEnabled();
    await page.locator('#retention-days').fill(rawDays); await page.locator('#retention-check').click();
    await expect(page.locator('#retention-days')).toBeEnabled(); await expect(page.locator('#retention-days')).toHaveValue(rawDays);
    await expect(page.locator('#retention-mode')).toHaveValue('days'); expect(state.saves).toHaveLength(1);
    await page.locator('#retention-preview').click();
    if (Number(rawDays) > 0) await expect(page.locator('#retention-confirm')).toBeVisible();
    else { await expect(page.locator('#retention-confirm')).toHaveCount(0); expect(state.previews).toHaveLength(1); }
  });
}

test('a rejected replacement retains the earlier uncertainty until an explicit read or confirmed save', async ({ page }) => {
  const state = await fixture(page); await openSource(page, '归档甲');
  await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
  state.dropSave = 'before'; await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-check')).toBeEnabled();
  await page.locator('#retention-days').fill('90'); await preview(page); state.failSave = true;
  const reads = state.policyReads.length; await page.locator('#retention-confirm').click();
  await expect(page.getByRole('alert')).toContainText('重新预览');
  await expect(page.locator('#retention-unconfirmed')).toBeVisible(); await expect(page.locator('#retention-mode')).toBeDisabled();
  expect(state.policyReads).toHaveLength(reads); expect(state.saves).toHaveLength(2);
  await page.locator('#retention-check').click(); await expect(page.locator('#retention-days')).toBeEnabled();
  await expect(page.locator('#retention-days')).toHaveValue('90'); await expect(page.locator('#retention-unconfirmed')).toBeVisible();
  await preview(page); await page.locator('#retention-confirm').click();
  await expect(page.locator('#retention-notice')).toHaveText('保留期限已保存。'); await expect(page.locator('#retention-unconfirmed')).toHaveCount(0);
  expect(state.days[ids['归档甲']]).toBe(90); expect(state.saves).toHaveLength(3);
});

for (const language of ['zh', 'en']) {
  test(`${language} unresolved result actions remain reachable across responsive transitions`, async ({ page }, info) => {
    test.setTimeout(40000);
    const state = await fixture(page, language); await openSource(page, '归档甲');
    await page.locator('#retention-mode').selectOption('days'); await page.locator('#retention-days').fill('37'); await preview(page);
    state.dropSave = 'before'; await page.locator('#retention-confirm').click();
    await expect(page.locator('#retention-days')).toBeEnabled();
    for (const width of [320, 390, 568, 767, 768, 1023, 1024, 1280, 1512, 1920, 2560, 3840]) {
      await page.setViewportSize({ width, height: width < 768 ? 568 : 900 });
      for (const selector of ['#retention-mode', '#retention-days', '#retention-preview', '#retention-check']) {
        const control = page.locator(selector); await control.scrollIntoViewIfNeeded();
        const bounds = await control.boundingBox(); expect(bounds, `${selector} at ${width}`).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(-1); expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
        expect(await control.evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })).toBe(true);
      }
      await expect(page.locator('#retention-days')).toHaveValue('37'); await expect(page.locator('#retention-unconfirmed')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      if ([320, 1512].includes(width)) await page.screenshot({ path: info.outputPath(`unresolved-${language}-${width}.png`) });
    }
    await page.setViewportSize({ width: 390, height: 844 }); await auditAcrossThemes(page, info, 'unresolved-actions');
    expect(state.saves).toHaveLength(1);
  });
}
