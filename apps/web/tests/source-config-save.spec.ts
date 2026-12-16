import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
import { expectZoomControl, zoomTest } from './browser-zoom';
const ids = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
];
const at = '2026-12-04T00:00:00Z';
const scriptErrors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const errors: string[] = [];
  scriptErrors.set(page, errors);
  const record = (error: Error) => errors.push(error.message);
  page.on('pageerror', record);
  page.context().on('page', next => next.on('pageerror', record));
});
test.afterEach(({ page }) => {
  expect(scriptErrors.get(page)).toEqual([]);
});
async function fixture(page: Page, language = 'zh') {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  const sources = ids.map((id, i) => ({
    id,
    name: `来源 ${i + 1}`,
    type: 'rss',
    url: 'https://source.example/feed',
    enabled: false,
    intervalSeconds: 3600,
    config: { original: true },
    dependencies: {},
    description: '原说明',
    contentKind: 'document',
    browserProvider: null,
    scheduleGroup: null,
    createdAt: at,
    updatedAt: at,
    nextRunAt: at,
    itemCount: 0,
    recentItemCount: 0,
    running: false,
    lastRun: null,
    consecutiveFailures: 0,
  }));
  const state = {
    sources,
    writes: [] as Array<{ id: string; body: Record<string, unknown> }>,
    reads: 0,
    failOverview: false,
    invalidAck: false,
    dropWrite: false,
    gate: undefined as Promise<void> | undefined,
    readGate: undefined as Promise<void> | undefined,
    overviewGate: undefined as Promise<void> | undefined,
    overviewReads: 0,
    invalidRead: false,
    failRead: false,
    wrongAck: false,
    busySave: false,
    saveError: undefined as string | undefined,
  };
  await page.context().route('**/api/**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog')) {
      state.overviewReads++;
      if (state.failOverview)
        return route.fulfill({
          status: 503,
          json: { error: 'SERVICE_UNAVAILABLE' },
        });
      json = structuredClone({ sources: state.sources, serverTime: at });
      await state.overviewGate;
    }
    const index = ids.findIndex((id) => path === `/api/sources/${id}`);
    if (index >= 0) {
      if (request.method() === 'PUT') {
        const body = request.postDataJSON();
        state.writes.push({ id: ids[index], body });
        if (state.saveError)
          return route.fulfill({
            status: state.saveError === 'BODY_TOO_LARGE' ? 413 : 400,
            json: { error: state.saveError },
          });
        if (state.busySave)
          return route.fulfill({
            status: 409,
            json: { error: 'SOURCE_BUSY', message: '该来源正在运行' },
          });
        await state.gate;
        state.sources[index] = {
          ...state.sources[index],
          ...body,
          updatedAt: '2026-12-04T00:01:00Z',
        };
        if (state.dropWrite) return route.abort('failed');
        json = state.invalidAck
          ? { ok: true }
          : state.wrongAck
            ? state.sources[1]
            : state.sources[index];
      } else {
        state.reads++;
        await state.readGate;
        if (state.failRead)
          return route.fulfill({
            status: 503,
            json: { error: 'SERVICE_UNAVAILABLE' },
          });
        json = state.invalidRead ? {} : state.sources[index];
      }
    }
    if (path === '/api/settings') json = { language };
    if (/^\/api\/sources\/[^/]+\/(items|runs|repairs)$/.test(path)) json = [];
    await route.fulfill({ json });
  });
  await page.goto(`/#sources/${ids[0]}`);
  await expect(page.locator('#source-management-toggle')).toBeVisible();
  return state;
}
async function open(page: Page) {
  await page.locator('#source-management-toggle').click();
  await page.locator('#source-config').click();
  const dialog = page.locator('#source-config-dialog');
  await expect(dialog.locator('.config-form')).toBeVisible();
  return dialog;
}

