import { openNavigation } from './navigation';
import { expect, test } from '@playwright/test';

test('topics combine input workflows, read configured views, and return from the shared workflow editor', async ({
  page,
}) => {
  const first = '11111111-1111-4111-8111-111111111111';
  const topicId = '22222222-2222-4222-8222-222222222222';
  const next = '33333333-3333-4333-8333-333333333333';
  const workflows = [
    {
      id: first,
      name: '会话处理',
      description: '',
      revision: 1,
      enabled: true,
      nodeCount: 1,
      onCollection: { sourceIds: [], contentKinds: ['message'] },
      lastRun: { id: 'previous-manual', status: 'failed' },
    },
    {
      id: next,
      name: '业务记录处理',
      description: '',
      revision: 1,
      enabled: true,
      nodeCount: 1,
      onTable: { tableId: 'records_v1' },
      lastRun: { id: 'another-manual', status: 'failed' },
    },
  ];
  let saved: Record<string, unknown> = {
    id: topicId,
    name: '运营观察',
    objective: '',
    revision: 1,
    taskIds: [],
    researchTaskIds: [],
    views: [],
  };
  const queries: string[] = [];
  let phrase: string | null = null;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if (url.pathname === '/api/overview')
      return json({ sources: [], serverTime: new Date().toISOString() });
    if (url.pathname === '/api/settings') return json({ language: 'zh' });
    if (url.pathname === '/api/topics' && route.request().method() === 'POST') {
      saved = {
        ...route.request().postDataJSON().definition,
        id: topicId,
        revision: 1,
      };
      return json({ topic: saved });
    }
    if (url.pathname === '/api/topics')
      return json({ items: saved ? [{ ...saved, viewCount: 1 }] : [] });
    if (url.pathname === `/api/topics/${topicId}`)
      return json({ topic: saved });
    if (url.pathname === '/api/tasks')
      return json({
        items: workflows.map((task) => ({
          ...task,
          ...(saved ? { topic: { id: topicId, name: saved.name } } : {}),
        })),
      });
    if (url.pathname === `/api/tasks/${first}`)
      return json({
        task: {
          id: first,
          revision: 1,
          definition: {
            ...workflows[0],
            nodes: [
              {
                id: 'read',
                name: '读取',
                code: 'export default async function () { return null; }',
                dependsOn: [],
                tools: [],
                tables: [],
                mcp: [],
              },
            ],
            input: null,
          },
        },
        runs: [],
      });
    if (url.pathname === '/api/research/tasks') return json({ items: [] });
    if (url.pathname === '/api/tables')
      return json({
        items: [
          {
            id: 'records_v1',
            title: '业务输出',
            schema: { properties: { label: { type: 'string' } } },
          },
        ],
      });
    if (url.pathname === '/api/tables/records_v1/rows') {
      queries.push(url.searchParams.get('where') ?? '');
      phrase = url.searchParams.get('query');
      return json({
        items: phrase
          ? []
          : [{ value: { label: '<img src=x onerror=alert(1)>' } }],
        nextOffset: null,
      });
    }
    return json({ items: [] });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '编辑专题' }).click();
  await page.getByLabel('专题名称').fill('运营观察');
  await page.getByLabel('会话处理').check();
  await page.getByLabel('业务记录处理').check();
  await page.getByRole('button', { name: '添加结果视图' }).click();
  await page.getByLabel('标题', { exact: true }).fill('近期结果');
  await page.getByLabel('显示字段').selectOption('label');
  await page.getByText('筛选条件', { exact: true }).click();
  await page.getByLabel('JSON 字段匹配').fill('{"active":true}');
  await page.getByRole('button', { name: '保存专题' }).click();
  await expect(
    page
      .locator('[data-topic-detail]')
      .getByText('<img src=x onerror=alert(1)>', { exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-topic-rows] img')).toHaveCount(0);
  const health = page.locator('.topic-workflow-warning');
  await expect(health).toContainText('单次失败不停止后续自动处理');
  await health.locator('summary').click();
  await expect(health.getByRole('button')).toHaveCount(2);
  await health.getByRole('button', { name: '会话处理 · 查看记录 →' }).click();
  await expect(page.locator('[data-task-title]')).toHaveText('会话处理');
  workflows[0]!.lastRun.status = 'succeeded';
  workflows[1]!.lastRun.status = 'succeeded';
  await page.getByRole('button', { name: '返回专题' }).click();
  await expect(health).toHaveCount(0);
  expect(queries).toContain('{"active":true}');
  await page
    .getByRole('searchbox', { name: '搜索当前视图' })
    .fill('当前视图的查询');
  await page.getByRole('searchbox', { name: '搜索当前视图' }).press('Enter');
  await expect(page.getByText('没有匹配的结果。')).toBeVisible();
  expect(phrase).toBe('当前视图的查询');
  await page.getByRole('tab', { name: '数据来源', exact: true }).click();
  await expect(
    page.getByText('全部来源 · 消息', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('业务输出', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '会话处理', exact: true }).click();
  await expect(page.locator('[data-task-title]')).toHaveText('会话处理');
  await page.locator('.task-browser > summary').click();
  await page.getByLabel('工作流范围').selectOption(topicId);
  await expect(page.locator('[data-task-list] [data-open-task]')).toHaveCount(
    2,
  );
  await page.getByRole('button', { name: '返回专题' }).click();
  await expect(
    page.getByText('全部来源 · 消息', { exact: true }),
  ).toBeVisible();
});

test('topic results offer a compact browse list and a readable mobile detail', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = '22222222-2222-4222-8222-222222222222';
  const description = '**观察**\n\n' + '可核对的详细记录。'.repeat(120);
  const topic = {
    id,
    name: '观测记录',
    objective: '',
    taskIds: [],
    researchTaskId: null,
    viewCount: 1,
    views: [
      {
        id: 'latest',
        title: '近期记录',
        layout: 'list',
        tableId: 'observations',
        orderBy: { field: 'published', direction: 'desc' },
        requiredField: 'description',
        fields: [
          { key: 'title', label: '标题' },
          { key: 'published', label: '日期', format: 'date' },
          { key: 'description', label: '内容', format: 'markdown' },
        ],
        where: {},
      },
    ],
  };
  let query: URLSearchParams | undefined;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if (url.pathname === '/api/overview')
      return json({ sources: [], serverTime: new Date().toISOString() });
    if (url.pathname === '/api/settings') return json({ language: 'zh' });
    if (url.pathname === '/api/topics') return json({ items: [topic] });
    if (url.pathname === `/api/topics/${id}`) return json({ topic });
    if (url.pathname === '/api/tables/observations/rows') {
      query = url.searchParams;
      return json({
        items: [
          {
            value: {
              title: '最新记录',
              published: '2026-11-25T12:00:00Z',
              description,
            },
          },
        ],
        nextOffset: null,
      });
    }
    return json({ items: [] });
  });
  await page.goto('/');
  await openNavigation(page);
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '观测记录', exact: true })
    .click();
  const row = page.locator('[data-topic-result]');
  const reader = page.locator('[data-topic-detail]');
  await expect(row).toBeVisible();
  await expect(row).not.toContainText(description);
  await expect(row).not.toContainText('T12:00:00');
  await expect(reader).toBeHidden();
  expect(query?.get('requiredField')).toBe('description');
  expect(query?.get('sortField')).toBe('published');
  await row.click();
  await expect(reader.getByRole('heading', { name: '最新记录' })).toBeFocused();
  await expect(reader.locator('.chat-markdown strong')).toHaveText('观察');
  await expect(reader).toContainText('可核对的详细记录。'.repeat(120));
  await expect(row).toBeHidden();
  await page.getByRole('button', { name: '返回结果列表' }).click();
  await expect(row).toBeFocused();
});

