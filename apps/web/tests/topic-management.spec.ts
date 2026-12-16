import { expect, test, type Page } from '@playwright/test';
import { openNavigation } from './navigation';
import { auditAcrossThemes } from './accessibility-check';

const id = '11111111-1111-4111-8111-111111111111';
const view = {
  id: 'feed',
  title: '研究笔记',
  tableId: 'notes',
  layout: 'list',
  where: { published: true },
  fields: [
    { key: 'title', label: '标题' },
    { key: 'summary', label: '摘要' },
  ],
};
const markup = `<main><header><p>FIELD NOTES / 研究手记</p><h1>值得持续关注的变化</h1></header><section data-topic-view="feed"><input data-topic-search aria-label="搜索研究手记" placeholder="查找研究手记"><template><article><h2 data-field="title"></h2><p data-field="summary"></p><span data-field="private"></span></article></template><p data-topic-status></p><button data-topic-previous>上一页</button><button data-topic-next>下一页</button></section><details><summary>关于这份手记</summary><p>由我定义的专题介绍。</p></details></main>`;
const css = `main{max-width:1000px;margin:auto;padding:clamp(24px,5vw,72px)}header{padding:20px 0 40px;border-bottom:1px solid #cdd7d3}header p{letter-spacing:.14em;color:#3f7661;font-size:12px}h1{font-size:clamp(26px,4vw,46px);letter-spacing:-.04em;line-height:1.3}input{margin:28px 0;padding:12px;border:1px solid #b3c8bd;border-radius:8px;max-width:100%}article{padding:20px 0;border-bottom:1px solid #ddd}article p{line-height:1.8}button{padding:10px 14px;margin:18px 8px 18px 0}details{margin-top:28px}`;

async function fixture(page: Page, custom = false) {
  let topic = {
    id,
    name: '我的研究手记',
    objective: '保存值得关注的研究',
    revision: 1,
    taskIds: [],
    researchTaskIds: [],
    views: [view],
    page: custom ? { html: markup, css } : null,
  };
  const queries: URLSearchParams[] = [];
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (value: unknown) => route.fulfill({ json: value });
    if (path === '/api/settings') return json({ language: 'zh' });
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return json({ sources: [], serverTime: '2026-12-04T00:00:00Z' });
    if (path === '/api/topics' && route.request().method() === 'POST') {
      topic = {
        ...topic,
        ...route.request().postDataJSON().definition,
        revision: topic.revision + 1,
      };
      return json({ topic });
    }
    if (path === '/api/topics')
      return json({ items: [{ ...topic, viewCount: 1 }] });
    if (path === '/api/topics/' + id) return json({ topic });
    if (path === '/api/tables')
      return json({
        items: [
          {
            id: 'notes',
            title: '研究笔记',
            schema: {
              properties: {
                title: { type: 'string' },
                summary: { type: 'string' },
              },
            },
          },
        ],
      });
    if (path === '/api/tables/notes/rows') {
      queries.push(url.searchParams);
      return json({
        items: [
          {
            value: {
              title: url.searchParams.get('query') || '一项新的研究进展',
              summary: '可以阅读、比较和积累的研究成果。',
              private: '隐藏字段不应显示',
            },
          },
        ],
        nextOffset: null,
      });
    }
    return json({ items: [] });
  });
  await page.goto('/#topic/' + id);
  return { queries };
}
async function manage(page: Page) {
  await openNavigation(page);
  await page.locator(`[data-open-topic="${id}"]`).hover();
  await page
    .getByRole('button', { name: '管理专题：我的研究手记', exact: true })
    .click();
  await expect(page.locator('#topic-management')).toBeVisible();
}

test('secondary topic actions appear on hover and keyboard focus, then disappear when idle', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  const topic = page.locator(`[data-open-topic="${id}"]`);
  const action = page.locator(`[data-manage-topic="${id}"]`);
  await page.locator('#topics-page').hover();
  await expect(action).toHaveCSS('opacity', '0');
  await expect(action).toHaveCSS('pointer-events', 'none');
  await topic.hover();
  await expect(action).toHaveCSS('opacity', '1');
  await page.locator('#topics-page').hover();
  await expect(action).toHaveCSS('opacity', '0');
  await topic.focus();
  await topic.press('Tab');
  await expect(action).toBeFocused();
  await expect(action).toHaveCSS('opacity', '1');
  await action.press('Enter');
  await expect(page.locator('#topics-page')).toBeHidden();
  await expect(page.locator('#topic-management')).toBeVisible();
});