for (const action of ['top', 'bottom', 'escape', 'backdrop'])
  test(`unsaved source configuration survives rejected ${action} dismissal`, async ({
    page,
  }) => {
    const state = await fixture(page),
      dialog = await open(page);
    await dialog.locator('#source-description').fill('未保存的说明');
    let prompts = 0;
    page.on('dialog', async (event) => {
      prompts++;
      await event.dismiss();
    });
    if (action === 'top') await dialog.locator('#close-source-config').click();
    if (action === 'bottom')
      await dialog.locator('#close-source-config-bottom').click();
    if (action === 'escape') await page.keyboard.press('Escape');
    if (action === 'backdrop') await page.mouse.click(2, 2);
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('#source-description')).toHaveValue(
      '未保存的说明',
    );
    expect(prompts).toBe(1);
    expect(state.writes).toEqual([]);
  });

test('pending config save freezes every submitted field and explains closing without cancellation', async ({
  page,
}) => {
  const state = await fixture(page),
    dialog = await open(page);
  await dialog.locator('#source-description').fill('保存中的说明');
  let release!: () => void;
  state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await dialog.locator('[type=submit]').click();
  await expect.poll(() => state.writes.length).toBe(1);
  await expect(dialog.locator('#source-description')).not.toBeEditable();
  await expect(dialog.locator('#source-content-kind')).toBeDisabled();
  page.once('dialog', async (event) => {
    expect(event.message()).toContain('不会撤销');
    await event.dismiss();
  });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  release();
  await expect(dialog).toBeHidden();
  expect(state.writes).toHaveLength(1);
});

test('an unreadable config acknowledgement retains the draft and offers read-only review', async ({
  page,
}, info) => {
  const state = await fixture(page),
    dialog = await open(page);
  state.invalidAck = true;
  await dialog.locator('#source-description').fill('需要核对的说明');
  await dialog.locator('[type=submit]').click();
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-config-error]')).toContainText(
    '保存结果尚未确认',
  );
  await expect(dialog.locator('#source-description')).toHaveValue(
    '需要核对的说明',
  );
  const review = dialog.locator('[data-config-review]');
  await expect(review).toHaveAttribute('href', `#sources/${ids[0]}`);
  await expect(review).toHaveAttribute('target', '_blank');
  expect(state.writes).toHaveLength(1);
  await auditAcrossThemes(page, info, 'source-config-unconfirmed-result');
});

test('closing the initial config read aborts it and preserves a newer focus owner', async ({
  page,
}) => {
  const state = await fixture(page);
  let release!: () => void;
  state.readGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.locator('#source-management-toggle').click();
  const failed = page.waitForEvent('requestfailed', (request) =>
    request.url().endsWith(`/sources/${ids[0]}`),
  );
  await page.locator('#source-config').click();
  const dialog = page.locator('#source-config-dialog');
  await expect.poll(() => state.reads).toBe(1);
  await dialog.locator('#close-source-config').click();
  const newer = page.locator('#source-management-toggle');
  await newer.focus();
  await failed;
  release();
  await expect(newer).toBeFocused();
  await expect(dialog).toBeHidden();
});

for (const field of ['source-config-json', 'source-dependencies'])
  test(`invalid ${field} reveals its section and focuses the actual field without writing`, async ({
    page,
  }) => {
    const state = await fixture(page),
      dialog = await open(page);
    await dialog.locator('.config-advanced > summary').click();
    const input = dialog.locator(`#${field}`);
    await input.fill('{ invalid');
    await dialog.locator('.config-advanced > summary').click();
    await dialog.locator('[type=submit]').click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('{ invalid');
    await expect(dialog.locator('[data-config-error]')).toContainText('JSON');
    expect(state.writes).toEqual([]);
  });

test('a confirmed save followed by overview failure is named and never resubmits the write', async ({
  page,
}) => {
  const state = await fixture(page),
    dialog = await open(page);
  await dialog.locator('#source-description').fill('已保存说明');
  state.failOverview = true;
  await dialog.locator('[type=submit]').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#toast')).toContainText('来源 1');
  await expect(page.locator('#toast')).toContainText('已保存');
  expect(state.writes).toHaveLength(1);
});