test('a topic reader browses ranked stories, follows related reports, and remembers reading choices on mobile', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = '44444444-4444-4444-8444-444444444444';
  const fields = [
    { key: 'title', label: '标题' },
    { key: 'summary', label: '摘要' },
    { key: 'publishedAt', label: '日期', format: 'date' },
    { key: 'url', label: '来源链接' },
  ];
  const view = {
    tableId: 'signals',
    layout: 'list',
    fields,
    reader: {
      identity: 'id',
      original: 'url',
      date: 'publishedAt',
      byline: 'publisher',
      metric: { field: 'rating', label: '评分' },
    },
  };
  const views = [
    {
      ...view,
      id: 'picks',
      title: '精选',
      where: { kind: 'article', pick: true },
      reader: {
        ...view.reader,
        highlight: 'trend',
        filter: {
          field: 'category',
          label: '分类筛选',
          values: ['研究', '行业'],
        },
      },
    },
    { ...view, id: 'all', title: '全部动态', where: { kind: 'article' } },
    {
      ...view,
      id: 'trend',
      title: '热点榜',
      where: { kind: 'event' },
      reader: {
        ...view.reader,
        mode: 'ranking',
        related: { view: 'all', localField: 'groupId', remoteField: 'groupId' },
      },
    },
  ];
  const publishedAt = '2026-11-26T01:00:00.000Z';
  const items = [
    {
      key: 'a',
      value: {
        id: 'article-a',
        groupId: 'group-1',
        kind: 'article',
        pick: true,
        title: '实验室公开评测方法',
        summary: '可复现的数据与方法。',
        publishedAt,
        url: 'https://example.org/a',
        category: '研究',
        publisher: '实验室',
        rating: 81,
      },
    },
    {
      key: 'b',
      value: {
        id: 'article-b',
        groupId: 'group-1',
        kind: 'article',
        pick: false,
        title: '同行补充评测结果',
        publishedAt,
        url: 'https://example.org/b',
        category: '研究',
        publisher: '研究通讯',
        rating: 73,
      },
    },
    {
      key: 'e',
      value: {
        id: 'event-a',
        groupId: 'group-1',
        kind: 'event',
        title: '新评测发布',
        summary: '两篇报道追踪同一事件。',
        publishedAt,
      },
    },
  ];
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/overview')
      return route.fulfill({
        json: { sources: [], serverTime: new Date().toISOString() },
      });
    if (url.pathname === '/api/settings')
      return route.fulfill({ json: { language: 'zh' } });
    if (url.pathname === '/api/tasks')
      return route.fulfill({ json: { items: [] } });
    if (url.pathname === '/api/topics')
      return route.fulfill({
        json: { items: [{ id, name: '研究简报', taskIds: [], viewCount: 3 }] },
      });
    if (url.pathname === '/api/topics/' + id)
      return route.fulfill({
        json: { topic: { id, name: '研究简报', taskIds: [], views } },
      });
    const filter = JSON.parse(url.searchParams.get('where') ?? '{}') as Record<
      string,
      unknown
    >;
    const query = url.searchParams.get('query');
    const matches = items.filter(
      ({ value }) =>
        Object.entries(filter).every(
          ([key, v]) => (value as Record<string, unknown>)[key] === v,
        ) &&
        (!query || value.title.includes(query)),
    );
    return route.fulfill({ json: { items: matches, nextOffset: null } });
  });
  await page.goto('/?reader=' + id);
  await expect(page.locator('[data-result-view="picks"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.getByRole('link', { name: '新评测发布', exact: true }).click();
  await expect(page.getByRole('heading', { name: '报道时间线' })).toBeVisible();
  await expect(
    page.getByRole('link', { name: '同行补充评测结果', exact: true }),
  ).toBeVisible();
  await page
    .getByRole('combobox', { name: '报道来源' })
    .selectOption('研究通讯');
  await expect(page.locator('[data-reports] .reader-card')).toHaveCount(1);
  await expect(page.locator('[data-reports]')).toContainText('评分 73');
  await page.getByRole('combobox', { name: '报道排序' }).selectOption('asc');
  await page.getByRole('combobox', { name: '报道来源' }).selectOption('');
  await page
    .getByRole('link', { name: '实验室公开评测方法', exact: true })
    .click();
  const detail = page.locator('.reader-detail');
  await expect(detail.getByRole('link', { name: '原文' })).toHaveAttribute(
    'href',
    'https://example.org/a',
  );
  await detail
    .getByRole('button', { name: '加入稍后阅读', exact: true })
    .click();
  await page.getByRole('button', { name: '稍后阅读', exact: true }).click();
  await expect(
    page.getByRole('link', { name: '实验室公开评测方法', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '精选', exact: true }).click();
  const day = page.locator('.reader-day').first();
  await day.locator('summary').click();
  await expect(
    page.getByRole('link', { name: '实验室公开评测方法', exact: true }),
  ).toBeHidden();
  await day.locator('summary').click();
  await page.getByRole('link', { name: '只看未读', exact: true }).click();
  await expect(page.getByText('此页暂无内容。')).toBeVisible();
  await page.getByRole('link', { name: '显示全部', exact: true }).click();
  await page.getByRole('link', { name: '行业', exact: true }).click();
  await expect(page.getByText('此页暂无内容。')).toBeVisible();
  await page.getByRole('link', { name: '全部分类', exact: true }).click();
  await expect(
    page.getByRole('link', { name: '全部分类', exact: true }),
  ).toHaveAttribute('aria-current', 'true');
  await page.getByRole('searchbox').fill('没有出现的词');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await expect(page.getByText('没有匹配的结果。')).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test('a briefing reader opens the latest issue and follows dated archive links', async ({
  page,
}) => {
  const id = '44444444-4444-4444-8444-444444444444';
  const issues = ['2026-11-26', '2026-11-25'].map((date) => ({
    key: date,
    value: {
      id: date,
      title: date + ' · 观察简报',
      date: date + 'T00:00:00.000Z',
      summary: '本期概览',
      body: '### 研究进展\n\n正文来自已发布记录。\n\n### 实际应用\n\n应用记录。',
    },
  }));
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/overview')
      return route.fulfill({
        json: { sources: [], serverTime: new Date().toISOString() },
      });
    if (url.pathname === '/api/settings')
      return route.fulfill({ json: { language: 'zh' } });
    if (url.pathname === '/api/tasks')
      return route.fulfill({ json: { items: [] } });
    if (url.pathname === '/api/topics')
      return route.fulfill({
        json: { items: [{ id, name: '研究简报', taskIds: [], viewCount: 3 }] },
      });
    if (url.pathname === '/api/topics/' + id)
      return route.fulfill({
        json: {
          topic: {
            id,
            name: '观察简报',
            taskIds: [],
            views: [
              {
                id: 'issues',
                title: '日报',
                tableId: 'issues',
                where: {},
                fields: [
                  { key: 'title', label: '刊期' },
                  { key: 'summary', label: '摘要' },
                  { key: 'body', label: '内容', format: 'markdown' },
                ],
                reader: {
                  mode: 'briefing',
                  identity: 'id',
                  date: 'date',
                  summary: 'summary',
                },
              },
            ],
          },
        },
      });
    if (url.pathname === '/api/topics')
      return route.fulfill({ json: { items: [] } });
    const where = JSON.parse(url.searchParams.get('where') ?? '{}');
    return route.fulfill({
      json: {
        items: issues.filter(
          (issue) => !where.id || issue.value.id === where.id,
        ),
        nextOffset: null,
      },
    });
  });
  await page.goto('/?reader=' + id);
  await expect(page.locator('.reader-detail h2')).toHaveText(
    '2026-11-26 · 观察简报',
  );
  await expect(
    page.getByRole('navigation', { name: '本期目录' }),
  ).toBeVisible();
  await page
    .getByRole('navigation', { name: '往期刊物' })
    .getByRole('link', { name: '11月25日' })
    .click();
  await expect(page.locator('.reader-detail h2')).toHaveText(
    '2026-11-25 · 观察简报',
  );
});

test('creates multiple discoveries alongside linked tasks from the topic editor', async ({
  page,
}) => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const existing = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    name: '现有信源任务',
    enabled: false,
  };
  const at = new Date().toISOString();
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const reply = (json: unknown) => route.fulfill({ json });
    if (path === '/api/settings') return reply({ language: 'zh' });
    if (path === '/api/overview') return reply({ sources: [], serverTime: at });
    if (path === '/api/research/tasks') return reply({ items: [existing] });
    if (path === '/api/research/topic-plan') {
      expect(request.postDataJSON()).toEqual({
        name: '政策观察',
        objective: '跟踪官方消息',
      });
      return reply({
        reuse: [existing.id],
        drafts: [
          {
            name: '原文目录',
            objective: '整理研究机构目录',
            mode: 'find',
            intervalSeconds: 604800,
            guidance: '核对机构原文',
          },
        ],
      });
    }
    if (path === '/api/topics' && request.method() === 'POST') {
      const { definition, newResearchTasks } = request.postDataJSON();
      expect(definition.researchTaskIds).toEqual([existing.id]);
      expect(newResearchTasks).toEqual([
        {
          name: '发布渠道',
          objective: '跟踪官方消息',
          mode: 'collect',
          enabled: true,
          intervalSeconds: 86400,
        },
        {
          name: '原文目录',
          objective: '整理研究机构目录',
          guidance: '核对机构原文',
          mode: 'find',
          enabled: false,
          intervalSeconds: 604800,
        },
      ]);
      const researchTasks = [
        existing,
        ...newResearchTasks.map(
          (task: { name: string; enabled: boolean }, index: number) => ({
            ...task,
            id: 'new-' + index,
          }),
        ),
      ];
      return reply({
        topic: {
          ...definition,
          id,
          revision: 1,
          researchTaskIds: researchTasks.map((task) => task.id),
          researchTasks,
        },
      });
    }
    if (path === '/api/topics')
      return reply({
        items: [
          {
            id,
            name: '政策观察',
            objective: '',
            revision: 1,
            taskIds: [],
            viewCount: 0,
          },
        ],
      });
    if (path === `/api/topics/${id}`)
      return reply({
        topic: {
          id,
          name: '政策观察',
          objective: '',
          revision: 1,
          taskIds: [],
          researchTaskIds: [],
          views: [],
        },
      });
    return reply({ items: [] });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '编辑专题' }).click();
  await page.getByLabel('专题名称').fill('政策观察');
  await page.getByLabel('关注目标').fill('跟踪官方消息');
  const add = page.getByRole('button', { name: '添加新发现任务' });
  await add.click();
  const drafts = page.locator('[data-discovery-config]');
  await expect(drafts.nth(0).getByLabel('要找什么')).toHaveValue(
    '跟踪官方消息',
  );
  await drafts.nth(0).getByLabel('任务名称').fill('发布渠道');
  await drafts.nth(0).getByLabel('启用定时发现').check();
  await drafts.nth(0).getByLabel('定时间隔').selectOption('86400');
  await page.getByRole('button', { name: '根据目标建议任务' }).click();
  await expect(drafts.nth(1).getByLabel('任务名称')).toHaveValue('原文目录');
  await expect(drafts.nth(1).getByLabel('处理方式')).toHaveValue('find');
  await expect(page.getByLabel(existing.name)).toBeChecked();
  await page.getByRole('button', { name: '保存专题' }).click();
  for (const name of [existing.name, '发布渠道', '原文目录'])
    await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
});