test('management is outside the content and opening, switching and closing preserve mounted reading', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const { queries } = await fixture(page);
  await expect(page.locator('[data-topic-detail]')).toContainText(
    '一项新的研究进展',
  );
  await expect(page.locator('#topics-page')).not.toContainText('编辑专题');
  await expect(page.locator('#topics-page [role="tablist"]')).toHaveCount(0);
  await page
    .locator('[data-topic-detail]')
    .evaluate((node) => node.setAttribute('data-preserved', 'yes'));
  const reads = queries.length;
  await manage(page);
  await expect(page.locator('#topic-management')).toContainText('我的研究手记');
  await expect(page.locator('#topics-page')).toBeHidden();
  await expect(page.locator('#main-content')).toHaveAttribute('inert', '');
  const bounds = await page.locator('#topic-management').boundingBox();
  const sidebar = await page.locator('.sidebar').boundingBox();
  expect(bounds!.width).toBeCloseTo(1440 - sidebar!.width, 0);
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '刷新状态', exact: true }),
  ).toBeEnabled();
  await expect(page.locator('[data-preserved="yes"]')).toHaveCount(1);
  expect(queries.length).toBe(reads);
  await page.screenshot({
    path: testInfo.outputPath('topic-management-desktop.png'),
  });
  await page.getByRole('button', { name: '返回内容', exact: true }).click();
  await expect(page.locator('#topic-management')).toBeHidden();
  await expect(
    page.getByRole('button', { name: '管理专题：我的研究手记' }),
  ).toBeFocused();
  await expect(page.locator('[data-preserved="yes"]')).toHaveCount(1);
  await page.goBack();
  await expect(
    page.getByRole('heading', { name: '信息来源', exact: true }),
  ).toBeVisible();
});

test('a closed basic draft reopens intact and can be saved', async ({
  page,
}) => {
  await fixture(page);
  await manage(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await page.getByLabel('关注目标').fill('保留的关注目标');
  await page.getByRole('button', { name: '返回内容', exact: true }).click();
  await manage(page);
  await expect(page.getByLabel('关注目标')).toHaveValue('保留的关注目标');
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(page.locator('#topic-management .topic-editor')).toHaveCount(0);
  await expect(page.getByText('保留的关注目标', { exact: true })).toBeVisible();
});

test('custom markup and CSS own the canvas, while data bindings retain saved scope and field projection', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const { queries } = await fixture(page, true);
  const frame = page.frameLocator('.topic-custom-page');
  await expect(
    frame.getByRole('heading', { name: '一项新的研究进展' }),
  ).toBeVisible();
  await expect(frame.locator('body')).not.toContainText('隐藏字段不应显示');
  await expect(page.locator('.topic-workspace-heading')).toBeHidden();
  expect(queries.at(-1)?.get('where')).toBe('{"published":true}');
  await frame.getByRole('textbox', { name: '搜索研究手记' }).fill('新的查询');
  await expect(frame.getByRole('heading', { name: '新的查询' })).toBeVisible();
  expect(queries.at(-1)?.get('where')).toBe('{"published":true}');
  await frame.getByText('关于这份手记', { exact: true }).click();
  await expect(frame.getByText('由我定义的专题介绍。')).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('custom-topic-desktop.png'),
  });
  await manage(page);
  await page.getByRole('button', { name: '返回内容' }).click();
  await expect(frame.getByRole('heading', { name: '新的查询' })).toBeVisible();
});

test('custom pages cannot execute scripts, escape their frame, or load external resources', async ({
  page,
}) => {
  await fixture(page, true);
  await page.route('**/api/topics/' + id, (route) =>
    route.fulfill({
      json: {
        topic: {
          id,
          name: '隔离页面',
          objective: '',
          revision: 1,
          taskIds: [],
          views: [],
          page: {
            html: '<h1>内容可用</h1><script>parent.document.body.dataset.escaped="yes"</script><img src="https://blocked.fixture.example/image"><iframe src="https://blocked.fixture.example/frame"></iframe><a href="javascript:alert(1)">链接</a>',
            css: '@import url(https://blocked.fixture.example/style);',
          },
        },
      },
    }),
  );
  const external: string[] = [];
  await page.route('https://blocked.fixture.example/**', (route) => {
    external.push(route.request().url());
    return route.abort();
  });
  await page.reload();
  const frame = page.frameLocator('.topic-custom-page');
  await expect(frame.getByRole('heading', { name: '内容可用' })).toBeVisible();
  await expect(frame.locator('script, iframe')).toHaveCount(0);
  await expect(frame.getByText('链接')).not.toHaveAttribute('href');
  await expect(page.locator('body')).not.toHaveAttribute('data-escaped');
  expect(external).toEqual([]);
});