test('a late save cannot close or modify another source configuration or its newer focus', async ({
  page,
}) => {
  const state = await fixture(page),
    dialog = await open(page);
  await dialog.locator('#source-description').fill('来源一的新说明');
  let release!: () => void;
  state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await dialog.locator('[type=submit]').click();
  await expect.poll(() => state.writes.length).toBe(1);
  page.once('dialog', (event) => event.accept());
  await dialog.locator('#close-source-config').click();
  await page.locator(`.source-card[data-source="${ids[1]}"]`).click();
  await open(page);
  const newer = dialog.locator('#source-description');
  await newer.fill('来源二的未保存草稿');
  release();
  await expect(page.locator('#toast')).toContainText('来源 1');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#source-config-title')).toHaveText('来源 2');
  await expect(newer).toHaveValue('来源二的未保存草稿');
  await expect(newer).toBeEditable();
  await expect(newer).toBeFocused();
  expect(state.writes).toHaveLength(1);
});

test('saved-source review opens independently and retains a newer invalid original draft', async ({
  page,
}) => {
  const state = await fixture(page),
    dialog = await open(page);
  state.dropWrite = true;
  await dialog.locator('#source-description').fill('已提交的说明');
  await dialog.locator('[type=submit]').click();
  await expect(dialog.locator('[data-config-error]')).toContainText(
    '保存结果尚未确认',
  );
  await dialog.locator('.config-advanced > summary').click();
  await dialog.locator('#source-config-json').fill('{ newer invalid');
  const popup = page.waitForEvent('popup');
  await dialog.locator('[data-config-review]').click();
  const review = await popup;
  await expect
    .poll(() => new URL(review.url()).hash)
    .toBe(`#sources/${ids[0]}`);
  await expect(review.locator('#source-detail')).toContainText('已提交的说明');
  await expect(dialog.locator('#source-config-json')).toHaveValue(
    '{ newer invalid',
  );
  await expect(dialog).toBeVisible();
  expect(state.writes).toHaveLength(1);
  await review.close();
});

test('an older pending overview cannot roll back confirmed config or resurrect an independently removed source', async ({
  page,
}) => {
  await page.clock.install();
  const state = await fixture(page),
    dialog = await open(page);
  await dialog.locator('#source-description').fill('已确认的新说明');
  let releaseWrite!: () => void, releaseOverview!: () => void;
  state.gate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  await dialog.locator('[type=submit]').click();
  await expect.poll(() => state.writes.length).toBe(1);
  state.sources = [state.sources[0]];
  state.overviewGate = new Promise<void>((resolve) => {
    releaseOverview = resolve;
  });
  const originalReads = state.overviewReads;
  await page.clock.runFor(15001);
  await expect.poll(() => state.overviewReads).toBeGreaterThan(originalReads);
  releaseWrite();
  await expect(dialog).toBeHidden();
  releaseOverview();
  await expect(
    page.locator(`.source-card[data-source="${ids[1]}"]`),
  ).toHaveCount(0);
  await expect(page.locator('#source-detail')).toContainText('已确认的新说明');
  expect(state.writes).toHaveLength(1);
});

for (const kind of ['invalid', 'unavailable'])
  test(`an ${kind} initial source response offers local retry before any configuration field is editable`, async ({
    page,
  }) => {
    const state = await fixture(page);
    state.invalidRead = kind === 'invalid';
    state.failRead = kind === 'unavailable';
    await page.locator('#source-management-toggle').click();
    await page.locator('#source-config').click();
    const dialog = page.locator('#source-config-dialog');
    await expect(dialog.locator('[role=alert]')).toBeVisible();
    await expect(dialog.locator('[role=alert]')).toContainText(
      '暂时无法读取配置',
    );
    await expect(dialog.locator('.config-form')).toHaveCount(0);
    state.invalidRead = false;
    state.failRead = false;
    await dialog.locator('[data-config-retry]').click();
    await expect(dialog.locator('#source-description')).toHaveValue('原说明');
    expect(state.writes).toEqual([]);
  });