test('new topic directly opens a dedicated AI conversation and normal chats retain generic suggestions', async ({
  page,
}) => {
  const messages: string[] = [];
  const purposes: string[] = [];
  await page.route('**/api/**', (route) => {
    const req = route.request();
    if (req.url().endsWith('/agent/chat/stream')) {
      messages.push(req.postDataJSON().message);
      purposes.push(req.postDataJSON().purpose);
      return route.fulfill({
        headers: {
          'content-type': 'text/event-stream',
          'x-vercel-ai-ui-message-stream': 'v1',
          'x-conversation-id': 'topic-conversation',
        },
        body: 'data: {"type":"start","messageId":"reply"}\n\ndata: {"type":"finish","finishReason":"stop"}\n\ndata: [DONE]\n\n',
      });
    }
    return route.fulfill({
      json: req.url().endsWith('/settings')
        ? { language: 'zh' }
        : req.url().endsWith('/overview')
          ? { sources: [] }
          : { items: [] },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '新建专题', exact: true }).click();
  await expect(page.locator('#chat-page')).toBeVisible();
  await expect(page.locator('[data-topic-requirement]')).toHaveCount(0);
  await expect(page.locator('#chat-input')).toHaveValue('');
  await expect(page.locator('#chat-input')).toHaveAttribute(
    'placeholder',
    /期望结果/,
  );
  await expect(
    page.getByRole('button', { name: '帮我梳理专题需求', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '查看可复用的专题和任务', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '列出所有来源', exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole('button', { name: '查看可复用的专题和任务', exact: true })
    .click();
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toBe('查看可复用的专题和任务');
  expect(purposes[0]).toBe('topic');
  await expect
    .poll(() =>
      page.evaluate(() =>
        localStorage.getItem('omniweaver.chatPurpose:topic-conversation'),
      ),
    )
    .toBe('topic');
  await page.getByRole('button', { name: '新对话', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '列出所有来源', exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-topic-chat]')).toHaveCount(0);
});