test('narrow management has its own usable surface and preserves the content when returning', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, true);
  await expect(
    page
      .frameLocator('.topic-custom-page')
      .getByRole('heading', { name: '一项新的研究进展' }),
  ).toBeVisible();
  await manage(page);
  await expect(page.locator('#main-content')).toHaveAttribute('inert', '');
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await expect(page.getByLabel('专题名称')).toBeVisible();
  await page.getByLabel('专题名称').fill('我的研究手记');
  await page
    .getByRole('button', { name: '保存专题', exact: true })
    .scrollIntoViewIfNeeded();
  expect(
    await page
      .locator('#topic-management')
      .evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath('topic-management-mobile.png'),
  });
  await page.getByRole('button', { name: '返回内容', exact: true }).click();
  await expect(page.locator('#main-content')).not.toHaveAttribute('inert');
  await expect(
    page
      .frameLocator('.topic-custom-page')
      .getByRole('heading', { name: '一项新的研究进展' }),
  ).toBeVisible();
});

test('management navigation and controls stay legible in both themes', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await manage(page);
  await expect(
    page.getByRole('heading', { name: '关注内容', exact: true }),
  ).toBeVisible();
  await auditAcrossThemes(page, info, 'topic-management');
});

test('AI design opens the existing assistant with topic context and leaves sending to the user', async ({
  page,
}) => {
  await fixture(page);
  await manage(page);
  await page.getByRole('button', { name: '改变页面样式', exact: true }).click();
  await expect(page.locator('#chat-input')).toHaveValue(new RegExp(id));
  await expect(page.locator('#chat-input')).toHaveValue(/我的需求：/);
  await expect(page.locator('#chat-input')).toBeFocused();
  await expect(page.locator('#chat-messages')).not.toContainText(
    '帮我设计「我的研究手记」',
  );
  await expect(page.locator('#topic-management')).toBeHidden();
});

test('a late save updates its original topic without reopening management or replacing another page', async ({
  page,
}) => {
  await fixture(page);
  await manage(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await page.getByLabel('专题名称').fill('已保存的研究手记');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/topics', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await gate;
    return route.fallback();
  });
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '正在保存…', exact: true }),
  ).toBeDisabled();
  await page.getByRole('button', { name: '返回内容', exact: true }).click();
  await page.getByRole('button', { name: '系统设置', exact: true }).click();
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/topics',
  );
  release();
  await (await saved).finished();
  await expect(page).toHaveURL(/#settings/);
  await expect(page.locator('#topic-management')).toBeHidden();
  await page.locator(`[data-open-topic="${id}"]`).click();
  await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
    '已保存的研究手记',
  );
});