for (const language of ['zh', 'en'])
  test(`${language} source config feedback remains unobscured across desktop, phone and short landscape reflow`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const state = await fixture(page, language),
      dialog = await open(page);
    state.invalidAck = true;
    await dialog.locator('#source-description').fill('Retained config');
    await dialog.locator('[type=submit]').click();
    const error = dialog.locator('[data-config-error]');
    await expect(error).toBeVisible();
    await expectZoomControl(error);
    for (const viewport of [
      { width: 390, height: 650 },
      { width: 650, height: 320 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(viewport);
      await expectZoomControl(error);
    }
    const review = dialog.locator('[data-config-review]');
    await review.focus();
    await page.setViewportSize({ width: 390, height: 480 });
    await expectZoomControl(review);
    expect(state.writes).toHaveLength(1);
  });

for (const [field, value] of [
  ['source-config-json', '[]'],
  ['source-config-json', 'null'],
  ['source-dependencies', '{"example": 1}'],
])
  test(`${field} retains and focuses structurally invalid JSON without a request: ${value}`, async ({
    page,
  }) => {
    const state = await fixture(page),
      dialog = await open(page);
    await dialog.locator('.config-advanced > summary').click();
    const input = dialog.locator(`#${field}`);
    await input.fill(value);
    await dialog.locator('[type=submit]').click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(value);
    await expect(dialog.locator('[data-config-error]')).toContainText(
      'JSON 对象',
    );
    expect(state.writes).toEqual([]);
  });

for (const code of ['INVALID_SOURCE', 'BODY_TOO_LARGE'])
  test(`${code} is a readable rejection and does not invent an uncertain write result`, async ({
    page,
  }) => {
    const state = await fixture(page),
      dialog = await open(page);
    state.saveError = code;
    await dialog.locator('#source-description').fill('保留的配置说明');
    await dialog.locator('[type=submit]').click();
    await expect(dialog.locator('[data-config-error]')).toContainText(
      code === 'INVALID_SOURCE' ? '未通过校验' : '超出请求限制',
    );
    await expect(dialog.locator('[data-config-error]')).not.toContainText(
      '尚未确认',
    );
    await expect(dialog.locator('#source-description')).toHaveValue(
      '保留的配置说明',
    );
    await expect(dialog.locator('[data-config-review]')).toBeHidden();
    expect(state.writes).toHaveLength(1);
  });

test('a successful response for another source cannot confirm or close this draft', async ({
  page,
}) => {
  const state = await fixture(page),
    dialog = await open(page);
  state.wrongAck = true;
  await dialog.locator('#source-description').fill('来源一的输入');
  await dialog.locator('[type=submit]').click();
  await expect(dialog.locator('[data-config-error]')).toContainText(
    '保存结果尚未确认',
  );
  await expect(dialog.locator('#source-description')).toHaveValue(
    '来源一的输入',
  );
  await expect(dialog.locator('#source-config-title')).toHaveText('来源 1');
  expect(state.writes).toHaveLength(1);
});

test('a rejected replacement keeps the earlier uncertainty and the current draft', async ({
  page,
}) => {
  const state = await fixture(page),
    dialog = await open(page);
  state.dropWrite = true;
  await dialog.locator('#source-description').fill('已提交但未确认');
  await dialog.locator('[type=submit]').click();
  await expect(dialog.locator('[data-config-error]')).toContainText(
    '保存结果尚未确认',
  );
  state.busySave = true;
  await dialog.locator('#source-description').fill('被拒绝的新输入');
  await dialog.locator('[type=submit]').click();
  await expect(dialog.locator('[data-config-error]')).toContainText(
    '保存结果尚未确认',
  );
  await expect(dialog.locator('#source-description')).toHaveValue(
    '被拒绝的新输入',
  );
  page.once('dialog', async (event) => {
    expect(event.message()).toContain('尚未确认');
    await event.dismiss();
  });
  await dialog.locator('#close-source-config').click();
  await expect(dialog).toBeVisible();
  expect(state.writes).toHaveLength(2);
});

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'])
    zoomTest(
      `${language} ${theme} source config feedback and review fit native400percent`,
      async ({ page, zoom }) => {
        await page.emulateMedia({ colorScheme: theme });
        const state = await fixture(page, language),
          dialog = await open(page);
        expect(await zoom(4)).toBeCloseTo(4, 8);
        state.invalidAck = true;
        await dialog.locator('#source-description').fill('New config draft');
        const readingTop = await page.evaluate(
          () => document.scrollingElement!.scrollTop,
        );
        await dialog.locator('[type=submit]').click();
        await expect(dialog.locator('[data-config-error]')).toBeVisible();
        await expectZoomControl(dialog.locator('[data-config-error]'));
        const review = dialog.locator('[data-config-review]');
        await review.focus();
        await expectZoomControl(review);
        await page.keyboard.press('Tab');
        await expectZoomControl(dialog.locator('[type=submit]'));
        await page.keyboard.press('Tab');
        await expectZoomControl(dialog.locator('#close-source-config-bottom'));
        expect(
          await page.evaluate(() => document.scrollingElement!.scrollTop),
        ).toBe(readingTop);
      },
    );

test('a workflow contributes a source action with reviewed input and explicit submit',async({page})=>{
  const name='biz_source_check';
  const item={name,target:'source',release:ids[1]+':1',taskId:ids[1],title:'检查此来源',description:'仅检查',
    inputSchema:{type:'object',properties:{sourceId:{type:'string'}},required:['sourceId']}};
  const posted:unknown[]=[];
  await page.route('**/api/services**',async route=>{
    const request=route.request();
    if(request.method()==='POST'){
      posted.push(request.postDataJSON());
      await route.fulfill({json:{status:'succeeded',output:'OK',runId:ids[1]}});
    } else await route.fulfill({json:request.url().includes('target=source')?{items:[item]}:{item}});
  });
  await fixture(page);
  await page.getByRole('button',{name:'检查此来源'}).click();
  const dialog=page.getByRole('dialog',{name:'检查此来源'});
  await expect(dialog).toContainText('来源 1');
  expect(posted).toHaveLength(0);
  await dialog.getByRole('button',{name:'确认执行'}).click();
  await expect.poll(()=>posted.length).toBe(1);
  expect(posted[0]).toMatchObject({input:{sourceId:ids[0]},release:item.release});
});

test('collection without repair has no repair request, history tab or keyboard stop', async ({page})=>{
  let requests=0;
  await page.route('**/api/applications',route=>route.fulfill({json:{
    revision:1,items:[{id:'collection',state:'enabled',title:'数据采集',views:['source.list'],requires:[]}],
  }}));
  await page.route('**/api/sources/*/repairs*',route=>{ requests++;return route.fulfill({json:[]}); });
  await fixture(page);
  await expect(page.locator('#tab-repairs')).toBeHidden();
  await expect(page.locator('#nav-all')).not.toHaveAttribute('hidden');
  await page.locator('#tab-runs').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#tab-deleted')).toBeFocused();
  expect(requests).toBe(0);
});

test('application history has separate source and chat tabs and rejects late results after navigation',async({page})=>{
  const name='biz_source_check', release=ids[0]+':1';
  const requests:string[]=[];
  await page.route('**/api/applications',route=>route.fulfill({json:{
    revision:1,items:[{id:'collection',state:'enabled',title:'数据采集',views:['source.list'],requires:[]}],
    histories:[{name,release,title:'自检记录',surfaces:['source','chat']}],
  }}));
  const first=Promise.withResolvers<void>();
  await page.route('**/api/services/biz_source_check/history**',async route=>{
    const url=new URL(route.request().url());
    const id=url.searchParams.get('sourceId')??'chat';
    requests.push(id);
    if(id===ids[0])await first.promise;
    await route.fulfill({json:{taskId:ids[0],items:[{runId:ids[1],status:'succeeded',trigger:'source_failure',startedAt:at,revision:id==='chat'?3:id===ids[1]?2:1}],nextOffset:null}});
  });
  await fixture(page);
  await page.getByRole('tab',{name:'自检记录'}).click();
  await expect.poll(()=>requests[0]).toBe(ids[0]);
  await page.goto('/#sources/'+ids[1]+'?view='+name);
  const region=page.locator('#data-content');
  await expect(region).toContainText('版本 2');
  await expect(region).toContainText('采集失败');
  first.resolve();
  await expect(region).not.toContainText('版本 1');
  await page.goto('/#chat');
  await page.locator('.chat-history-switch').getByRole('button',{name:'自检记录'}).click();
  await expect(page.locator('#application-chat-history')).toContainText('版本 3');
  await page.locator('[data-chat-mode="internal_chat"]').click();
  await expect(page.locator('#application-chat-history')).toBeHidden();
  expect(requests).toContain(ids[1]);
});