test('custom page data retries locally and theme changes preserve its mounted search state', async ({
  page,
}) => {
  await fixture(page, true);
  let failed = true;
  await page.route('**/api/tables/notes/rows?**', (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
      : route.fallback(),
  );
  await page.reload();
  const frame = page.frameLocator('.topic-custom-page');
  await expect(
    frame.getByText('内容暂时无法加载。', { exact: false }),
  ).toBeVisible();
  failed = false;
  await frame.getByRole('button', { name: '重试', exact: true }).click();
  await expect(
    frame.getByRole('heading', { name: '一项新的研究进展' }),
  ).toBeVisible();
  await frame.getByRole('textbox', { name: '搜索研究手记' }).fill('保留的搜索');
  await expect(
    frame.getByRole('heading', { name: '保留的搜索' }),
  ).toBeVisible();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(frame.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(
    frame.getByRole('textbox', { name: '搜索研究手记' }),
  ).toHaveValue('保留的搜索');
});

test('page design uses the topic-aware AI conversation on phones', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await manage(page);
  await page.getByRole('button', { name: '改变页面样式', exact: true }).click();
  await expect(page.locator('#chat-input')).toHaveValue(new RegExp(id));
  await expect(page.locator('#chat-input')).toHaveValue(/内容页面/);
});

test('opening management from a platform page retains a working browser Back destination', async ({
  page,
}) => {
  await fixture(page);
  await page.getByRole('button', { name: '系统设置', exact: true }).click();
  await manage(page);
  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL(/#settings/);
  await expect(page.locator('#topic-management')).toBeHidden();
});

test('an empty topic directory returns from management to the creation surface', async ({
  page,
}) => {
  await fixture(page, true);
  await manage(page);
  await page.route('**/api/topics', (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.goto('/#home');
  await expect(
    page.getByRole('heading', {
      name: '把关注的内容，汇集成专题',
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.locator('#topic-management')).toBeHidden();
  await expect(page.locator('.topic-custom-page')).toHaveCount(0);
});

test('reading history keeps working while a closed management draft is retained', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/topics/' + id, (route) =>
    route.fulfill({
      json: {
        topic: {
          id,
          name: '我的研究手记',
          objective: '原有目标',
          revision: 1,
          taskIds: [],
          researchTaskIds: [],
          views: [view, { ...view, id: 'archive', title: '完整手记' }],
        },
      },
    }),
  );
  await page.reload();
  await manage(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await page
    .getByRole('textbox', { name: '关注目标', exact: true })
    .fill('保留的管理草稿');
  await page.getByRole('button', { name: '返回内容', exact: true }).click();
  await page.locator('[data-result-view="archive"]').click();
  await expect(page.locator('[data-result-view="archive"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.goBack();
  await expect(page.locator('[data-result-view="feed"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await manage(page);
  await expect(
    page.getByRole('textbox', { name: '关注目标', exact: true }),
  ).toHaveValue('保留的管理草稿');
});

test('custom page links support native section navigation and SVG anchors without replacing the page', async ({
  page,
}) => {
  await fixture(page, true);
  await page.route('**/api/topics/' + id, (route) =>
    route.fulfill({
      json: {
        topic: {
          id,
          name: '页面导航',
          revision: 1,
          taskIds: [],
          views: [],
          page: {
            html: '<nav><a href="#notes">查看笔记</a></nav><svg width="100" height="30"><a href="https://example.com/notes"><text x="0" y="20">参考资料</text></a></svg><section id="notes"><h1>研究笔记</h1></section>',
            css: '#notes:target{outline:2px solid green}',
          },
        },
      },
    }),
  );
  await page.reload();
  const frame = page.frameLocator('.topic-custom-page');
  await expect(frame.getByRole('heading', { name: '研究笔记' })).toBeVisible();
  await frame.getByRole('link', { name: '查看笔记', exact: true }).click();
  await expect(frame.locator('#notes')).toHaveCSS('outline-width', '2px');
  await expect(frame.locator('svg a')).toHaveAttribute('target', '_blank');
  await expect(frame.getByRole('heading', { name: '研究笔记' })).toBeVisible();
});

for (const width of [320, 900, 901, 1199, 1200, 1920])
  test(`management and content remain usable across the ${width}px boundary`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    await fixture(page, true);
    await manage(page);
    const manager = await page.locator('#topic-management').boundingBox();
    expect(manager!.x).toBeGreaterThanOrEqual(0);
    expect(manager!.x + manager!.width).toBeLessThanOrEqual(width);
    expect(
      await page
        .locator('#topic-management')
        .evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    await page
      .getByRole('button', { name: '修改关注内容', exact: true })
      .focus();
    await page.keyboard.press('Escape');
    await expect(page.locator('#topic-management')).toBeHidden();
    await expect(
      width <= 900
        ? page.locator('.platform-navigation-toggle')
        : page.getByRole('button', {
            name: '管理专题：我的研究手记',
            exact: true,
          }),
    ).toBeFocused();
    await expect(
      page
        .frameLocator('.topic-custom-page')
        .getByRole('heading', { name: '值得持续关注的变化' }),
    ).toBeVisible();
  });

test('custom topic filters, sorting and refresh cannot replace fixed scope or inspect unpublished fields',async({page})=>{
 const {queries}=await fixture(page,true);
 const html=`<section data-topic-view="feed">
 <select data-topic-filter="title"><option value="">All</option><option value="A">A</option></select>
 <select data-topic-filter="published"><option value="false">Private</option></select>
 <select data-topic-filter="private"><option value="secret">Private</option></select>
 <select data-topic-sort><option value="">Default</option><option value="title:desc">Z-A</option><option value="private:asc">Hidden</option></select>
 <button data-topic-reset>Reset</button><button data-topic-refresh>Refresh</button>
 <template><p data-field="title"></p></template></section>`;
 await page.route('**/api/topics/'+id,route=>route.fulfill({json:{topic:{id,name:'Filter test',objective:'',revision:2,taskIds:[],views:[view],page:{html,css:''}}}}));
 await page.reload();
 const frame=page.frameLocator('.topic-custom-page');
 await expect(frame.getByText('一项新的研究进展')).toBeVisible();
 await expect(frame.locator('[data-topic-filter="published"]')).toBeDisabled();
 await expect(frame.locator('[data-topic-filter="private"]')).toBeDisabled();
 await expect(frame.locator('[value="private:asc"]')).toBeDisabled();
 await frame.locator('[data-topic-filter="title"]').selectOption('A');
 await expect.poll(()=>queries.at(-1)?.get('where')).toBe('{"published":true,"title":"A"}');
 await frame.locator('[data-topic-sort]').selectOption('title:desc');
 await expect.poll(()=>queries.at(-1)?.get('sortDirection')).toBe('desc');
 expect(queries.at(-1)?.get('sortField')).toBe('title');
 const count=queries.length;
 await frame.getByText('Refresh').click();
 await expect.poll(()=>queries.length).toBeGreaterThan(count);
 await frame.getByText('Reset').click();
 await expect.poll(()=>queries.at(-1)?.get('where')).toBe('{"published":true}');
 expect(queries.at(-1)?.has('sortField')).toBe(false);
});
