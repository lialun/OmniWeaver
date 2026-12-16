import {
  zoomTest,
  nativeZoomScreenshot,
  expectZoomControl,
} from './browser-zoom';
import { openNavigation } from './navigation';
import { test, expect, type Page } from '@playwright/test';
import { auditAcrossThemes, assertAccessible } from './accessibility-check';
const taskId = '11111111-1111-4111-8111-111111111111',
  runId = '22222222-2222-4222-8222-222222222222',
  convId = '33333333-3333-4333-8333-333333333333';
const definition = {
  name: '信息摘要',
  description: '',
  enabled: false,
  intervalSeconds: 86400,
  timeoutSeconds: 600,
  input: null,
  nodes: [
    {
      id: 'read',
      name: '读取条目',
      description: '',
      dependsOn: [],
      code: 'export default async function() { return []; }',
      tools: [],
      mcp: [],
      timeoutSeconds: 300,
    },
    {
      id: 'summarize',
      name: '生成摘要',
      description: '',
      dependsOn: ['read'],
      code: 'export default async function() { return "摘要"; }',
      tools: [],
      mcp: [],
      timeoutSeconds: 300,
    },
  ],
};
async function fixture(page: Page, withHistory = false, language = 'zh') {
  let task = {
    id: taskId,
    revision: 1,
    definition: structuredClone(definition),
    nextRunAt: new Date().toISOString(),
  };
  let running = false,
    cancelled = false;
  let events: Array<{ name: string; status: string; startedAt?: string }> = [
    { name: 'ai.run', status: 'succeeded' },
  ];
  let runs: unknown[] = [];
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route('**/api/**', async (route) => {
    const req = route.request(),
      u = new URL(req.url()),
      path = u.pathname;
    const reply = (v: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(v),
      });
    if (
      (path.startsWith('/api/tasks') ||
        path.startsWith('/api/task-runs') ||
        path.startsWith('/api/task-mcp')) &&
      req.headers()['x-omniweaver-ui'] !== '1'
    )
      return route.fulfill({ status: 403, body: 'Forbidden' });
    if (path === '/api/overview' || path === '/api/sources/catalog')
      return reply({ sources: [], serverTime: new Date().toISOString() });
    if(path==='/api/applications')return reply({revision:1,items:[
      {id:'collection',state:'enabled',views:['source.list'],requires:[]},
      {id:'topics',state:'enabled',views:['topic.directory'],requires:[]}
    ],toolLabels:{tasks_save:{title:'保存工作流'}},chatResults:{tasks_save:'workflow'}});
    if (path === '/api/settings') return reply({ language });
    if (path === '/api/tasks')
      return reply({
        items: [
          {
            id: taskId,
            revision: task.revision,
            name: task.definition.name,
            enabled: task.definition.enabled,
            nodeCount: task.definition.nodes.length,
          },
        ],
      });
    if (path === `/api/tasks/${taskId}`) {
      if (req.method() === 'PUT') {
        const v = req.postDataJSON();
        requests.push({ path, method: 'PUT', body: v });
        if (v.revision !== task.revision)
          return reply({ error: 'TASK_REVISION_CONFLICT' }, 409);
        task = {
          ...task,
          revision: task.revision + 1,
          definition: v.definition,
        };
      }
      return reply({ task, runs });
    }
    if (path === `/api/tasks/${taskId}/run`) {
      requests.push({ path, method: req.method(), body: req.postDataJSON() });
      running = true;
      runs = [
        {
          id: runId,
          revision: task.revision,
          definition: structuredClone(task.definition),
          steps: [],
          status: 'running',
          errorCode: null,
          startedAt: new Date().toISOString(),
        },
      ];
      return reply({ taskId, runId, revision: task.revision }, 202);
    }
    if (path === `/api/task-runs/${runId}/cancel`) {
      running = false;
      cancelled = true;
      return reply({ cancellationRequested: true });
    }
    if (path === `/api/task-runs/${runId}`)
      return reply({
        run: {
          id: runId,
          revision: 1,
          definition,
          status: running ? 'running' : cancelled ? 'cancelled' : 'succeeded',
          errorCode: null,
          startedAt: new Date().toISOString(),
          steps: definition.nodes.map((n) => ({
            nodeId: n.id,
            status: running ? 'running' : 'succeeded',
            input: { example: '输入' },
            output: '实际摘要输出',
            errorCode: null,
            events,
          })),
        },
        results:
          running || cancelled
            ? []
            : [
                {
                  id: 'r1',
                  title: '今日摘要',
                  content: '**摘要已保存** [原文](https://example.com)',
                },
              ],
      });
    if (path === '/api/agent/conversations')
      return reply({
        items: withHistory
          ? [
              {
                id: convId,
                kind: 'internal_chat',
                status: 'completed',
                title: '创建摘要任务',
                sourceId: null,
                updatedAt: new Date().toISOString(),
                messageCount: 1,
              },
            ]
          : [],
      });
    if (path === `/api/agent/conversations/${convId}`)
      return reply({
        conversation: {
          id: convId,
          kind: 'internal_chat',
          status: 'completed',
        },
        messages: [
          {
            role: 'assistant',
            content: {
              uiMessage: {
                id: 'm1',
                role: 'assistant',
                parts: [
                  {
                    type: 'tool-platform_tool_call',
                    toolCallId: 'c1',
                    state: 'output-available',
                    input: { name: 'tasks_save', input: {} },
                    output: { taskId, revision: 1 },
                  },
                  { type: 'text', text: '任务已创建。' },
                ],
              },
            },
          },
        ],
      });
    if (path.startsWith('/api/agent/conversations/'))
      return reply({ error: 'CONVERSATION_NOT_FOUND' }, 404);
    if (path === '/api/agent/chat/stream') {
      requests.push({ path, method: req.method(), body: req.postDataJSON() });
      const chunks = [
        { type: 'start', messageId: 'message-stream' },
        { type: 'start-step' },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: '已了解你的修改要求。' },
        { type: 'text-end', id: 't' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ];
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-vercel-ai-ui-message-stream': 'v1',
          'x-conversation-id': convId,
        },
        body:
          chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') +
          'data: [DONE]\n\n',
      });
    }
    return reply({});
  });
  return {
    requests,
    complete: () => {
      running = false;
    },
    setEvents: (value: typeof events) => {
      events = value;
    },
    externalEdit: () => {
      task = {
        ...task,
        revision: task.revision + 1,
        definition: { ...task.definition, name: '外部修改后的任务' },
      };
    },
  };
}

for (const language of ['zh', 'en'])
  for (const draftType of ['code', 'node-model'] as const) {
    test(`${language} cancelling language change retains the ${draftType} workflow draft`, async ({
      page,
    }) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await fixture(page, false, language);
      let languageWrites = 0;
      await page.route('**/api/settings/language', async (route) => {
        languageWrites++;
        await route.fulfill({
          json: { language: route.request().postDataJSON().language },
        });
      });
      await page.goto('/#tasks');
      await page.locator('[data-workspace-mode="detail"]').click();
      const card = page.locator('[data-task-flow] .task-card');
      await card.locator('[data-node="summarize"]').click();
      if (draftType === 'code') {
        await card.locator('[data-inspector-tab="code"]').first().click();
        await card
          .locator('[data-edit-code]')
          .fill('export default async function() { return "locale draft"; }');
        await page.locator('#nav-settings').click();
      } else {
        await card.locator('.task-step-model > summary').click();
        const model = card.locator(
          '[data-model-node="summarize"] [data-model-choice]',
        );
        await expect(model).toBeEnabled();
        await model.selectOption('advanced');
        await card.locator('[data-node="read"]').click();
        await expect(card.locator('[data-model-node="summarize"]')).toHaveCount(
          0,
        );
      }
      let confirmations = 0;
      page.on('dialog', async (dialog) => {
        confirmations++;
        await dialog.dismiss();
      });
      await page
        .locator('#nav-language')
        .selectOption(language === 'zh' ? 'en' : 'zh');
      await expect.poll(() => confirmations).toBe(1);
      if (draftType === 'code') {
        await page.locator('#nav-tasks').click();
        await expect(card.locator('[data-edit-code]')).toHaveValue(
          'export default async function() { return "locale draft"; }',
        );
      } else {
        await card.locator('[data-node="summarize"]').click();
        await expect(
          card.locator('[data-model-node="summarize"] [data-model-choice]'),
        ).toHaveValue('advanced');
      }
      expect(languageWrites).toBe(0);
    });
  }

test('HTTP clients boot and submit valid task IDs without crypto.randomUUID', async ({
  page,
}) => {
  const f = await fixture(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(Crypto.prototype, 'randomUUID', {
      configurable: true,
      value: undefined,
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.getByRole('heading', { name: '信息摘要' })).toBeVisible();
  await expect(card.locator('.react-flow')).toHaveCount(1);
  await card.getByRole('button', { name: '运行当前版本' }).click();
  await expect(card.locator('[data-task-state]')).toContainText('运行中');
  const request = f.requests.find((request) => request.path.endsWith('/run'));
  expect((request?.body as { requestId: string }).requestId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(errors).toEqual([]);
});

test('task management opens the shared chat graph, edits a node, runs and shows persisted results', async ({
  page,
}) => {
  const f = await fixture(page);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await expect(page.locator('[data-open-task]')).toHaveCount(1);
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.getByRole('heading', { name: '信息摘要' })).toBeVisible();
  await expect(card.locator('.task-node')).toHaveCount(2);
  await expect(
    card.locator('.task-graph .flow-edge .react-flow__edge-path'),
  ).toHaveCount(3);
  await expect(card.locator('.task-trigger')).toContainText('手动触发');
  // A path in the DOM is insufficient: legacy SVG sizing previously hid every edge.
  const edgesVisible = await card
    .locator('.react-flow__edge-path')
    .evaluateAll((paths) =>
      paths.every((path) => {
        const svg = path.closest('svg')!.getBoundingClientRect();
        return (
          svg.width > 0 &&
          svg.height > 0 &&
          getComputedStyle(path).stroke !== 'none'
        );
      }),
    );
  expect(edgesVisible).toBe(true);
  const trigger = await card.locator('.task-trigger').boundingBox();
  const read = await card.locator('[data-node="read"]').boundingBox();
  expect(trigger!.x + trigger!.width).toBeLessThan(read!.x);
  await card.locator('[data-node="summarize"]').click();
  // Selection elevates connected SVGs; labels must still paint above those lines.
  expect(
    await card
      .locator('.react-flow__edgelabel-renderer')
      .evaluate(
        (el) =>
          Number(getComputedStyle(el).zIndex) >
          Math.max(
            ...Array.from(
              el.parentElement!.querySelectorAll('.react-flow__edges svg'),
              (svg) => Number(getComputedStyle(svg).zIndex) || 0,
            ),
          ),
      ),
  ).toBe(true);
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card
    .locator('[data-task-editor] summary')
    .filter({ hasText: '允许的能力' })
    .click();
  await card
    .locator('[data-edit-code]')
    .fill('export default async function() { return "改过的摘要"; }');
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 2');
  expect(
    (f.requests[0].body as { definition: typeof definition }).definition
      .nodes[1].dependsOn,
  ).toEqual(['read']);
  await card.getByRole('button', { name: '运行当前版本' }).click();
  await expect(card.locator('[data-task-state]')).toContainText('运行中');
  f.complete();
  await expect(card.locator('[data-task-state]')).toContainText('已完成', {
    timeout: 6000,
  });
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card.locator('[data-inspector-tab="output"]').first().click();
  await expect(card.locator('[data-task-output]')).toContainText(
    '实际摘要输出',
  );
  await expect(card.locator('[data-task-results]')).toContainText('摘要已保存');
  await card.getByRole('button', { name: '返回运行记录' }).click();
  await expect(card.locator('[data-task-run-list]')).toBeVisible();
  await expect(card.locator('[data-task-results]')).toBeHidden();
  expect(errors).toEqual([]);
});

test('reloaded tool history produces native cards; stream rerenders preserve node DOM and unsaved input', async ({
  page,
}) => {
  await page.addInitScript(
    (id) => localStorage.setItem('omniweaver.chatConversation', id),
    convId,
  );
  await fixture(page, true);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话', exact: true }).click();
  const card = page.locator('#chat-messages .task-card');
  await expect(card).toBeVisible();
  await expect(page.getByRole('region', { name: '操作进展' })).toContainText(
    '保存工作流',
  );
  await expect(page.getByRole('region', { name: '操作进展' })).toContainText(
    '成功',
  );
  await card.locator('[data-canvas-fit]').click();
  await card.locator('[data-node="summarize"]').click();
  await card.locator('.task-step-model > summary').click();
  await expect(
    card.locator('[data-node-model-settings] [data-model-choice]'),
  ).toBeVisible();

  await card.locator('[data-inspector-tab="code"]').first().click();
  const input = card.locator('[data-edit-name]');
  await input.fill('尚未保存的新名称');
  const element = await input.elementHandle();
  await page.locator('#chat-input').fill('解释一下这个任务');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-stop')).toBeHidden();
  await expect(input).toHaveValue('尚未保存的新名称');
  expect(await element!.evaluate((el) => el.isConnected)).toBe(true);
});

test('AI adjustment uses the whole workflow even with a step selected; stale code edits remain protected', async ({
  page,
}) => {
  const f = await fixture(page);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await expect(page.locator('[data-open-task]')).toHaveCount(1);
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await expect(
    card.locator('[data-action="ask-node"], [data-action="schedule"]'),
  ).toHaveCount(0);
  await card.getByRole('button', { name: '提出工作流调整需求' }).click();
  await expect(page.locator('#chat-input')).toBeFocused();
  await expect(page.locator('#chat-input')).toHaveValue('');
  await page.locator('#chat-input').fill('让这条工作流保留原文链接并缩短摘要');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-stop')).toBeHidden();
  expect(f.requests.at(-1)?.body).toMatchObject({
    message: '让这条工作流保留原文链接并缩短摘要',
    taskContext: { taskId, revision: 1, action: 'adjust-workflow' },
  });
  expect(JSON.stringify(f.requests.at(-1)?.body)).not.toContain('nodeId');
  await card.locator('[data-edit-name]').fill('本地编辑');
  f.externalEdit();
  await expect(card.locator('[data-task-title]')).toHaveText(
    '外部修改后的任务',
    { timeout: 6000 },
  );
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await expect(card.locator('[data-task-error]')).toContainText(
    'TASK_REVISION_CONFLICT',
  );
  await expect(card.locator('[data-task-error]')).toContainText(
    '你的更改已保留',
  );
  await card.locator('[data-task-error] summary').click();
  await expect(card.locator('[data-task-error] code')).toHaveText(
    'TASK_REVISION_CONFLICT',
  );
  await expect(card.locator('[data-edit-name]')).toHaveValue('本地编辑');
});

for (const width of [320, 768, 1920])
  test(`task graph scrolls inside the card at ${width}px without overflowing the page`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    await page.goto('/');
    await openNavigation(page);
    await page.getByRole('button', { name: '工作流', exact: true }).click();
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    await expect(page.locator('[data-open-task]')).toHaveCount(1);
    const heading = await page
      .locator('#tasks-page .task-page-heading')
      .boundingBox();
    expect(heading!.height).toBeLessThan(110);
    const card = page.locator('[data-task-flow] .task-card');
    await expect(card.locator('.task-node')).toHaveCount(2);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    const scroll = card.locator('.task-graph-scroll');
    if (await scroll.evaluate((el) => el.scrollWidth > el.clientWidth)) {
      await scroll.evaluate((el) => {
        el.scrollLeft = 100;
      });
      expect(await scroll.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    }
    await card.locator('[data-node="read"]').press('Enter');
    const panel = card.locator('[data-task-detail]');
    await expect(panel).toBeVisible();
    const viewportBox = (await scroll.boundingBox())!;
    const panelBox = (await panel.boundingBox())!;
    expect(
      panelBox.x >= viewportBox.x + viewportBox.width - 1 ||
        panelBox.y >= viewportBox.y + viewportBox.height - 1,
    ).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`task-${width}.png`) });
  });

test('a task card keeps its mounted editor while the same assistant message continues streaming', async ({
  page,
}) => {
  await fixture(page);
  await page.addInitScript(
    ({ taskId, convId }) => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (!String(input).includes('/api/agent/chat/stream'))
          return original(input, init);
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (part: unknown) =>
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify(part)}\n\n`),
              );
            send({ type: 'start', messageId: 'stream-with-task-card' });
            send({ type: 'start-step' });
            send({
              type: 'tool-input-start',
              toolCallId: 'create-task',
              toolName: 'platform_tool_call',
            });
            send({
              type: 'tool-input-available',
              toolCallId: 'create-task',
              toolName: 'platform_tool_call',
              input: { name: 'tasks_save', input: {} },
            });
            send({
              type: 'tool-output-available',
              toolCallId: 'create-task',
              output: { taskId, revision: 1 },
            });
            send({ type: 'text-start', id: 'answer' });
            send({ type: 'text-delta', id: 'answer', delta: '任务已经创建，' });
            setTimeout(() => {
              send({
                type: 'text-delta',
                id: 'answer',
                delta: '你可以继续编辑步骤。',
              });
              send({ type: 'text-end', id: 'answer' });
              send({ type: 'finish-step' });
              send({ type: 'finish', finishReason: 'stop' });
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            }, 4000);
          },
        });
        return new Response(stream, {
          headers: {
            'content-type': 'text/event-stream',
            'x-vercel-ai-ui-message-stream': 'v1',
            'x-conversation-id': convId,
          },
        });
      };
    },
    { taskId, convId },
  );
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话', exact: true }).click();
  await page.locator('#chat-input').fill('创建摘要任务');
  await page.locator('#chat-send').click();
  const card = page.locator('#chat-messages .task-card');
  await card.locator('[data-canvas-fit]').click();
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  const input = card.locator('[data-edit-name]');
  await input.fill('流式输出期间的编辑');
  await input.evaluate((element: HTMLInputElement) =>
    element.setSelectionRange(2, 6),
  );
  const original = await input.elementHandle();
  await expect(page.locator('#chat-messages')).toContainText(
    '你可以继续编辑步骤。',
    { timeout: 7000 },
  );
  await expect(input).toHaveValue('流式输出期间的编辑');
  expect(
    await original!.evaluate(
      (element) => element === document.querySelector('[data-edit-name]'),
    ),
  ).toBe(true);
  await expect(input).toBeFocused();
  expect(
    await input.evaluate((element: HTMLInputElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([2, 6]);
});

const singleId = '44444444-4444-4444-8444-444444444444';
async function withTaskBrowser(page: Page) {
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: taskId,
            name: '信息摘要',
            description: '最新内容加工',
            revision: 1,
            nodeCount: 2,
            enabled: false,
            lastRun: null,
          },
          {
            id: singleId,
            name: '日报助手',
            description: '每天生成日报',
            revision: 1,
            nodeCount: 1,
            enabled: true,
            lastRun: { status: 'failed' },
          },
        ],
      },
    }),
  );
  await page.route(`**/api/tasks/${singleId}`, (route) =>
    route.fulfill({
      json: {
        task: {
          id: singleId,
          revision: 1,
          definition: {
            ...definition,
            name: '日报助手',
            enabled: true,
            nodes: [definition.nodes[0]],
          },
          nextRunAt: new Date().toISOString(),
        },
        runs: [],
      },
    }),
  );
}

test('task workspace categories, search and independent filters keep the selected flow available', async ({
  page,
}) => {
  await fixture(page);
  await withTaskBrowser(page);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await expect(page.locator('#nav-tasks')).toHaveClass(/active/);
  await expect(page.locator('#chat-page')).toBeHidden();
  await expect(page.locator('[data-open-task]')).toHaveCount(2);
  await page.locator('#tasks-page .task-browser > summary').click();
  await page.locator('[data-task-category="single"]').click();
  await expect(page.locator('[data-open-task]')).toHaveCount(1);
  await page.locator(`[data-open-task="${singleId}"]`).click();
  await expect(page.locator('[data-task-flow] .task-node')).toHaveCount(1);
  await expect(page.locator('[data-task-scope]')).toContainText('日报助手');
  await page.locator('[data-task-category="all"]').click();
  await page.getByRole('searchbox', { name: '搜索任务' }).fill('内容加工');
  await expect(page.locator('[data-open-task]')).toHaveCount(1);
  await expect(page.locator('[data-task-flow] [data-task-title]')).toHaveText(
    '日报助手',
  );
  await page.getByRole('searchbox', { name: '搜索任务' }).fill('');
  await page
    .getByRole('combobox', { name: '运行方式', exact: true })
    .selectOption('scheduled');
  await page
    .getByRole('combobox', { name: '最近运行状态' })
    .selectOption('failed');
  await expect(page.locator('[data-open-task]')).toHaveCount(1);
  await expect(page.locator('[data-open-task]')).toContainText('日报助手');
  await page
    .getByRole('combobox', { name: '最近运行状态' })
    .selectOption('succeeded');
  await expect(page.locator('.task-list-empty')).toContainText(
    '没有符合筛选条件',
  );
});

test('task switching preserves code edits and independent chat drafts; both entry points share conversation context', async ({
  page,
}) => {
  const f = await fixture(page);
  await withTaskBrowser(page);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话', exact: true }).click();
  await page.locator('#chat-input').fill('普通对话的草稿');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card.locator('[data-edit-name]').fill('尚未保存的步骤');
  await page.getByRole('button', { name: '展开助手', exact: true }).click();
  await page.locator('#chat-input').fill('把摘要改得简短一些');
  await page.locator('#tasks-page .task-browser > summary').click();
  await page.locator(`[data-open-task="${singleId}"]`).click();
  await expect(page.locator('#chat-input')).toHaveValue('');
  await page.locator('#chat-input').fill('另一个任务的草稿');
  await page.locator(`[data-open-task="${taskId}"]`).click();
  await expect(page.locator('#chat-input')).toHaveValue('把摘要改得简短一些');
  await expect(card.locator('[data-edit-name]')).toHaveValue('尚未保存的步骤');
  await page.locator('#chat-send').click();
  await expect(page.locator('#toast')).toContainText('未保存');
  expect(
    f.requests.filter((r) => r.path.endsWith('/chat/stream')),
  ).toHaveLength(0);
  await card.locator('[data-action="refresh"]').click();
  await expect(card.locator('[data-edit-name]')).toHaveValue('尚未保存的步骤');
  await expect(card.locator('[data-task-draft]')).toContainText(
    '有未保存的更改',
  );
  await card.getByRole('button', { name: '放弃更改', exact: true }).click();
  await expect(card.locator('[data-task-draft]')).toBeHidden();
  await expect(card.locator('[data-edit-name]')).toHaveValue('生成摘要');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-messages')).toContainText(
    '已了解你的修改要求',
  );
  expect(
    f.requests.find((r) => r.path.endsWith('/chat/stream'))?.body,
  ).toMatchObject({
    taskContext: { taskId, revision: 1, action: 'adjust-workflow' },
  });
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话', exact: true }).click();
  await expect(page.locator('#chat-input')).toHaveValue('普通对话的草稿');
  await expect(page.locator('#chat-messages')).not.toContainText(
    '已了解你的修改要求',
  );
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await expect(page.locator('#chat-messages')).toContainText(
    '已了解你的修改要求',
  );
  await page.getByRole('button', { name: '在 AI 对话中继续' }).click();
  await expect(page).toHaveURL(/#chat$/);
  await expect(page.locator('#tasks-page')).toBeHidden();
  await expect(page.locator('#chat-messages')).toContainText(
    '已了解你的修改要求',
  );
  await page.locator('#chat-input').fill('保留原文链接');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-stop')).toBeHidden();
  expect(f.requests.at(-1)?.body).toMatchObject({
    conversationId: convId,
    taskContext: { taskId, action: 'adjust-workflow' },
  });
  await page.goBack();
  await expect(page).toHaveURL(new RegExp('#tasks/' + taskId + '$'));
  await expect(page.locator('[data-task-flow] .task-card')).toBeVisible();
});

test('a task reply that starts after switching tasks stays attached to its original task', async ({
  page,
}) => {
  await fixture(page);
  await withTaskBrowser(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requestSeen!: () => void;
  const seen = new Promise<void>((resolve) => {
    requestSeen = resolve;
  });
  await page.route('**/api/agent/chat/stream', async (route) => {
    requestSeen();
    await gate;
    const chunks = [
      { type: 'start', messageId: 'background-reply' },
      { type: 'text-start', id: 'text' },
      { type: 'text-delta', id: 'text', delta: '这是摘要任务的回复' },
      { type: 'text-end', id: 'text' },
      { type: 'finish', finishReason: 'stop' },
    ];
    await route.fulfill({
      headers: {
        'content-type': 'text/event-stream',
        'x-vercel-ai-ui-message-stream': 'v1',
        'x-conversation-id': convId,
      },
      body:
        chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') +
        'data: [DONE]\n\n',
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await expect(page.locator('[data-task-scope]')).toContainText('信息摘要');
  await page.getByRole('button', { name: '展开助手', exact: true }).click();
  await page.locator('#chat-input').fill('调整摘要任务');
  await page.locator('#chat-send').click();
  await seen;
  await page.locator('#tasks-page .task-browser > summary').click();
  await page.locator(`[data-open-task="${singleId}"]`).click();
  await page.locator('#chat-input').fill('日报草稿');
  release();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem('omniweaver.taskConversations') ?? '{}',
          )['11111111-1111-4111-8111-111111111111'],
      ),
    )
    .toBe(convId);
  await expect(page.locator('#chat-messages')).not.toContainText(
    '这是摘要任务的回复',
  );
  await expect(page.locator('#chat-input')).toHaveValue('日报草稿');
  await page.locator(`[data-open-task="${taskId}"]`).click();
  await expect(page.locator('#chat-messages')).toContainText(
    '这是摘要任务的回复',
  );
  await expect(page.locator('#chat-stop')).toBeHidden();
});

test('creating in the task workspace adopts the saved task and a second creation starts a fresh conversation', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[
    {id:'workflows',state:'enabled',views:['workflow.editor'],requires:[]},
    {id:'chat',state:'enabled',views:['chat.workspace'],requires:[]}
  ],toolLabels:{workflows__team:{title:'Team',progress:{zh:'<b>保存团队任务</b>',en:'Save team workflow'}}},chatResults:{workflows__team:'workflow'}}}));
  let created = false;
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        items: created
          ? [
              {
                id: taskId,
                name: definition.name,
                revision: 1,
                nodeCount: 2,
                enabled: false,
              },
            ]
          : [],
      },
    }),
  );
  await page.route('**/api/agent/chat/stream', async (route) => {
    created = true;
    const chunks = [
      { type: 'start', messageId: 'created-task' },
      {
        type: 'tool-input-available',
        toolCallId: 'save',
        toolName: 'platform_tool_call',
        input: { name: 'workflows__team', input: {} },
      },
      {
        type: 'tool-output-available',
        toolCallId: 'save',
        output: { taskId, revision: 1 },
      },
      { type: 'text-start', id: 'text' },
      { type: 'text-delta', id: 'text', delta: '新任务已经保存' },
      { type: 'text-end', id: 'text' },
      { type: 'finish', finishReason: 'stop' },
    ];
    await route.fulfill({
      headers: {
        'content-type': 'text/event-stream',
        'x-vercel-ai-ui-message-stream': 'v1',
        'x-conversation-id': convId,
      },
      body:
        chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') +
        'data: [DONE]\n\n',
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await expect(page.locator('.task-stage-empty')).toBeVisible();
  await page.getByRole('button', { name: '展开助手', exact: true }).click();
  await page.locator('#chat-input').fill('创建摘要任务');
  await page.locator('#chat-send').click();
  await expect(page.locator('[data-task-flow] .task-node')).toHaveCount(2);
  await expect(page.locator('#chat-messages')).toContainText('新任务已经保存');
  const progress=page.getByRole('region',{name:'操作进展'});
  await expect(progress).toContainText('<b>保存团队任务</b>');
  await expect(progress.locator('b')).toHaveCount(0);
  await expect(page.locator('[data-task-scope]')).toContainText('信息摘要');
  await expect(page.locator('[data-task-create]')).toHaveCount(0);
  await openNavigation(page);
  await page.locator('#nav-chat').click();
  await page.locator('#new-chat').click();
  await page.locator('[data-chat-starter="create-workflow"]').click();
  await expect(page.locator('#chat-page')).toBeVisible();
  await expect(page.locator('#chat-messages')).not.toContainText(
    '新任务已经保存',
  );
  await expect(page.getByRole('heading', { name: '设计工作流' })).toBeVisible();
  await expect(page.locator('#chat-input')).toHaveValue('');
  await page.getByRole('button', { name: '填入输入模板' }).click();
  await expect(page.locator('#chat-input')).toHaveValue(/帮我创建工作流/);
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await page.locator('#tasks-page .task-browser > summary').click();
  await page.locator(`[data-open-task="${taskId}"]`).click();
  await expect(page.locator('#chat-messages')).toContainText('新任务已经保存');
});

test('a task card in AI chat opens the task workspace with the same conversation', async ({
  page,
}) => {
  await page.addInitScript(
    (id) => localStorage.setItem('omniweaver.chatConversation', id),
    convId,
  );
  await fixture(page, true);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话', exact: true }).click();
  await page.locator('#chat-messages [data-action="workspace"]').click();
  await expect(page.locator('[data-task-flow] .task-node')).toHaveCount(2);
  await expect(page.locator('#chat-messages')).toContainText('任务已创建');
  await expect(page.locator('#nav-tasks')).toHaveClass(/active/);
});

test('collection tasks show their trigger and persistent data search preserves edits and escapes content', async ({
  page,
}) => {
  await fixture(page);
  await page.route(`**/api/tasks/${taskId}`, (route) =>
    route.fulfill({
      json: {
        task: {
          id: taskId,
          revision: 1,
          definition: {
            ...definition,
            enabled: true,
            onCollection: {
              contentKinds: ['document'],
              sourceIds: [],
              batchSize: 3,
            },
          },
        },
        runs: [],
      },
    }),
  );
  let query = '';
  await page.route(`**/api/tasks/${taskId}/data?*`, async (route) => {
    query = new URL(route.request().url()).searchParams.get('query') ?? '';
    expect(route.request().headers()['x-omniweaver-ui']).toBe('1');
    await route.fulfill({
      json: {
        items: [
          {
            dataset: 'records',
            key: 'one',
            title: '<img src=x onerror=alert(1)>',
            value: { tags: ['银行'], text: '人工智能应用' },
            runId,
            nodeId: 'read',
            updatedAt: new Date().toISOString(),
          },
        ],
        nextOffset: null,
      },
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await page.locator('#tasks-page .task-browser > summary').click();
  await page.locator(`[data-open-task="${taskId}"]`).click();
  await expect(page.locator('[data-task-meta]')).toContainText(
    '采集后自动运行',
  );
  await expect(page.locator('[data-task-meta]')).not.toContainText('暂停');
  await page.locator('[data-node="read"]').click();
  await page.locator('[data-inspector-tab="code"]').first().click();
  await page.locator('[data-edit-name]').fill('未保存的步骤');
  await page.getByText('输入与发布连接', { exact: true }).click();
  await page.getByRole('button', { name: '查看过去保存的结果集' }).click();
  await page
    .getByRole('textbox', { name: '数据集', exact: true })
    .fill('records');
  await page.getByRole('searchbox', { name: '搜索加工数据' }).fill('人工智能');
  await page.locator('[data-action="data-search"]').click();
  await expect(page.locator('[data-task-data]')).toContainText('<img src=x');
  await expect(page.locator('[data-task-data] img')).toHaveCount(0);
  expect(query).toBe('人工智能');
  await page.getByRole('button', { name: '返回工作流程' }).click();
  await expect(page.locator('[data-edit-name]')).toHaveValue('未保存的步骤');
});

test('the trigger is the first graph element and its editor saves real collection scope without IM', async ({
  page,
}) => {
  await fixture(page);
  let current = {
    ...definition,
    enabled: true,
    onCollection: {
      contentKinds: ['document'],
      sourceIds: [] as string[],
      batchSize: 3,
      onlyNew: false,
      recentWindowSeconds: 3600,
    },
  };
  let revision = 1;
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      expect(body.revision).toBe(revision);
      current = body.definition;
      revision++;
    }
    await route.fulfill({
      json: {
        task: { id: taskId, revision, definition: current },
        runs: [],
        collectionBacklog: {
          count: 2,
          hasMore: false,
          oldestAt: '2026-11-23T12:00:00.000Z',
        },
      },
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.locator('.task-trigger')).toContainText(
    '采集内容新增或更新后',
  );
  expect(
    await card
      .locator('.task-trigger')
      .evaluate((el) => el.getBoundingClientRect().x),
  ).toBeLessThan(
    await card
      .locator('[data-node="read"]')
      .evaluate((el) => el.getBoundingClientRect().x),
  );
  await card.locator('[data-trigger]').click();
  await expect(card.locator('[data-collection-backlog]')).toContainText(
    '等待处理 · 2',
  );
  await expect(card.locator('.task-trigger-scope')).toContainText(
    '不接收即时消息',
  );
  await expect(
    card.getByRole('checkbox', { name: '文档', exact: true }),
  ).toBeChecked();
  await expect(
    card.getByRole('checkbox', { name: '即时消息（IM）', exact: true }),
  ).not.toBeChecked();
  await expect(card.locator('[data-trigger-recent-minutes]')).toHaveValue('60');
  await card.locator('[data-trigger-recent-minutes]').fill('30');
  await card.locator('[data-trigger-batch]').fill('4');
  await card.getByRole('checkbox', { name: '仅新增内容' }).check();
  await expect(card.getByLabel('事件确认时机')).toHaveCount(0);
  await expect(card.locator('[data-trigger-resume]')).toHaveCount(0);
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => current.onCollection.batchSize).toBe(4);
  expect(current.onCollection.contentKinds).toEqual(['document']);
  expect(current.onCollection.onlyNew).toBe(true);
  expect(current.onCollection.recentWindowSeconds).toBe(1800);
  expect(current.onCollection).not.toHaveProperty('acknowledge');
  await expect(card.locator('[data-task-meta]')).toContainText('版本 2');
});

test('step overview, readable output and declared result sets are separate from code', async ({
  page,
}) => {
  await fixture(page);
  const rich = {
    ...definition,
    datasets: [
      {
        name: 'records',
        title: '文章库',
        description: '阅读已处理内容',
        columns: [
          { field: 'summary', label: '摘要' },
          { field: 'topics', label: '主题' },
        ],
      },
    ],
    nodes: definition.nodes.map((n) => ({
      ...n,
      description:
        n.id === 'summarize'
          ? '对输入生成摘要并保留原文依据。'
          : '读取采集内容。',
      outputFields: ['统计', '文章'],
    })),
  };
  await page.route(`**/api/tasks/${taskId}`, (r) =>
    r.fulfill({
      json: { task: { id: taskId, revision: 1, definition: rich }, runs: [] },
    }),
  );
  await page.route(`**/api/task-runs/${runId}`, (r) =>
    r.fulfill({
      json: {
        run: {
          id: runId,
          revision: 1,
          definition: rich,
          status: 'failed',
          errorCode: 'TASK_MODEL_JSON_INVALID',
          startedAt: new Date().toISOString(),
          steps: rich.nodes.map((n) => ({
            nodeId: n.id,
            status: n.id === 'summarize' ? 'failed' : 'succeeded',
            input: { steps: { read: { 统计: { 读取: 2 } } } },
            output: {
              统计: { 采用: 2 },
              文章: [
                {
                  标题: '示例文章',
                  摘要: '可阅读的输出',
                  主题: ['制造', '机器人'],
                },
              ],
              internal: 'internal-only-field',
            },
            errorCode: n.id === 'summarize' ? 'TASK_MODEL_JSON_INVALID' : null,
            errorMessage:
              n.id === 'summarize' ? '模型输出无法解析，请查看前一步。' : null,
            events: [],
          })),
        },
        results: [],
      },
    }),
  );
  await page.route(`**/api/tasks/${taskId}/data?*`, (r) =>
    r.fulfill({
      json: {
        items: [
          {
            dataset: 'records',
            key: 'one',
            title: '跨行业文章',
            value: { summary: '这里是摘要', topics: ['机器人', '制造'] },
            runId,
            nodeId: 'summarize',
            updatedAt: new Date().toISOString(),
          },
        ],
        nextOffset: null,
      },
    }),
  );
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await expect(card.locator('[data-task-overview]')).toContainText(
    '对输入生成摘要',
  );
  await expect(card.locator('[data-edit-code]')).toBeHidden();
  // Use an actual provenance action to inspect a run, including a run older than the list.
  await card.getByRole('button', { name: '查看已保存内容' }).click();
  await expect(
    card.getByRole('combobox', { name: '结果集', exact: true }),
  ).toHaveValue('records');
  await expect(card.locator('[data-task-data]')).toContainText('这里是摘要');
  await expect(card.locator('[data-task-data]')).toContainText('机器人');
  await card.locator('[data-task-data] > article > details > summary').click();
  await card.getByRole('button', { name: '查看生成记录', exact: true }).click();
  await expect(card.locator('[data-task-overview]')).toContainText(
    '模型输出无法解析',
  );
  await card.locator('[data-inspector-tab="output"]').first().click();
  await expect(card.locator('[data-task-output]')).toContainText(
    '可阅读的输出',
  );
  await expect(card.locator('[data-task-output] .task-chips')).toContainText(
    '机器人',
  );
  await expect(
    card.locator('[data-task-output] > .task-value-grid'),
  ).toContainText('internal-only-field');
});

test('table resources can be created, edited and queried without article-specific fields', async ({
  page,
}) => {
  await fixture(page);
  let tables: Array<{
    id: string;
    title: string;
    description: string;
    schema: unknown;
    revision: number;
  }> = [];
  let rows: Array<{ key: string; value: unknown; version: string }> = [];
  await page.route('**/api/tables', async (route) => {
    if (route.request().method() === 'POST') {
      const { definition, revision } = route.request().postDataJSON();
      const table = { ...definition, revision: (revision ?? 0) + 1 };
      tables = [table];
      return route.fulfill({ json: { table } });
    }
    return route.fulfill({ json: { items: tables } });
  });
  await page.route('**/api/tables/observations/rows*', async (route) => {
    if (route.request().method() === 'PUT') {
      const row = { ...route.request().postDataJSON(), version: '1' };
      rows = [row];
      return route.fulfill({ json: { row } });
    }
    return route.fulfill({ json: { items: rows, nextOffset: null } });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await page.locator('.task-resource-menu > summary').click();
  await page.getByRole('button', { name: '数据表', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '新建表', exact: true }).click();
  await dialog.getByLabel('表标识', { exact: true }).fill('observations');
  await dialog.getByLabel('名称', { exact: true }).fill('观测值');
  await dialog.getByLabel('JSON Schema', { exact: true }).fill(
    JSON.stringify({
      type: 'object',
      properties: { value: { type: 'number' } },
      required: ['value'],
    }),
  );
  await dialog.getByRole('button', { name: '保存表结构', exact: true }).click();
  await expect(dialog.locator('[data-table-select]')).toHaveValue(
    'observations',
  );
  await dialog.getByText('写入或编辑记录', { exact: true }).click();
  await dialog.getByLabel('稳定记录标识', { exact: true }).fill('sensor-1');
  await dialog.getByLabel('记录数据', { exact: true }).fill('{"value":42}');
  await dialog.getByRole('button', { name: '保存记录', exact: true }).click();
  await expect(dialog.locator('[data-rows]')).toContainText('42');
  await dialog.locator('.task-table-record > summary').click();
  await dialog.getByRole('button', { name: '编辑记录', exact: true }).click();
  await expect(dialog.getByLabel('稳定记录标识', { exact: true })).toHaveValue(
    'sensor-1',
  );
  await page.setViewportSize({ width: 375, height: 812 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  const box = await dialog.boundingBox();
  expect(box!.width).toBeLessThan(376);
});

test('table triggers and node routing contracts remain real editable task configuration', async ({
  page,
}) => {
  await fixture(page);
  let current = {
    ...definition,
    onTable: {
      tableId: 'observations',
      operations: ['put'],
      batchSize: 2,
      recentWindowSeconds: 3600,
      select: ['title', 'body'],
      where: { kind: 'order.paid', metadata: { verified: true } },
    },
    nodes: definition.nodes.map((n) => ({
      ...n,
      when:
        n.id === 'summarize'
          ? { nodeId: 'read', path: 'route', equals: 'process' }
          : undefined,
      forEach:
        n.id === 'summarize'
          ? {
              source: { source: 'step', nodeId: 'read', path: 'items' },
              maxItems: 10,
              onError: 'continue',
            }
          : undefined,
      tables: [{ id: 'observations', access: 'read' }],
      maxCalls: n.id === 'summarize' ? 128 : undefined,
      httpAuthConnectionIds:
        n.id === 'summarize'
          ? ['44444444-4444-4444-8444-444444444444']
          : undefined,
    })),
  };
  let revision = 1;
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    if (route.request().method() === 'PUT') {
      const v = route.request().postDataJSON();
      expect(v.revision).toBe(revision++);
      current = v.definition;
    }
    await route.fulfill({
      json: {
        task: { id: taskId, revision, definition: current },
        runs: [],
        tableBacklog: {
          count: 7,
          hasMore: false,
          oldestAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.locator('[data-trigger]')).toContainText('自动运行未启用');
  await expect(card.locator('[data-table-backlog]')).toContainText(
    '等待处理 · 7',
  );
  await expect(card.locator('[data-trigger-table-recent-minutes]')).toHaveValue(
    '60',
  );
  await card.locator('[data-trigger]').click();
  await card.locator('[data-trigger-table-recent-minutes]').fill('30');
  await card.locator('[data-trigger-table-id]').fill('updated_observations');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 2');
  expect(current.onTable.tableId).toBe('updated_observations');
  expect(current.onTable.recentWindowSeconds).toBe(1800);
  expect.soft(current.onTable.select).toEqual(['title', 'body']);
  expect(current.onTable.where).toEqual({ kind: 'order.paid', metadata: { verified: true } });
  await card.getByRole('button', { name: '适应画布', exact: true }).click();
  await card.locator('[data-node="summarize"]').click();
  await expect(card.locator('[data-task-overview]')).toContainText('条件');
  await expect(card.locator('[data-task-overview]')).toContainText('逐条处理');
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card.getByText('输入输出、分流与资源配置', { exact: true }).click();
  const contract = card.getByLabel('步骤协议配置', { exact: true });
  const value = JSON.parse(await contract.inputValue());
  expect(value.maxCalls).toBe(128);
  expect(value.httpAuthConnectionIds).toEqual([
    '44444444-4444-4444-8444-444444444444',
  ]);
  value.httpAuthConnectionIds = ['55555555-5555-4555-8555-555555555555'];
  value.forEach.maxItems = 6;
  value.maxCalls = 256;
  await contract.fill(JSON.stringify(value));
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 3');
  expect(current.nodes[1].forEach!.maxItems).toBe(6);
  expect(current.nodes[1].maxCalls).toBe(256);
  expect(current.nodes[1].httpAuthConnectionIds).toEqual([
    '55555555-5555-4555-8555-555555555555',
  ]);
  const savedValue = JSON.parse(await contract.inputValue());
  expect(savedValue.maxCalls).toBe(256);
  await card.getByText('输入输出、分流与资源配置', { exact: true }).click();
  delete savedValue.maxCalls;
  await contract.fill(JSON.stringify(savedValue));
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 4');
  expect(current.nodes[1]).not.toHaveProperty('maxCalls');
  await card.locator('[data-trigger]').click();
  await card.locator('[data-trigger-table-recent-minutes]').fill('');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 5');
  expect(current.onTable).not.toHaveProperty('recentWindowSeconds');
  expect(current.onTable.where).toEqual({ kind: 'order.paid', metadata: { verified: true } });
  expect(current.onTable.select).toEqual(['title', 'body']);
});

test('component discovery shows runtime scope and unavailable capabilities explicitly', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/components', (r) =>
    r.fulfill({
      json: {
        components: [
          {
            id: 'tables',
            available: true,
            runtime: ['table_rows_put'],
            authoring: ['tables_save'],
            limits: '独立结构化数据表',
          },
          {
            id: 'vector_search',
            available: false,
            runtime: [],
            authoring: [],
            limits: '尚未实现向量检索',
          },
        ],
      },
    }),
  );
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await page.locator('.task-resource-menu > summary').click();
  await page.getByRole('button', { name: '组件能力', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('tables · 已接入');
  await expect(dialog).toContainText('vector_search · 未接入');
  await expect(dialog).toContainText('table_rows_put');
});

test('partial item failures are explicit and open directly while completed items stay compact', async ({
  page,
}) => {
  await fixture(page);
  await page.route(`**/api/tasks/${taskId}`, (r) =>
    r.fulfill({
      json: {
        task: { id: taskId, revision: 1, definition },
        runs: [
          {
            id: runId,
            revision: 1,
            status: 'succeeded',
            itemFailures: 1,
            startedAt: new Date().toISOString(),
          },
        ],
      },
    }),
  );
  await page.route(`**/api/task-runs/${runId}`, (r) =>
    r.fulfill({
      json: {
        run: {
          id: runId,
          revision: 1,
          definition,
          status: 'succeeded',
          itemFailures: 1,
          startedAt: new Date().toISOString(),
          steps: definition.nodes.map((n) => ({
            nodeId: n.id,
            status: 'succeeded',
            input: {},
            output: { succeeded: 1, failed: 1 },
            errorCode: null,
            events: [],
            ...(n.id === 'summarize'
              ? {
                  iterations: [
                    {
                      index: 0,
                      status: 'succeeded',
                      input: { value: 3 },
                      output: 6,
                      errorCode: null,
                    },
                    {
                      index: 1,
                      status: 'failed',
                      input: { value: -1 },
                      output: null,
                      errorCode: 'TASK_INPUT_INVALID',
                      errorMessage: '记录不符合输入结构',
                    },
                  ],
                }
              : {}),
          })),
        },
        results: [],
      },
    }),
  );
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.getByRole('button', { name: '运行记录', exact: true }).click();
  await card.locator(`[data-task-run-list] [data-open-run="${runId}"]`).click();
  await card.locator('[data-inspector-tab="output"]').first().click();
  await expect(
    card.locator('[data-node="summarize"] [data-node-status]'),
  ).toContainText('1/2 条成功');
  await expect(card.locator('.task-iteration[open]')).toHaveCount(1);
  await expect(card.locator('.task-iteration[open]')).toContainText(
    '第2条 · 失败',
  );
  await expect(card.locator('.task-iteration[open]')).toContainText(
    '记录不符合输入结构',
  );
  await expect(card.locator('[data-task-banner]')).toContainText('1 条失败');
});

test('automatic configuration stays separate from the manual run action when disabled and re-enabled', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.locator('.task-trigger')).toContainText('自动运行未启用');
  await expect(card.locator('.task-trigger .flow-start-dot')).toHaveCount(1);
  await expect(card.getByRole('button', { name: /^手动触发/ })).toBeVisible();
  await card.locator('.task-trigger').click();
  await expect(card.locator('[data-trigger-mode]')).toHaveValue('interval');
  await expect(
    card.locator('[data-trigger-mode] option[value="manual"]'),
  ).toHaveCount(0);
  await expect(card.locator('[data-trigger-interval]')).toHaveValue('1440');
  await card.locator('[data-trigger-enabled]').check();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('.task-trigger .flow-start-dot')).toHaveCount(1);
  await expect(card.locator('.task-trigger')).toContainText('每 1440 分钟');
  await expect(card.getByRole('button', { name: /^手动触发/ })).toHaveCount(0);
  const request = state.requests.find(
    (r) => r.method === 'PUT' && r.path === '/api/tasks/' + taskId,
  );
  expect(
    (request?.body as { definition: typeof definition }).definition.enabled,
  ).toBe(true);
  expect(
    (request?.body as { definition: typeof definition }).definition
      .intervalSeconds,
  ).toBe(86400);
  await expect(
    card.getByRole('button', { name: '运行当前版本', exact: true }),
  ).toBeVisible();
});

test('business input/output editing preserves dataset references when only automation is changed later', async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('.task-trigger').click();
  await card.getByText('业务输入输出声明', { exact: true }).click();
  const source = {
    taskId: '22222222-2222-4222-8222-222222222222',
    dataset: 'findings',
    title: '已核对的判定',
  };
  await card.locator('[data-flow-input-tables]').fill('observations');
  await card.locator('[data-flow-output-tables]').fill('reports');
  await card
    .locator('[data-flow-dataset-inputs]')
    .fill(JSON.stringify([source]));
  await card
    .locator('[data-flow-input-description]')
    .fill('定期读取已保存的观察与判定');
  await card
    .locator('[data-flow-output-description]')
    .fill('保存报告，供专题展示');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('[data-task-lineage]')).toContainText(
    '保存报告，供专题展示',
  );
  await card.locator('.task-trigger').click();
  await card.locator('[data-trigger-enabled]').check();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect
    .poll(() => state.requests.filter((r) => r.method === 'PUT').length)
    .toBe(2);
  const saved = state.requests.filter((r) => r.method === 'PUT').at(-1)
    ?.body as { definition: { dataFlow: unknown; enabled: boolean } };
  expect(saved.definition.enabled).toBe(true);
  expect(saved.definition.dataFlow).toEqual({
    inputs: ['observations'],
    outputs: ['reports'],
    datasetInputs: [source],
    inputDescription: '定期读取已保存的观察与判定',
    outputDescription: '保存报告，供专题展示',
  });
});

test('calendar trigger editing shows local clock and time zone, validates input and switches weekly/monthly without stale fields', async ({
  page,
}) => {
  await fixture(page);
  let current = {
    ...definition,
    enabled: true,
    onSchedule: {
      frequency: 'daily',
      time: '08:00',
      timeZone: 'Asia/Shanghai',
    },
  };
  let revision = 1;
  const writes: unknown[] = [];
  await page.route('**/api/tasks/' + taskId, async (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      writes.push(body);
      current = body.definition;
      revision++;
    }
    return route.fulfill({
      json: {
        task: {
          id: taskId,
          revision,
          nextRunAt: '2026-12-01T00:00:00.000Z',
          definition: current,
        },
        runs: [],
      },
    });
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.locator('.task-trigger')).toContainText('每天 08:00');
  await expect(card.locator('.task-trigger')).toContainText('Asia/Shanghai');
  await card.locator('.task-trigger').click();
  await expect(card.locator('[data-trigger-mode]')).toHaveValue('calendar');
  await expect(card.locator('[data-task-overview]')).toContainText('下次计划');
  await card.locator('[data-calendar-frequency]').selectOption('weekly');
  await expect(card.locator('[data-calendar-weekday-row]')).toBeVisible();
  await expect(card.locator('[data-calendar-day-row]')).toBeHidden();
  await card.locator('[data-calendar-weekday]').selectOption('3');
  await card.locator('[data-calendar-time]').fill('10:30');
  await card.locator('[data-calendar-zone]').fill('invalid/zone');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('[data-task-error]')).toContainText('有效的时区');
  expect(writes).toHaveLength(0);
  await card.locator('[data-calendar-zone]').fill('Asia/Shanghai');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('.task-trigger')).toContainText('每周三 10:30');
  expect(
    (writes[0] as { definition: { onSchedule: unknown } }).definition
      .onSchedule,
  ).toEqual({
    frequency: 'weekly',
    weekday: 3,
    time: '10:30',
    timeZone: 'Asia/Shanghai',
  });
  await card.locator('.task-trigger').click();
  await card.locator('[data-calendar-frequency]').selectOption('monthly');
  await card.locator('[data-calendar-day]').fill('1');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('.task-trigger')).toContainText('每月 1 日 10:30');
  expect(
    (writes[1] as { definition: { onSchedule: unknown } }).definition
      .onSchedule,
  ).toEqual({
    frequency: 'monthly',
    day: 1,
    time: '10:30',
    timeZone: 'Asia/Shanghai',
  });
});

test('step polling updates the mounted graph without losing dragged positions or the camera', async ({
  page,
}) => {
  await page.clock.install();
  const state = await fixture(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.getByRole('button', { name: '运行当前版本', exact: true }).click();
  const node = card.locator('[data-node="read"]');
  await expect(node).toHaveAttribute('data-status', 'running');
  await page.clock.runFor(100);
  const element = await node.elementHandle();
  const box = (await node.boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 100, box.y + 80, { steps: 8 });
  await page.mouse.up();
  const nodeContainer = card.locator('.react-flow__node[data-id="read"]');
  const position = await nodeContainer.getAttribute('style');
  await card.getByRole('button', { name: '缩小流程图', exact: true }).click();
  const viewport = card.locator('.react-flow__viewport');
  const camera = await viewport.getAttribute('style');
  state.complete();
  await page.clock.fastForward(5500);
  await expect(node).toHaveAttribute('data-status', 'succeeded');
  expect(await element!.evaluate((el) => el.isConnected)).toBe(true);
  await expect(nodeContainer).toHaveAttribute('style', position!);
  await expect(viewport).toHaveAttribute('style', camera!);
  await expect(card.locator('.flow-edge.is-running')).toHaveCount(0);
});

for (const width of [390, 1440]) {
  test(`activity shows newest calls first during polling and after completion at ${width}px`, async ({
    page,
  }) => {
    await page.clock.install();
    const state = await fixture(page);
    const events = Array.from({ length: 35 }, (_, index) => ({
      name: `call-${index + 1}`,
      status: index === 34 ? 'running' : 'succeeded',
      startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    }));
    state.setEvents(events);
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    const card = page.locator('[data-task-flow] .task-card');
    await card
      .getByRole('button', { name: '运行当前版本', exact: true })
      .click();
    await expect(card.locator('[data-node="read"]')).toHaveAttribute(
      'data-status',
      'running',
    );
    await page.clock.runFor(100);
    await card.locator('[data-node="read"]').click();
    const traceTab = card.locator(
      '.task-inspector-tabs [data-inspector-tab="trace"]',
    );
    await traceTab.click();
    const calls = card.locator('[data-task-trace] li');
    await expect(calls.locator('strong')).toHaveText(
      events.map((event) => event.name).reverse(),
    );
    await calls.first().scrollIntoViewIfNeeded();
    await expect(calls.first()).toBeInViewport();
    await expect(calls.first()).toHaveAttribute('data-status', 'running');

    // Rendering the same run again must not reverse its saved event array.
    await card
      .locator('.task-inspector-tabs [data-inspector-tab="overview"]')
      .click();
    await traceTab.click();
    await expect(calls.first().locator('strong')).toHaveText('call-35');
    await calls.first().scrollIntoViewIfNeeded();

    state.setEvents([
      ...events.map((event) => ({ ...event, status: 'succeeded' })),
      {
        name: 'call-36',
        status: 'running',
        startedAt: '2026-01-01T00:00:35.000Z',
      },
    ]);
    await page.clock.fastForward(3000);
    await expect(calls).toHaveCount(36);
    await expect(calls.first().locator('strong')).toHaveText('call-36');
    await expect(calls.first()).toBeInViewport();
    await expect(calls.nth(1)).toHaveAttribute('data-status', 'succeeded');
    await expect(traceTab).toHaveAttribute('aria-pressed', 'true');

    state.complete();
    state.setEvents([
      ...events.map((event) => ({ ...event, status: 'succeeded' })),
      {
        name: 'call-36',
        status: 'succeeded',
        startedAt: '2026-01-01T00:00:35.000Z',
      },
    ]);
    await page.clock.fastForward(3000);
    await expect(card.locator('[data-task-state]')).toContainText('已完成');
    await expect(calls.first().locator('strong')).toHaveText('call-36');
    await expect(calls.first()).toHaveAttribute('data-status', 'succeeded');
    await expect(calls.last().locator('strong')).toHaveText('call-1');
  });
}

test('step branches expose actual conditions, iteration and join rules without implying parallel execution', async ({
  page,
}) => {
  await fixture(page);
  const configured = {
    ...definition,
    nodes: [
      definition.nodes[0],
      { ...definition.nodes[0], id: 'normalize', name: '规范输入' },
      {
        ...definition.nodes[1],
        dependsOn: ['read', 'normalize'],
        join: 'any',
        when: { nodeId: 'read', path: 'enabled', equals: true },
        forEach: {
          source: { from: 'dependency', nodeId: 'read', path: 'items' },
          maxItems: 10,
          onError: 'continue',
        },
      },
    ],
  };
  await page.route(`**/api/tasks/${taskId}`, (r) =>
    r.fulfill({
      json: {
        task: { id: taskId, revision: 1, definition: configured },
        runs: [],
      },
    }),
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  const rules = card.locator('[data-node="summarize"] .flow-step-rules');
  await expect(rules).toContainText('条件执行');
  await expect(rules).toContainText('逐条处理');
  await expect(rules).toContainText('任一依赖成功');
  await card.getByRole('button', { name: '适应画布', exact: true }).click();
  const connection = card.getByRole('button', {
    name: '连接详情：enabled = true',
    exact: true,
  });
  await connection.focus();
  await expect(connection).toBeVisible();
  await connection.press('Enter');
  await expect(card.locator('.flow-edge-popover')).toContainText(
    '读取条目 · enabled = true',
  );
  await expect(card.locator('.flow-edge-popover')).toContainText(
    '分叉不表示并行',
  );
});

test('task details save task and step model preferences and show observed usage separately', async ({
  page,
}) => {
  await fixture(page);
  let rules: Array<{ usage: string; selection: string }> = [
    { usage: 'translation', selection: 'general' },
  ];
  let decisionConfigured = false;
  const llm = () => ({
    profiles: [{ id: 'provider', name: '来源', model: 'small' }],
    activeProfileId: 'provider',
    routing: {
      advancedProfileId: null,
      ...(decisionConfigured
        ? { decisionProfileId: 'provider', decisionModel: 'decision-small' }
        : {}),
      rules,
    },
  });
  await page.route('**/api/settings/llm', (route) =>
    route.fulfill({ json: { llm: llm() } }),
  );
  await page.route('**/api/settings/llm/profiles', async (route) => {
    const v = route.request().postDataJSON();
    expect(v.action).toBe('rule');
    rules = rules.filter((r) => r.usage !== v.usage);
    if (v.selection) rules.push({ usage: v.usage, selection: v.selection });
    await route.fulfill({ json: { llm: llm() } });
  });
  await page.route('**/api/ai/usage/calls?*', (route) =>
    route.fulfill({
      json: {
        calls: [
          {
            actual_model: 'observed-model',
            requested_model: 'small',
            started_at: '2026-12-01T10:00:00Z',
            status: 'succeeded',
          },
        ],
      },
    }),
  );
  await page.goto('/#tasks');
  // Route through the normal workspace if direct navigation only opens the global view.
  await page.locator('[data-workspace-mode="detail"]').click();
  await page.locator('.task-workflow-model > summary').click();
  const panel = page.locator('.task-model-settings:not([data-model-node])');
  await expect(panel.locator('[data-model-controls]')).toBeVisible();
  await expect(panel.locator('[data-model-recent]')).toContainText(
    'observed-model',
  );
  await expect(
    panel.locator('[data-model-choice] option[value=decision]'),
  ).toHaveCount(0);
  await panel.locator('[data-model-choice]').selectOption('advanced');
  await panel.locator('[data-model-save]').click();
  await expect(panel.locator('[data-model-status]')).toContainText('已保存');
  expect(rules).toContainEqual({
    usage: `task:${taskId}`,
    selection: 'advanced',
  });
  expect(rules).toContainEqual({ usage: 'translation', selection: 'general' });
  await panel.locator('summary').click();
  const step = panel.locator('.task-model-step').last();
  await step.locator('select').selectOption('general');
  await step.locator('button').click();
  await expect
    .poll(() => rules)
    .toContainEqual({
      usage: `task:${taskId}:node:summarize`,
      selection: 'general',
    });
  await page.reload();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await expect(
    page.locator('.task-workflow-model [data-model-choice]'),
  ).toHaveValue('advanced');
  await page.locator('.task-workflow-model > summary').click();
  await page
    .locator('.task-model-settings:not([data-model-node]) summary')
    .click();
  await expect(
    page.locator('.task-model-step').last().locator('select'),
  ).toHaveValue('general');
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .locator('.task-model-settings')
    .screenshot({ path: '/tmp/ow-task-model-final.png' });
  decisionConfigured = true;
  await page.reload();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await page.locator('.task-workflow-model > summary').click();
  await expect(
    panel.locator('[data-model-choice] option[value=decision]'),
  ).toHaveCount(1);
  await panel.locator('[data-model-choice]').selectOption('decision');
  await panel.locator('[data-model-save]').click();
  await expect(panel.locator('[data-model-status]')).toContainText(
    'decision-small',
  );
  expect(rules).toContainEqual({
    usage: `task:${taskId}`,
    selection: 'decision',
  });
});

test('explicit shared scope and examples stay distinct from unassigned tasks', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: taskId,
            name: '共享处理',
            scope: 'platform',
            revision: 1,
            nodeCount: 2,
            enabled: false,
          },
          {
            id: singleId,
            name: '平台字样但未归类',
            revision: 1,
            nodeCount: 1,
            enabled: false,
          },
          {
            id: '44444444-4444-4444-8444-444444444444',
            name: '虚构数据示例',
            scope: 'example',
            revision: 1,
            nodeCount: 1,
            enabled: false,
          },
        ],
      },
    }),
  );
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const list = page.locator('[data-task-list]');
  await expect(list).toContainText('共享处理');
  await expect(list).not.toContainText('虚构数据示例');
  await page.locator('#tasks-page .task-browser > summary').click();
  await page.locator('[data-task-topic-scope]').selectOption('platform');
  await expect(list).toContainText('共享处理');
  await expect(list).not.toContainText('平台字样但未归类');
  await page.locator('[data-task-topic-scope]').selectOption('other');
  await expect(list).toContainText('平台字样但未归类');
  await page.locator('[data-task-topic-scope]').selectOption('example');
  await expect(list).toContainText('虚构数据示例');
});

test('clicking a workflow node exposes its model setting and history links to current configuration', async ({
  page,
}) => {
  const f = await fixture(page, true);
  let rules: Array<{ usage: string; selection: string }> = [];
  const llm = () => ({
    activeProfileId: 'provider',
    profiles: [{ id: 'provider', name: '来源', model: 'small' }],
    routing: { advancedProfileId: null, rules },
  });
  await page.route('**/api/settings/llm', (route) =>
    route.fulfill({ json: { llm: llm() } }),
  );
  await page.route('**/api/settings/llm/profiles', async (route) => {
    const op = route.request().postDataJSON();
    expect(op).toMatchObject({
      action: 'rule',
      usage: `task:${taskId}:node:summarize`,
    });
    rules = op.selection ? [{ usage: op.usage, selection: op.selection }] : [];
    await route.fulfill({ json: { llm: llm() } });
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('.task-step-model > summary').click();
  const panel = card.locator('[data-node-model-settings]');
  await expect(
    panel.getByRole('heading', { name: '此节点使用的模型' }),
  ).toBeVisible();
  await expect(panel.locator('[data-model-choice]')).toHaveValue('');
  await panel.locator('[data-model-choice]').selectOption('advanced');
  await panel
    .getByRole('button', { name: '保存节点模型', exact: true })
    .click();
  await expect.poll(() => rules[0]?.selection).toBe('advanced');
  await page.locator('.task-workflow-model > summary').click();
  const outer = page.locator('.task-model-settings:not([data-model-node])');
  await outer.locator('summary').click();
  await expect(
    outer.locator('.task-model-step').last().locator('select'),
  ).toHaveValue('advanced');
  await card.getByRole('button', { name: '运行当前版本' }).click();
  await expect(card.locator('[data-task-state]')).toContainText('运行中');
  f.complete();
  await expect(card.locator('[data-task-state]')).toContainText('已完成', {
    timeout: 6000,
  });
  await card.locator('[data-node="summarize"]').click();
  await card.getByRole('button', { name: '概览', exact: true }).click();
  await expect(
    panel.getByRole('button', { name: '切到当前配置，设置节点模型' }),
  ).toBeVisible();
  await expect(panel.locator('[data-model-choice]')).toHaveCount(0);
  await panel
    .getByRole('button', { name: '切到当前配置，设置节点模型' })
    .click();
  await expect(panel.locator('[data-model-choice]')).toHaveValue('advanced');
});

for (const width of [390, 1280]) {
  test(`failed run details retain automation and explicitly retry their input at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    await fixture(page);
    const nextRunId = '44444444-4444-4444-8444-444444444444';
    const current = {
      ...definition,
      enabled: true,
      onTable: { tableId: 'observations', batchSize: 1 },
    };
    const oldRun = {
      id: runId,
      revision: 1,
      definition: current,
      status: 'failed',
      trigger: 'table',
      errorCode: 'TASK_SAMPLE_FAILED',
      startedAt: '2026-12-01T14:43:00Z',
      steps: [
        {
          nodeId: 'read',
          status: 'failed',
          errorCode: 'TASK_SAMPLE_FAILED',
          errorMessage: '这次输入无法处理 <script>unsafe</script>',
          events: [],
          input: { original: true },
          output: null,
        },
      ],
    };
    const nextRun = {
      ...oldRun,
      id: nextRunId,
      status: 'succeeded',
      errorCode: null,
      steps: current.nodes.map((n) => ({
        nodeId: n.id,
        status: 'succeeded',
        events: [],
        input: null,
        output: { saved: true },
      })),
    };
    const submissions: Array<Record<string, unknown>> = [];
    let accepted = false;
    await page.route(`**/api/tasks/${taskId}`, (route) =>
      route.fulfill({
        json: {
          task: { id: taskId, revision: 2, definition: current },
          runs: accepted ? [nextRun, oldRun] : [oldRun],
        },
      }),
    );
    await page.route(`**/api/task-runs/${runId}`, (route) =>
      route.fulfill({ json: { run: oldRun, results: [] } }),
    );
    await page.route(`**/api/task-runs/${nextRunId}`, (route) =>
      route.fulfill({ json: { run: nextRun, results: [] } }),
    );
    await page.route(`**/api/tasks/${taskId}/run`, (route) => {
      submissions.push(route.request().postDataJSON());
      if (submissions.length === 1)
        return route.fulfill({
          status: 503,
          json: { error: 'TASK_UNAVAILABLE' },
        });
      accepted = true;
      return route.fulfill({
        status: 202,
        json: { taskId, runId: nextRunId, revision: 2 },
      });
    });
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    const card = page.locator('[data-task-flow] .task-card');
    const banner = card.locator('[data-task-banner]');
    await expect(banner).toContainText(
      '这次输入无法处理 <script>unsafe</script>',
    );
    await expect(banner.locator('script')).toHaveCount(0);
    await expect(banner).toContainText('后续内容继续自动处理');
    await expect(
      card.getByRole('button', { name: '停用自动加工', exact: true }),
    ).toHaveCount(0);
    await expect(card).not.toContainText('已暂停');
    const retry = card.getByRole('button', {
      name: '重跑这次输入',
      exact: true,
    });
    await retry.click();
    await expect.poll(() => submissions.length).toBe(1);
    await retry.click();
    await expect.poll(() => submissions.length).toBe(2);
    expect(submissions[0]).toEqual(submissions[1]);
    expect(submissions[1]).toMatchObject({ revision: 2, retryRunId: runId });
    await expect(banner).not.toContainText('这次输入无法处理');
    await expect(banner).not.toContainText('后续内容继续自动处理');
    await expect(card.locator('[data-task-state]')).toContainText('已完成');
    await card.getByRole('button', { name: '返回运行记录' }).click();
    await card
      .locator(`[data-task-run-list] [data-open-run="${runId}"]`)
      .click();
    await expect(banner).toContainText('后续内容继续自动处理');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth + 1,
    );
    expect(overflow).toBe(false);
  });
}

for (const inspectHistory of [false, true])
  test(`automatic retries refresh ${inspectHistory ? 'a selected historical failure' : 'current status'} through waiting, running and success`, async ({
    page,
  }) => {
    await fixture(page);
    const childId = '55555555-5555-4555-8555-555555555555';
    const current = {
      ...definition,
      enabled: true,
      onTable: { tableId: 'observations', batchSize: 1 },
    };
    let phase = 0;
    const submissions: unknown[] = [];
    const original = {
      id: runId,
      revision: 1,
      definition: current,
      status: 'failed',
      trigger: 'table',
      retryAttempt: 0,
      retryAt: '2030-01-01T00:00:00Z',
      errorCode: 'TASK_SAMPLE_FAILED',
      startedAt: '2026-12-01T14:43:00Z',
      steps: [
        {
          nodeId: 'read',
          status: 'failed',
          errorCode: 'TASK_SAMPLE_FAILED',
          errorMessage: '暂时无法处理这条输入',
          events: [],
          input: { id: 'original' },
          output: null,
        },
      ],
    };
    const root = () => ({
      ...original,
      retryAt: phase === 0 ? original.retryAt : null,
    });
    const child = () => ({
      ...original,
      id: childId,
      retryOfRunId: runId,
      retryAttempt: 1,
      retryAt: null,
      trigger: 'retry',
      status: phase === 1 ? 'running' : 'succeeded',
      errorCode: null,
      steps: definition.nodes.map((n) => ({
        nodeId: n.id,
        status: phase === 1 ? 'running' : 'succeeded',
        events: [],
        input: null,
        output: { processed: true },
      })),
    });
    await page.route(`**/api/tasks/${taskId}`, (route) =>
      route.fulfill({
        json: {
          task: { id: taskId, revision: 1, definition: current },
          runs: phase ? [child(), root()] : [root()],
        },
      }),
    );
    await page.route(`**/api/task-runs/${runId}`, (route) =>
      route.fulfill({ json: { run: root(), results: [] } }),
    );
    await page.route(`**/api/task-runs/${childId}`, (route) =>
      route.fulfill({ json: { run: child(), results: [] } }),
    );
    await page.route(`**/api/tasks/${taskId}/run`, (route) => {
      submissions.push(route.request().postDataJSON());
      return route.fulfill({
        status: 500,
        json: { error: 'Unexpected manual submission' },
      });
    });
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    const card = page.locator('[data-task-flow] .task-card');
    const banner = card.locator('[data-task-banner]');
    await expect(banner).toContainText('无需手动操作');
    await expect(
      card.getByRole('button', { name: '重跑这次输入', exact: true }),
    ).toHaveCount(0);
    if (inspectHistory) {
      await card.getByRole('button', { name: '运行记录', exact: true }).click();
      await card
        .locator(`[data-task-run-list] [data-open-run="${runId}"]`)
        .click();
    }
    phase = 1;
    await expect(banner).toContainText('自动重试中（1/2）', { timeout: 7000 });
    if (!inspectHistory) await expect(banner).not.toContainText('暂时无法处理');
    phase = 2;
    await expect(banner).toContainText('已完成', { timeout: 7000 });
    await expect(banner).not.toContainText('自动重试中');
    await expect(card.locator('[data-action="cancel"]')).toBeHidden();
    await card.getByRole('button', { name: '运行记录', exact: true }).click();
    await card
      .locator(`[data-task-run-list] [data-open-run="${runId}"]`)
      .click();
    await expect(banner).toContainText('后续重试：已完成');
    await expect(
      banner.getByRole('button', { name: '查看重试记录', exact: true }),
    ).toBeVisible();
    await expect(
      banner.getByRole('button', { name: '重跑这次输入', exact: true }),
    ).toHaveCount(0);
    await banner
      .getByRole('button', { name: '查看重试记录', exact: true })
      .click();
    await expect(card.locator('[data-task-state]')).toContainText('已完成');
    await expect(card.locator('[data-task-output]')).toContainText('processed');
    expect(submissions).toEqual([]);
  });

test('manual refresh preserves trigger edits and explicit discard restores the saved trigger', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-trigger]').click();
  await card.locator('[data-trigger-mode]').selectOption('interval');
  await card.locator('[data-trigger-interval]').fill('45');
  await expect(card.locator('[data-task-draft]')).toBeVisible();
  await card.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(card.locator('[data-trigger-mode]')).toHaveValue('interval');
  await expect(card.locator('[data-trigger-interval]')).toHaveValue('45');
  await card.getByRole('button', { name: '放弃更改', exact: true }).click();
  await expect(card.locator('[data-trigger-mode]')).toHaveValue('interval');
  await expect(card.locator('[data-trigger-interval]')).toHaveValue('1440');
  await expect(card.locator('[data-task-draft]')).toBeHidden();
});

test('save, start and cancel expose their pending state without duplicate submissions', async ({
  page,
}) => {
  const f = await fixture(page);
  let releaseSave!: () => void,
    releaseRun!: () => void,
    releaseCancel!: () => void;
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  const runGate = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });
  const cancelGate = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    if (route.request().method() === 'PUT') await saveGate;
    await route.fallback();
  });
  await page.route(`**/api/tasks/${taskId}/run`, async (route) => {
    await runGate;
    await route.fallback();
  });
  await page.route(`**/api/task-runs/${runId}/cancel`, async (route) => {
    await cancelGate;
    await route.fallback();
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card.locator('[data-edit-name]').fill('已明确保存的步骤');
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await expect(
    card.getByRole('button', { name: '正在保存…', exact: true }),
  ).toBeDisabled();
  await expect(card.locator('[data-edit-name]')).toBeDisabled();
  await expect(card.locator('[data-edit-code]')).toBeDisabled();
  await expect(card.locator('[data-edit-contract]')).toBeDisabled();
  releaseSave();
  await expect(card.locator('[data-task-draft]')).toBeHidden();
  await expect(
    card.getByRole('button', { name: '保存步骤', exact: true }),
  ).toBeEnabled();
  expect(f.requests.filter((r) => r.method === 'PUT')).toHaveLength(1);
  await card.getByRole('button', { name: '运行当前版本', exact: true }).click();
  await expect(
    card.getByRole('button', { name: '正在启动…', exact: true }),
  ).toBeDisabled();
  releaseRun();
  await expect(
    card.getByRole('button', { name: '取消运行', exact: true }),
  ).toBeVisible();
  await card.getByRole('button', { name: '取消运行', exact: true }).click();
  await expect(
    card.getByRole('button', { name: '正在取消…', exact: true }),
  ).toBeDisabled();
  releaseCancel();
  await expect(
    card.getByRole('button', { name: '正在取消…', exact: true }),
  ).toHaveCount(0);
  expect(f.requests.filter((r) => r.path.endsWith('/run'))).toHaveLength(1);
});

test('an unavailable task list has a visible retry and never looks like a new empty workspace', async ({
  page,
}) => {
  await fixture(page);
  let failed = true;
  await page.route('**/api/tasks', (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: 'unavailable' } })
      : route.fallback(),
  );
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  await expect(page.locator('[data-task-list-notice]')).toBeVisible();
  await expect(page.locator('[data-task-flow]')).toContainText(
    '暂时无法读取工作流',
  );
  await expect(
    page.getByRole('heading', { name: '从一个目标开始', exact: true }),
  ).toHaveCount(0);
  failed = false;
  await page.locator('[data-task-list-retry]').click();
  await expect(page.locator('[data-task-flow] .task-card')).toContainText(
    '信息摘要',
  );
  await expect(page.locator('[data-task-list-notice]')).toBeHidden();
});

test('a missing workflow in a refreshed list retains its edited card', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card.locator('[data-edit-name]').fill('仍然需要保留的本地编辑');
  await page.route('**/api/tasks', (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.getByText('资源与工具', { exact: true }).click();
  await page.getByRole('button', { name: '刷新任务列表', exact: true }).click();
  await expect(page.locator('[data-task-list-notice]')).toContainText(
    '未保存的更改仍保留',
  );
  await expect(card.locator('[data-edit-name]')).toHaveValue(
    '仍然需要保留的本地编辑',
  );
  await expect(card.locator('[data-task-draft]')).toBeVisible();
});

test('many declared datasets fold below the primary output description and remain available', async ({
  page,
}) => {
  await fixture(page);
  await page.route(`**/api/tasks/${taskId}`, (route) =>
    route.fulfill({
      json: {
        task: {
          id: taskId,
          revision: 1,
          definition: {
            ...structuredClone(definition),
            dataFlow: {
              inputs: [],
              outputs: [],
              outputDescription: '保存可以阅读的摘要。',
            },
            datasets: Array.from({ length: 9 }, (_, i) => ({
              name: 'dataset_' + i,
              title: '处理记录 ' + (i + 1),
              columns: [],
            })),
          },
        },
        runs: [],
      },
    }),
  );
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await expect(card.locator('[data-flow-destination-summary]')).toContainText(
    '保存可以阅读的摘要',
  );
  await expect(card.locator('.task-output-datasets > summary')).toHaveText(
    '9 个结果集',
  );
  await expect(card.locator('.task-output-datasets li').first()).toBeHidden();
  await card.locator('.task-output-datasets > summary').click();
  await expect(card.locator('.task-output-datasets li')).toHaveCount(9);
  await expect(card.locator('.task-output-datasets li').last()).toHaveText(
    '处理记录 9',
  );
  await expect(
    card.getByRole('button', { name: '查看已保存内容', exact: false }),
  ).toBeVisible();
});

test.describe('workflow touch controls', () => {
  test.use({ hasTouch: true });
  for (const width of [320, 390, 768]) {
    test(`canvas controls stay usable inside a ${width}px touch viewport`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await fixture(page);
      await page.goto('/#tasks');
      await page
        .getByRole('button', { name: '工作流详情', exact: true })
        .click();
      const controls = page.locator('[data-task-flow] .flow-canvas-controls');
      await expect(controls).toBeVisible();
      const bounds = (await controls.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      for (const button of await controls.locator('button').all()) {
        const box = (await button.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      }
    });
  }
});

test('a workflow cannot be started before its configuration finishes loading', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    await gate;
    await route.fallback();
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const run = page.locator('[data-task-flow] [data-action="run"]');
  await expect(run).toBeDisabled();
  release();
  await expect(run).toBeEnabled();
});

for (const editor of ['step', 'trigger'] as const) {
  test(`${editor} saving locks its submitted fields, preserves failed drafts and adopts the saved revision before further edits`, async ({
    page,
  }) => {
    const f = await fixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fail = true;
    await page.route(`**/api/tasks/${taskId}`, async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      await gate;
      if (fail)
        return route.fulfill({ status: 503, json: { error: 'TASK_BUSY' } });
      return route.fallback();
    });
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    const card = page.locator('[data-task-flow] .task-card');
    if (editor === 'step') {
      await card.locator('[data-node="summarize"]').click();
      await card.locator('[data-inspector-tab="code"]').first().click();
      await card.locator('[data-edit-name]').fill('保留本次步骤草稿');
    } else {
      await card.locator('[data-trigger]').click();
      await card.locator('[data-trigger-interval]').fill('15');
    }
    const selector =
      editor === 'step' ? '[data-task-editor]' : '[data-task-trigger-settings]';
    const field = card.locator(
      editor === 'step' ? '[data-edit-name]' : '[data-trigger-interval]',
    );
    const value = await field.inputValue();
    const heading = await card
      .locator('[data-task-node-heading]')
      .textContent();
    const save = card.getByRole('button', {
      name: editor === 'step' ? '保存步骤' : '保存触发方式',
      exact: true,
    });
    await save.click();
    await expect(field).toBeDisabled();
    for (const control of await card
      .locator(`${selector} input, ${selector} select, ${selector} textarea`)
      .all())
      await expect(control).toBeDisabled();
    await card.locator('[data-node="read"]').click();
    await expect(card.locator('[data-task-node-heading]')).toHaveText(heading!);
    release();
    await expect(card.locator('[data-task-error]')).toBeFocused();
    await expect(card.locator('[data-task-error]')).toContainText(
      '工作流正在执行操作',
    );
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue(value);
    await expect(card.locator('[data-task-draft]')).toBeVisible();
    fail = false;
    await save.click();
    await expect(card.locator('[data-task-meta]')).toContainText('版本 2');
    await expect(field).toHaveValue(value);
    await expect(card.locator('[data-task-draft]')).toBeHidden();
    await field.fill(editor === 'step' ? '第二次步骤编辑' : '20');
    await save.click();
    await expect(card.locator('[data-task-meta]')).toContainText('版本 3');
    expect(
      f.requests
        .filter((r) => r.method === 'PUT')
        .map((r) => (r.body as { revision: number }).revision),
    ).toEqual([1, 2]);
  });
}

for (const config of [
  {
    field: '[data-edit-contract]',
    disclosure: '输入输出、分流与资源配置',
    message: '步骤协议配置须为有效的 JSON。',
    step: true,
  },
  {
    field: '[data-trigger-input]',
    disclosure: '默认输入与参数结构',
    message: '默认输入须为有效的 JSON。',
    step: false,
  },
  {
    field: '[data-trigger-input-schema]',
    disclosure: '默认输入与参数结构',
    message: 'JSON Schema须为有效的 JSON。',
    step: false,
  },
  {
    field: '[data-flow-dataset-inputs]',
    disclosure: '业务输入输出声明',
    message: '引用工作流结果集须为有效的 JSON。',
    step: false,
  },
]) {
  test(`invalid ${config.field} reveals its owning disclosure and retains the complete draft`, async ({
    page,
  }) => {
    const f = await fixture(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    const card = page.locator('[data-task-flow] .task-card');
    if (config.step) {
      await card.locator('[data-node="summarize"]').click();
      await card.locator('[data-inspector-tab="code"]').first().click();
    } else await card.locator('[data-trigger]').click();
    const field = card.locator(config.field);
    const disclosure = field.locator('xpath=ancestor::details[1]');
    await disclosure.locator('summary').click();
    await field.fill('{ invalid draft');
    await disclosure.locator('summary').click();
    await card
      .getByRole('button', {
        name: config.step ? '保存步骤' : '保存触发方式',
        exact: true,
      })
      .click();
    await expect(disclosure).toHaveAttribute('open', '');
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport();
    await expect(field).toHaveValue('{ invalid draft');
    await expect(card.locator('[data-task-error]')).toHaveText(config.message);
    expect(f.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);
    await field.fill(config.field === '[data-trigger-input]' ? 'null' : '{}');
    await expect
      .poll(() =>
        field.evaluate((node) => (node as HTMLInputElement).validationMessage),
      )
      .toBe('');
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`workflow save failures focus a visible explanation while retaining drafts (${theme})`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ colorScheme: theme });
    await fixture(page);
    await page.route(`**/api/tasks/${taskId}`, (route) =>
      route.request().method() === 'PUT'
        ? route.fulfill({
            status: 409,
            json: { error: 'TASK_REVISION_CONFLICT' },
          })
        : route.fallback(),
    );
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    const card = page.locator('[data-task-flow] .task-card');
    await card.locator('[data-node="summarize"]').click();
    await card.locator('[data-inspector-tab="code"]').first().click();
    await card.locator('[data-edit-name]').fill('需要保留的步骤修改');
    await card.getByRole('button', { name: '保存步骤', exact: true }).click();
    await expect(card.locator('[data-task-error]')).toBeFocused();
    await expect(card.locator('[data-task-error]')).toBeInViewport();
    await expect(card.locator('[data-edit-name]')).toHaveValue(
      '需要保留的步骤修改',
    );
    if (theme === 'light')
      await auditAcrossThemes(page, info, 'workflow-step-save-failure');
  });
}

test('a clean step save cannot switch its target or page while its response is pending', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    if (route.request().method() === 'PUT') await gate;
    return route.fallback();
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await expect(card.locator('[data-edit-name]')).toBeDisabled();
  await card.locator('[data-node="read"]').click();
  await expect(card.locator('[data-task-node-heading]')).toHaveText('生成摘要');
  await card.locator('.task-view-tabs [data-task-page="history"]').click();
  await expect(card.locator('[data-task-page-panel="flow"]')).toBeVisible();
  release();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 2');
  await expect(card.locator('[data-edit-name]')).toBeEnabled();
  await expect(card.locator('[data-edit-name]')).toHaveValue('生成摘要');
});

test('an unconfirmed save response retains the draft and does not announce a saved revision', async ({
  page,
}) => {
  await fixture(page);
  await page.route(`**/api/tasks/${taskId}`, (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ json: { taskId, revision: 2 } })
      : route.fallback(),
  );
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card.locator('[data-edit-name]').fill('等待确认的编辑');
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await expect(card.locator('[data-task-error]')).toContainText(
    '保存结果暂时无法确认',
  );
  await expect(card.locator('[data-task-error]')).toBeFocused();
  await expect(card.locator('[data-task-draft]')).toBeVisible();
  await expect(card.locator('[data-edit-name]')).toHaveValue('等待确认的编辑');
  await expect(card.locator('[data-task-meta]')).toContainText('版本 1');
});

test('trigger editors expose accessible collection, table, calendar and interval controls', async ({
  page,
}, info) => {
  test.setTimeout(60_000);
  await fixture(page);
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-trigger]').click();
  for (const mode of ['collection', 'table', 'calendar', 'interval']) {
    await card.locator('[data-trigger-mode]').selectOption(mode);
    await auditAcrossThemes(page, info, 'workflow-trigger-' + mode);
  }
});

test('workflow status polling resumes after a save fails beyond a polling interval', async ({
  page,
}) => {
  await page.clock.install();
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    if (route.request().method() === 'GET') {
      reads++;
      return route.fallback();
    }
    await gate;
    return route.fulfill({ status: 503, json: { error: 'TASK_BUSY' } });
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card.locator('[data-edit-name]').fill('等待网络恢复');
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await page.clock.fastForward(3000);
  const before = reads;
  release();
  await expect(card.locator('[data-task-error]')).toContainText(
    '工作流正在执行操作',
  );
  await page.clock.fastForward(3000);
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(card.locator('[data-edit-name]')).toHaveValue('等待网络恢复');
});

test('workflow history, selected run evidence and historical code remain accessible and clearly read only', async ({
  page,
}, info) => {
  test.setTimeout(60_000);
  await fixture(page);
  const startedAt = '2026-12-03T02:00:00.000Z';
  const historical = { ...definition, name: '历史版本的信息摘要' };
  await page.route(`**/api/tasks/${taskId}`, (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          json: {
            task: { id: taskId, revision: 2, definition, nextRunAt: startedAt },
            runs: [
              {
                id: runId,
                revision: 1,
                trigger: 'manual',
                status: 'failed',
                startedAt,
                errorCode: 'TASK_MODEL_JSON_INVALID',
              },
            ],
          },
        })
      : route.fallback(),
  );
  await page.route(`**/api/task-runs/${runId}`, (route) =>
    route.fulfill({
      json: {
        run: {
          id: runId,
          revision: 1,
          definition: historical,
          status: 'failed',
          startedAt,
          errorCode: 'TASK_MODEL_JSON_INVALID',
          steps: definition.nodes.map((node) => ({
            nodeId: node.id,
            status: node.id === 'summarize' ? 'failed' : 'succeeded',
            input: { count: 2 },
            output: node.id === 'read' ? [{ title: '归档记录' }] : null,
            errorCode:
              node.id === 'summarize' ? 'TASK_MODEL_JSON_INVALID' : null,
            errorMessage: node.id === 'summarize' ? '模型未返回有效结果' : null,
            events: [],
          })),
        },
        results: [],
      },
    }),
  );
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('.task-view-tabs [data-task-page="history"]').click();
  await expect(card.locator('.task-run-card')).toHaveCount(1);
  await auditAcrossThemes(page, info, 'workflow-history');
  await card.locator('.task-run-card').click();
  await expect(card.locator('[data-task-title]')).toHaveText(
    '历史版本的信息摘要',
  );
  await expect(
    card.locator('[data-inspector-tab="evidence"]').first(),
  ).toBeFocused();
  await auditAcrossThemes(page, info, 'workflow-run-evidence');
  await card.locator('[data-inspector-tab="code"]').first().click();
  await expect(card.locator('[data-edit-code]')).toHaveAttribute(
    'readonly',
    '',
  );
  await expect(
    card.getByRole('button', { name: '保存步骤', exact: true }),
  ).toHaveCount(0);
  await auditAcrossThemes(page, info, 'workflow-historical-code');
  await card.getByRole('button', { name: '编辑当前版本', exact: true }).click();
  await expect(card.locator('[data-task-title]')).toHaveText('信息摘要');
  await card.locator('[data-inspector-tab="code"]').first().click();
  await expect(card.locator('[data-edit-code]')).not.toHaveAttribute(
    'readonly',
    '',
  );
});

test('a source inventory response cannot replace or unlock a clean trigger being saved', async ({
  page,
}) => {
  await fixture(page);
  let releaseSources!: () => void, releaseSave!: () => void;
  const sourcesGate = new Promise<void>((resolve) => {
    releaseSources = resolve;
  });
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  let overviewReads = 0;
  const sourceId = '44444444-4444-4444-8444-444444444444';
  const current = {
    id: taskId,
    revision: 1,
    definition: {
      ...definition,
      onCollection: {
        sourceIds: [sourceId],
        contentKinds: ['document'],
        batchSize: 3,
      },
    },
    nextRunAt: new Date().toISOString(),
  };
  await page.route('**/api/{overview,sources/catalog}*', async (route) => {
    overviewReads++;
    if (overviewReads > 1) await sourcesGate;
    return route.fulfill({
      json: {
        sources: overviewReads > 1 ? [{ id: sourceId, name: '归档渠道' }] : [],
      },
    });
  });
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    if (route.request().method() === 'PUT') {
      await saveGate;
      current.revision++;
      current.definition = route.request().postDataJSON().definition;
    }
    return route.fulfill({ json: { task: current, runs: [] } });
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-trigger]').click();
  await expect.poll(() => overviewReads).toBeGreaterThan(1);
  const sources = card.locator('[data-source-choice="scope"]');
  const original = await sources.elementHandle();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(sources).toBeDisabled();
  const inventoryResponse = page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname;
    return pathname === '/api/overview' || pathname === '/api/sources/catalog';
  });
  releaseSources();
  await (await inventoryResponse).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(card.locator('[data-task-trigger-settings]')).not.toContainText(
    '归档渠道',
  );
  await expect(sources).toBeDisabled();
  expect(
    await sources.evaluate((node, before) => node === before, original),
  ).toBe(true);
  releaseSave();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 2');
  await expect(sources).toBeChecked();
  await expect(sources.locator('..')).toHaveText('归档渠道');
});

test('a delayed save failure does not pull focus from a newer conversation draft', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    await gate;
    return route.fulfill({ status: 503, json: { error: 'TASK_BUSY' } });
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  await card.locator('[data-edit-name]').fill('保留工作流中的修改');
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await expect(card.locator('[data-edit-name]')).toBeDisabled();
  await page.locator('#nav-chat').click();
  await page.locator('#chat-input').fill('当前对话的草稿');
  release();
  await expect(card.locator('[data-edit-name]')).toBeEnabled();
  await expect(page.locator('#chat-input')).toBeFocused();
  await expect(page.locator('#chat-input')).toHaveValue('当前对话的草稿');
  await page.locator('#nav-tasks').click();
  await expect(card.locator('[data-edit-name]')).toHaveValue(
    '保留工作流中的修改',
  );
  await expect(card.locator('[data-task-error]')).toContainText(
    '工作流正在执行操作',
  );
});

const sourceChoices = Array.from({ length: 400 }, (_, i) => ({
  id: `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`,
  name: `研究来源 ${String(i).padStart(3, '0')}`,
}));

async function openCollectionPicker(
  page: Page,
  ids: string[] = [],
  priorityIds: string[] = [],
) {
  await fixture(page);
  const state = {
    task: {
      id: taskId,
      revision: 1,
      definition: {
        ...definition,
        onCollection: {
          sourceIds: ids,
          contentKinds: ['document'],
          batchSize: 3,
          ...(priorityIds.length ? { prioritySourceIds: priorityIds } : {}),
        },
      },
    },
    writes: [] as Array<{
      definition: {
        onCollection: { sourceIds: string[]; prioritySourceIds?: string[] };
      };
    }>,
  };
  await page.route('**/api/{overview,sources/catalog}*', (route) =>
    route.fulfill({ json: { sources: sourceChoices } }),
  );
  await page.route(`**/api/tasks/${taskId}`, (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      state.writes.push(body);
      state.task.definition = body.definition;
      state.task.revision++;
    }
    return route.fulfill({ json: { task: state.task, runs: [] } });
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-trigger]').click();
  await expect(card.locator('[data-source-choice="scope"]')).toHaveCount(
    400 + ids.filter((id) => !sourceChoices.some((s) => s.id === id)).length,
  );
  return { card, state };
}

test('source search preserves selections across 400 sources and never broadens an empty specific scope', async ({
  page,
}, info) => {
  const { card, state } = await openCollectionPicker(page);
  const scope = card.locator('[data-source-picker="scope"]');
  await expect(scope.locator('[data-source-options]')).toBeHidden();
  await scope.locator('[data-source-scope]').selectOption('selected');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(scope.locator('[data-source-scope]')).toBeFocused();
  await expect(card.locator('[data-task-error]')).toContainText(
    '请选择至少一个数据源',
  );
  expect(state.writes).toHaveLength(0);
  await scope.locator('[data-source-query]').fill('001');
  await scope
    .getByRole('checkbox', { name: '研究来源 001', exact: true })
    .check();
  await scope.locator('[data-source-query]').fill('399');
  await scope
    .getByRole('checkbox', { name: '研究来源 399', exact: true })
    .check();
  await expect(scope.locator('[data-source-count]')).toContainText('已选 2 个');
  await expect(scope.getByRole('checkbox')).toHaveCount(1);
  await auditAcrossThemes(page, info, 'workflow-source-search');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection.sourceIds).toEqual([
    sourceChoices[1].id,
    sourceChoices[399].id,
  ]);
  await expect(card.locator('[data-task-draft]')).toBeHidden();
  await expect(scope.locator('[data-source-row]').nth(0)).toHaveText(
    '研究来源 001',
  );
  await expect(scope.locator('[data-source-row]').nth(1)).toHaveText(
    '研究来源 399',
  );
  await scope.locator('[data-source-query]').fill('找不到的来源');
  await expect(scope.locator('[data-source-empty]')).toBeVisible();
  await expect(card.locator('[data-task-draft]')).toBeHidden();
  await scope.locator('[data-source-scope]').selectOption('all');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(2);
  expect(state.writes[1].definition.onCollection.sourceIds).toEqual([]);
});

test('priority source search is optional and saves the selected source without hidden search edits', async ({
  page,
}) => {
  const { card, state } = await openCollectionPicker(page, [
    sourceChoices[1].id,
    sourceChoices[399].id,
  ]);
  const priority = card.locator('[data-source-picker="priority"]');
  await expect(priority).toBeHidden();
  await card.locator('[data-collection-order]').selectOption('source');
  await priority.locator('[data-source-query]').fill('001');
  await expect(card.locator('[data-task-draft]')).toBeVisible();
  await priority
    .getByRole('checkbox', { name: '研究来源 001', exact: true })
    .check();
  await priority.locator('[data-source-query]').fill('399');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection.prioritySourceIds).toEqual([
    sourceChoices[1].id,
  ]);
});

test('unavailable saved sources remain explicit and retained until the user replaces them', async ({
  page,
}) => {
  const missing = '55555555-5555-4555-8555-555555555555';
  const { card, state } = await openCollectionPicker(page, [missing]);
  const scope = card.locator('[data-source-picker="scope"]');
  const unavailable = scope.locator(`[data-source-choice][value="${missing}"]`);
  await expect(unavailable).toBeChecked();
  await expect(unavailable.locator('..')).toContainText('不可用来源');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection.sourceIds).toEqual([missing]);
  await unavailable.uncheck();
  await scope.locator('[data-source-query]').fill('001');
  await scope
    .getByRole('checkbox', { name: '研究来源 001', exact: true })
    .check();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(2);
  expect(state.writes[1].definition.onCollection.sourceIds).toEqual([
    sourceChoices[1].id,
  ]);
});

for (const moveFocus of [false, true])
  test(`source read retry preserves trigger drafts with ${moveFocus ? 'newer field' : 'retry-owned'} focus`, async ({
    page,
  }, info) => {
    await fixture(page);
    let collectionRequested = false,
      failCatalog = true,
      release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/{overview,sources/catalog}*', async (route) => {
      if (!collectionRequested) return route.fulfill({ json: { sources: [] } });
      if (failCatalog) {
        failCatalog = false;
        return route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } });
      }
      await gate;
      return route.fulfill({ json: { sources: sourceChoices } });
    });
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    const card = page.locator('[data-task-flow] .task-card');
    await card.locator('[data-trigger]').click();
    collectionRequested = true;
    await card.locator('[data-trigger-mode]').selectOption('collection');
    await expect(card.locator('[data-source-retry]')).toBeVisible();
    await card.locator('[data-trigger-batch]').fill('7');
    await card.locator('[data-source-scope]').selectOption('selected');
    if (moveFocus)
      await auditAcrossThemes(page, info, 'workflow-source-load-error');
    await card.locator('[data-source-retry]').click();
    await expect(card.locator('[data-source-load-state]')).toContainText(
      '正在读取',
    );
    if (moveFocus) await card.locator('[data-trigger-batch]').focus();
    release();
    await expect(card.locator('[data-source-choice="scope"]')).toHaveCount(400);
    await expect(card.locator('[data-trigger-batch]')).toHaveValue('7');
    await expect(
      card.locator(
        moveFocus
          ? '[data-trigger-batch]'
          : '[data-source-picker="scope"] [data-source-query]',
      ),
    ).toBeFocused();
    await expect(card.locator('[data-source-scope]')).toHaveValue('selected');
    await expect(card.locator('[data-task-draft]')).toBeVisible();
  });

for (const initialWidth of [390, 1728])
  test(`focused workflow code retains its draft and position across columns from ${initialWidth}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: initialWidth, height: 906 });
    await fixture(page);
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    const card = page.locator('[data-task-flow] .task-card');
    await card.locator('[data-node="summarize"]').click();
    await card.locator('[data-inspector-tab="code"]').first().click();
    const code = card.locator('[data-edit-code]');
    const draft = 'export default async function() { return "保留草稿"; }';
    await code.fill(draft);
    await code.evaluate((node: HTMLTextAreaElement) => {
      node.setSelectionRange(7, 14);
    });
    const original = await code.elementHandle();
    for (const width of [1728, 390, 1728, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(code).toBeFocused();
      await expect(code).toBeInViewport({ ratio: 0.7 });
      await expect(code).toHaveValue(draft);
      expect(
        await code.evaluate((node: HTMLTextAreaElement) => [
          node.selectionStart,
          node.selectionEnd,
        ]),
      ).toEqual([7, 14]);
      expect(
        await code.evaluate((node, before) => node === before, original),
      ).toBe(true);
    }
  });

for (const theme of ['light', 'dark'] as const)
  for (const viewport of [
    { width: 320, height: 480 },
    { width: 390, height: 844 },
    { width: 568, height: 320 },
    { width: 844, height: 390 },
    { width: 1024, height: 540 },
    { width: 1728, height: 540 },
    { width: 2560, height: 1440 },
    { width: 3840, height: 2160 },
  ])
    test(`${theme} workflow editing has one outer scroll owner and visible keyboard controls at ${viewport.width}x${viewport.height}`, async ({
      page,
      browserName,
    }, info) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: theme });
      await fixture(page);
      await page.goto('/#tasks');
      await page
        .getByRole('button', { name: '工作流详情', exact: true })
        .click();
      const card = page.locator('[data-task-flow] .task-card');
      const node = card.locator('[data-node="summarize"]');
      await card.locator('[data-canvas-fit]').click();
      await expect
        .poll(() =>
          node.evaluate((element) => {
            const box = element.getBoundingClientRect();
            const hit = document.elementFromPoint(
              box.x + box.width / 2,
              box.y + box.height / 2,
            );
            return hit === element || element.contains(hit);
          }),
        )
        .toBe(true);
      await node.click();
      await card.locator('[data-inspector-tab="code"]').first().click();
      const code = card.locator('[data-edit-code]');
      const draft =
        definition.nodes[1].code +
        '\n' +
        Array.from({ length: 120 }, (_, i) => `// 检查代码第 ${i + 1} 行`).join(
          '\n',
        );
      await code.fill(draft);
      await code.press(
        process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home',
      );
      await expect
        .poll(() => code.evaluate((e: HTMLTextAreaElement) => e.selectionStart))
        .toBe(0);
      await expect(code).toBeInViewport({ ratio: 0.99 });
      await expect.poll(() => code.evaluate((e) => e.scrollTop)).toBe(0);
      expect(
        await card
          .locator('.task-inspector-body')
          .evaluate((e) => e.scrollHeight - e.clientHeight),
      ).toBeLessThanOrEqual(1);
      expect(
        await code.evaluate((e) => {
          const r = e.getBoundingClientRect();
          return document.elementFromPoint(r.left + 16, r.top + 16) === e;
        }),
      ).toBe(true);
      const summaries = card.locator('[data-task-editor] > details > summary');
      for (const target of [
        summaries.nth(0),
        summaries.nth(1),
        card.locator('[data-action="save-node"]'),
      ]) {
        await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
        await expect(target).toBeFocused();
        await expect(target).toBeInViewport({ ratio: 0.99 });
        expect(
          await target.evaluate((e) => {
            const r = e.getBoundingClientRect();
            return e.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            );
          }),
        ).toBe(true);
      }
      const panel = card.locator('[data-task-detail]'),
        graph = card.locator('.task-flow-canvas');
      const sideBySide = await panel.evaluate(
        (e) =>
          e.getBoundingClientRect().left >
          e
            .parentElement!.querySelector('.task-flow-canvas')!
            .getBoundingClientRect().left +
            100,
      );
      if (sideBySide) {
        await expect(graph).toBeInViewport({ ratio: 0.99 });
        expect(
          await graph.evaluate((e) => e.getBoundingClientRect().top),
        ).toBeGreaterThanOrEqual(-1);
      }
      if (viewport.width === 844 || viewport.width === 1728)
        await assertAccessible(
          page,
          info,
          `workflow-short-editor-${viewport.width === 844 ? 'landscape' : 'desktop'}-${theme}-${viewport.width}`,
        );
      await code.press('Escape');
      await expect(panel).not.toHaveClass(/is-open/);
      await expect(node).toBeFocused();
      await expect(node).toBeInViewport({ ratio: 0.99 });
      await node.press('Enter');
      await card.locator('[data-inspector-tab="code"]').first().click();
      await expect(code).toHaveValue(draft);
      await expect(card.locator('[data-task-draft]')).toBeVisible();
      await card.getByRole('button', { name: '放弃更改', exact: true }).click();
      await card
        .getByRole('button', { name: '关闭步骤详情', exact: true })
        .click();
      await expect(node).toBeFocused();
    });

for (const theme of ['light', 'dark'] as const)
  for (const width of [390, 1440])
    test(`${theme} source checklist supports a single Tab stop and native checked state at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: theme });
      const { card, state } = await openCollectionPicker(page);
      const picker = card.locator('[data-source-picker="scope"]');
      const query = picker.locator('[data-source-query]');
      const choice = (i: number) =>
        picker.locator(`[data-source-choice][value="${sourceChoices[i].id}"]`);
      await picker.locator('[data-source-scope]').selectOption('selected');
      await query.fill('研究来源 39');
      await query.press('Tab');
      await expect(choice(390)).toBeFocused();
      await page.keyboard.press('Space');
      await expect(choice(390)).toBeChecked();
      await page.keyboard.press('ArrowDown');
      await expect(choice(391)).toBeFocused();
      await page.keyboard.press('Space');
      await expect(choice(391)).toBeChecked();
      await page.keyboard.press('End');
      await expect(choice(399)).toBeFocused();
      await expect(choice(399)).toBeInViewport({ ratio: 0.99 });
      await page.keyboard.press('Home');
      await expect(choice(390)).toBeFocused();
      await assertAccessible(
        page,
        info,
        `workflow-source-keyboard-${theme}-${width}`,
      );
      await page.keyboard.press('Tab');
      await expect(card.locator('[data-collection-order]')).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(choice(390)).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(query).toBeFocused();
      await query.fill('001');
      await query.press('Tab');
      await expect(choice(1)).toBeFocused();
      await page.keyboard.press('Space');
      await expect(picker.locator('[data-source-count]')).toContainText(
        '已选 3 个',
      );
      await card
        .getByRole('button', { name: '保存触发方式', exact: true })
        .click();
      await expect.poll(() => state.writes.length).toBe(1);
      expect(state.writes[0].definition.onCollection.sourceIds).toEqual([
        sourceChoices[1].id,
        sourceChoices[390].id,
        sourceChoices[391].id,
      ]);
      await query.fill('无匹配来源');
      await query.press('Tab');
      await expect(card.locator('[data-collection-order]')).toBeFocused();
      await expect(card.locator('[data-task-draft]')).toBeHidden();
    });

for (const initialWidth of [390, 1440])
  test(`reading workflow output preserves the visible record during reflow from ${initialWidth}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: initialWidth, height: 844 });
    await fixture(page);
    const startedAt = '2026-12-03T02:00:00.000Z';
    await page.route(`**/api/tasks/${taskId}`, (route) =>
      route.fulfill({
        json: {
          task: { id: taskId, revision: 1, definition },
          runs: [
            {
              id: runId,
              revision: 1,
              status: 'succeeded',
              trigger: 'manual',
              startedAt,
            },
          ],
        },
      }),
    );
    await page.route(`**/api/task-runs/${runId}`, (route) =>
      route.fulfill({
        json: {
          run: {
            id: runId,
            revision: 1,
            definition,
            status: 'succeeded',
            startedAt,
            steps: definition.nodes.map((node) => ({
              nodeId: node.id,
              status: 'succeeded',
              input: null,
              events: [],
              output: Array.from({ length: 28 }, (_, i) => ({
                title: `归档记录 ${i}`,
                content:
                  '这是运行保存的正文材料，用于检查记录阅读时的稳定位置。'.repeat(
                    8,
                  ),
              })),
            })),
          },
          results: [],
        },
      }),
    );
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    const card = page.locator('[data-task-flow] .task-card');
    await card.locator('.task-view-tabs [data-task-page="history"]').click();
    await card.locator('.task-run-card').click();
    await card.locator('[data-node="summarize"]').click();
    await card
      .locator('.task-inspector-tabs [data-inspector-tab="output"]')
      .click();
    const record = card
      .locator('[data-task-output] .task-value-list > article')
      .nth(12);
    await record.evaluate((e) => e.scrollIntoView({ block: 'start' }));
    // scrollIntoView honors the reader's scroll spacing. Move the pointer into
    // the record and scroll beyond that spacing to exercise partial visibility.
    const recordBounds = (await record.boundingBox())!;
    await page.mouse.move(
      recordBounds.x + recordBounds.width / 2,
      Math.max(100, recordBounds.y + 10),
    );
    await page.mouse.wheel(0, Math.max(0, recordBounds.y) + 65);
    await expect
      .poll(() => record.evaluate((e) => e.getBoundingClientRect().top))
      .toBeLessThan(-20);
    await expect(
      card.locator('.task-inspector-tabs [data-inspector-tab="output"]'),
    ).not.toBeInViewport();
    for (const width of [initialWidth === 390 ? 1440 : 390, initialWidth]) {
      await page.setViewportSize({ width, height: 844 });
      await expect
        .poll(() => record.evaluate((e) => e.getBoundingClientRect().top))
        .toBeLessThan(100);
      await expect
        .poll(() => record.evaluate((e) => e.getBoundingClientRect().bottom))
        .toBeGreaterThan(0);
      await expect(
        card.locator('.task-inspector-tabs [data-inspector-tab="output"]'),
      ).not.toBeInViewport();
    }
  });

test('priority choices preserve the native selection and let Tab continue to the next active setting', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { card, state } = await openCollectionPicker(page);
  const picker = card.locator('[data-source-picker="priority"]');
  const order = card.locator('[data-collection-order]');
  await order.selectOption('source');
  await order.press('Tab');
  await expect(picker.locator('[data-source-query]')).toBeFocused();
  await picker.locator('[data-source-query]').fill('399');
  await page.keyboard.press('Tab');
  const last = picker.locator(
    `[data-source-choice][value="${sourceChoices[399].id}"]`,
  );
  await expect(last).toBeFocused();
  await page.keyboard.press('Space');
  await expect(last).toBeChecked();
  await page.keyboard.press('Shift+Tab');
  await picker.locator('[data-source-query]').fill('');
  await page.keyboard.press('Tab');
  await expect(last).toBeFocused();
  await page.keyboard.press('Home');
  const first = picker.locator(
    `[data-source-choice][value="${sourceChoices[0].id}"]`,
  );
  await expect(first).toBeFocused();
  await expect(first).not.toBeChecked();
  await page.keyboard.press('Tab');
  await expect(card.locator('[data-trigger-batch]')).toBeFocused();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection.prioritySourceIds).toEqual([
    sourceChoices[399].id,
  ]);
});

test('removing a task card releases window listeners and a late read cannot recreate its canvas', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const listeners = new Map<
      string,
      Set<EventListenerOrEventListenerObject>
    >();
    const add = window.addEventListener,
      remove = window.removeEventListener;
    window.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (type === 'resize' || type === 'scroll') {
        const group =
          listeners.get(type) ?? new Set<EventListenerOrEventListenerObject>();
        group.add(listener);
        listeners.set(type, group);
      }
      add.call(window, type, listener, options);
    }) as typeof window.addEventListener;
    window.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) => {
      listeners.get(type)?.delete(listener);
      remove.call(window, type, listener, options);
    }) as typeof window.removeEventListener;
    (window as Window & { listenerCount?: () => number }).listenerCount = () =>
      [...listeners.values()].reduce((sum, group) => sum + group.size, 0);
  });
  await page.clock.install();
  await fixture(page);
  const otherId = '66666666-6666-4666-8666-666666666666';
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        items: [taskId, otherId].map((id) => ({
          id,
          revision: 1,
          name: id === taskId ? '信息摘要' : '另一个工作流',
          enabled: false,
          nodeCount: 2,
        })),
      },
    }),
  );
  await page.route(`**/api/tasks/${otherId}`, (route) =>
    route.fulfill({
      json: {
        task: {
          id: otherId,
          revision: 1,
          definition: { ...definition, name: '另一个工作流' },
        },
        runs: [],
      },
    }),
  );
  const switchTask = async (id: string) => {
    const button = page.locator(`[data-open-task="${id}"]`);
    if (!(await button.isVisible()))
      await page.locator('#tasks-page .task-browser > summary').click();
    await button.click();
  };
  let held = false,
    pending = false,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/tasks/${taskId}`, async (route) => {
    if (held && route.request().method() === 'GET') {
      pending = true;
      await gate;
    }
    return route.fallback();
  });
  await page.goto('/#tasks');
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator(
    `[data-task-flow] [data-task-id="${taskId}"] .task-card`,
  );
  await expect(card.locator('.react-flow')).toHaveCount(1);
  const count = () =>
    page.evaluate(() =>
      (window as Window & { listenerCount: () => number }).listenerCount(),
    );
  await card.locator('[data-node="summarize"]').click();
  await card
    .locator('.task-inspector-tabs [data-inspector-tab="code"]')
    .click();
  await card.locator('[data-edit-name]').fill('移除后仍保留草稿');
  held = true;
  await card.getByRole('button', { name: '刷新', exact: true }).click();
  await expect.poll(() => pending).toBe(true);
  await switchTask(otherId);
  await expect(
    page.locator(`[data-task-id="${otherId}"] .react-flow`),
  ).toHaveCount(1);
  const mounted = await count();
  await page.clock.runFor(2700);
  await expect.poll(count).toBeLessThan(mounted);
  const removed = await count();
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === `/api/tasks/${taskId}`,
  );
  release();
  await (await response).finished();
  await page.clock.runFor(100);
  expect(await count()).toBeLessThanOrEqual(removed);
  await switchTask(taskId);
  await expect(card.locator('.react-flow')).toHaveCount(1);
  await expect(card.locator('[data-edit-name]')).toHaveValue(
    '移除后仍保留草稿',
  );
  await expect(card.locator('[data-task-draft]')).toBeVisible();
});

test('priority sources only offer the current specific collection scope', async ({
  page,
}) => {
  const { card } = await openCollectionPicker(page, [
    sourceChoices[1].id,
    sourceChoices[2].id,
  ]);
  const priority = card.locator('[data-source-picker="priority"]');
  await card.locator('[data-collection-order]').selectOption('source');
  await expect(priority.getByRole('checkbox')).toHaveCount(2);
  await expect(
    priority.getByRole('checkbox', { name: '研究来源 001', exact: true }),
  ).toBeVisible();
  await priority.locator('[data-source-query]').fill('399');
  await expect(priority.getByRole('checkbox')).toHaveCount(0);
  await expect(priority.locator('[data-source-empty]')).toBeVisible();
});

test('narrowing a scope retains out-of-scope priorities for explicit recovery even through search', async ({
  page,
}, info) => {
  const { card, state } = await openCollectionPicker(
    page,
    [sourceChoices[1].id, sourceChoices[399].id],
    [sourceChoices[399].id],
  );
  const scope = card.locator('[data-source-picker="scope"]'),
    priority = card.locator('[data-source-picker="priority"]');
  const scopeLast = scope.locator(
    `[data-source-choice][value="${sourceChoices[399].id}"]`,
  );
  const priorityLast = priority.locator(
    `[data-source-choice][value="${sourceChoices[399].id}"]`,
  );
  await card.locator('[data-trigger-batch]').fill('7');
  await scopeLast.uncheck();
  await priority.locator('[data-source-query]').fill('001');
  await expect(priorityLast).toBeChecked();
  await expect(priorityLast).toBeVisible();
  await expect(priorityLast.locator('..')).toContainText('不在当前订阅范围');
  await expect(priority.locator('[data-source-scope-warning]')).toContainText(
    '有 1 个优先来源',
  );
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(priority.locator('[data-source-query]')).toBeFocused();
  await expect(priority).toBeVisible();
  await expect(card.locator('[data-task-error]')).toContainText(
    '优先来源须在当前订阅范围内',
  );
  expect(state.writes).toHaveLength(0);
  await auditAcrossThemes(page, info, 'workflow-priority-outside-scope');
  await scopeLast.check();
  await expect(priority.locator('[data-source-scope-warning]')).toBeHidden();
  await expect(priorityLast).toBeChecked();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection.prioritySourceIds).toEqual([
    sourceChoices[399].id,
  ]);
  await scopeLast.uncheck();
  await priorityLast.uncheck();
  await expect(card.locator('[data-collection-order]')).toBeFocused();
  await expect(priorityLast).toBeHidden();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(2);
  expect(state.writes[1].definition.onCollection.sourceIds).toEqual([
    sourceChoices[1].id,
  ]);
  expect(state.writes[1].definition.onCollection).not.toHaveProperty(
    'prioritySourceIds',
  );
  await expect(card.locator('[data-trigger-batch]')).toHaveValue('7');
});

test('all-to-specific scope changes retain priority bindings and distinguish an empty scope', async ({
  page,
}) => {
  const { card, state } = await openCollectionPicker(
    page,
    [],
    [sourceChoices[399].id],
  );
  const scope = card.locator('[data-source-picker="scope"]'),
    priority = card.locator('[data-source-picker="priority"]');
  await scope.locator('[data-source-scope]').selectOption('selected');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(scope.locator('[data-source-scope]')).toBeFocused();
  await expect(card.locator('[data-task-error]')).toContainText(
    '请选择至少一个数据源',
  );
  expect(state.writes).toHaveLength(0);
  await scope
    .locator(`[data-source-choice][value="${sourceChoices[1].id}"]`)
    .check();
  await expect(priority.getByRole('checkbox')).toHaveCount(2);
  await expect(priority.locator('[data-source-scope-warning]')).toBeVisible();
  await scope.locator('[data-source-scope]').selectOption('all');
  await expect(priority.getByRole('checkbox')).toHaveCount(400);
  await expect(priority.locator('[data-source-scope-warning]')).toBeHidden();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection).toMatchObject({
    sourceIds: [],
    prioritySourceIds: [sourceChoices[399].id],
  });
});

test('a missing priority binding stays unavailable but inside its saved scope', async ({
  page,
}) => {
  const missing = '55555555-5555-4555-8555-555555555555';
  const { card, state } = await openCollectionPicker(
    page,
    [missing],
    [missing],
  );
  const priority = card.locator('[data-source-picker="priority"]');
  const choice = priority.locator(`[data-source-choice][value="${missing}"]`);
  await expect(choice).toBeChecked();
  await expect(choice.locator('..')).toContainText('不可用来源');
  await expect(choice).not.toHaveAttribute('data-source-outside', '');
  await expect(priority.locator('[data-source-scope-warning]')).toBeHidden();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection).toMatchObject({
    sourceIds: [missing],
    prioritySourceIds: [missing],
  });
});

for (const kind of ['scope', 'priority'] as const)
  test(`${kind} selection reports the actual 200-source bound before writing and recovers after deselection`, async ({
    page,
  }) => {
    const selected = sourceChoices.slice(0, 200).map((source) => source.id);
    const { card, state } = await openCollectionPicker(
      page,
      kind === 'scope' ? selected : [],
      kind === 'priority' ? selected : [],
    );
    const picker = card.locator(`[data-source-picker="${kind}"]`);
    const extra = picker.locator(
      `[data-source-choice][value="${sourceChoices[200].id}"]`,
    );
    await extra.check();
    await card
      .getByRole('button', { name: '保存触发方式', exact: true })
      .click();
    await expect(
      picker.locator(
        kind === 'scope' ? '[data-source-scope]' : '[data-source-query]',
      ),
    ).toBeFocused();
    await expect(card.locator('[data-task-error]')).toContainText('200');
    expect(state.writes).toHaveLength(0);
    await extra.uncheck();
    await card
      .getByRole('button', { name: '保存触发方式', exact: true })
      .click();
    await expect.poll(() => state.writes.length).toBe(1);
    expect(
      kind === 'scope'
        ? state.writes[0].definition.onCollection.sourceIds
        : state.writes[0].definition.onCollection.prioritySourceIds,
    ).toHaveLength(200);
  });

test('a failed narrowed-scope save retains its filtered priority choice for retry', async ({
  page,
}) => {
  const { card, state } = await openCollectionPicker(
    page,
    [sourceChoices[1].id, sourceChoices[399].id],
    [sourceChoices[1].id],
  );
  const scope = card.locator('[data-source-picker="scope"]'),
    priority = card.locator('[data-source-picker="priority"]');
  let fail = true;
  await page.route(`**/api/tasks/${taskId}`, (route) =>
    route.request().method() === 'PUT' && fail
      ? route.fulfill({ status: 503, json: { error: 'TASK_BUSY' } })
      : route.fallback(),
  );
  await scope
    .locator(`[data-source-choice][value="${sourceChoices[399].id}"]`)
    .uncheck();
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('[data-task-error]')).toContainText(
    '工作流正在执行操作',
  );
  await expect(priority.getByRole('checkbox')).toHaveCount(1);
  await expect(
    priority.getByRole('checkbox', { name: '研究来源 001', exact: true }),
  ).toBeChecked();
  await expect(card.locator('[data-task-draft]')).toBeVisible();
  fail = false;
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection).toMatchObject({
    sourceIds: [sourceChoices[1].id],
    prioritySourceIds: [sourceChoices[1].id],
  });
});

test('a single-source scope hides redundant priority setup while retaining existing choices for review', async ({
  page,
}) => {
  const { card, state } = await openCollectionPicker(page, [
    sourceChoices[1].id,
  ]);
  const scope = card.locator('[data-source-picker="scope"]'),
    priority = card.locator('[data-source-picker="priority"]');
  await expect(priority).toBeHidden();
  const second = scope.locator(
    `[data-source-choice][value="${sourceChoices[2].id}"]`,
  );
  await expect(
    card.locator('[data-collection-order] option[value="source"]'),
  ).toHaveJSProperty('disabled', true);
  await second.check();
  await expect(
    card.locator('[data-collection-order] option[value="source"]'),
  ).toHaveJSProperty('disabled', false);
  await expect(priority).toBeHidden();
  await card.locator('[data-collection-order]').selectOption('source');
  const first = priority.locator(
    `[data-source-choice][value="${sourceChoices[1].id}"]`,
  );
  await first.check();
  await second.uncheck();
  await expect(priority).toBeVisible();
  await expect(first).toBeChecked();
  await first.uncheck();
  await expect(priority).toBeHidden();
  await expect(card.locator('[data-collection-order]')).toBeFocused();
  expect(state.writes).toHaveLength(0);
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection.sourceIds).toEqual([
    sourceChoices[1].id,
  ]);
  expect(state.writes[0].definition.onCollection).not.toHaveProperty(
    'prioritySourceIds',
  );
  await scope.locator('[data-source-scope]').selectOption('all');
  await expect(
    card.locator('[data-collection-order] option[value="source"]'),
  ).toHaveJSProperty('disabled', false);
  await expect(priority).toBeHidden();
});

test('collection ordering selects one mode, retains inactive drafts and writes only the selected policy', async ({
  page,
}, info) => {
  const { card, state } = await openCollectionPicker(
    page,
    [],
    [sourceChoices[1].id],
  );
  const order = card.getByRole('combobox', { name: '处理顺序', exact: true });
  const recent = card.locator('[data-trigger-recent-minutes]');
  const priority = card.locator('[data-source-picker="priority"]');
  await expect(order).toHaveValue('source');
  await expect(priority).toBeVisible();
  await expect(recent).toBeHidden();
  await order.selectOption('recent');
  await expect(priority).toBeHidden();
  await expect(recent).toBeVisible();
  await recent.fill('45');
  await order.selectOption('source');
  await expect(priority.locator('[data-source-choice]:checked')).toHaveValue(
    sourceChoices[1].id,
  );
  await order.selectOption('oldest');
  await expect(priority).toBeHidden();
  await expect(recent).toBeHidden();
  await order.selectOption('recent');
  await expect(recent).toHaveValue('45');
  await auditAcrossThemes(page, info, 'workflow-collection-order-recent');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection).toMatchObject({
    sourceIds: [],
    recentWindowSeconds: 2700,
  });
  expect(state.writes[0].definition.onCollection).not.toHaveProperty(
    'prioritySourceIds',
  );
  await expect(order).toHaveValue('recent');
  await order.selectOption('oldest');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(2);
  expect(state.writes[1].definition.onCollection).not.toHaveProperty(
    'prioritySourceIds',
  );
  expect(state.writes[1].definition.onCollection).not.toHaveProperty(
    'recentWindowSeconds',
  );
});

test('priority and recent modes require their own input and switching away ignores inactive errors', async ({
  page,
}) => {
  const { card, state } = await openCollectionPicker(page);
  const order = card.locator('[data-collection-order]');
  await expect(order).toHaveValue('oldest');
  await order.selectOption('source');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(
    card.locator('[data-source-picker="priority"] [data-source-query]'),
  ).toBeFocused();
  await expect(card.locator('[data-task-error]')).toContainText(
    '请选择至少一个优先来源',
  );
  expect(state.writes).toHaveLength(0);
  await order.selectOption('recent');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('[data-trigger-recent-minutes]')).toBeFocused();
  expect(state.writes).toHaveLength(0);
  await card.locator('[data-trigger-recent-minutes]').fill('10081');
  await order.selectOption('oldest');
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection).not.toHaveProperty(
    'recentWindowSeconds',
  );
  expect(state.writes[0].definition.onCollection).not.toHaveProperty(
    'prioritySourceIds',
  );
});

test('an inactive priority conflict does not block choosing recent order and a failed save preserves that choice', async ({
  page,
}) => {
  const { card, state } = await openCollectionPicker(
    page,
    [sourceChoices[1].id, sourceChoices[2].id],
    [sourceChoices[2].id],
  );
  await card
    .locator(`[data-source-choice="scope"][value="${sourceChoices[2].id}"]`)
    .uncheck();
  const order = card.locator('[data-collection-order]');
  await order.selectOption('recent');
  await card.locator('[data-trigger-recent-minutes]').fill('30');
  let failed = true;
  await page.route(`**/api/tasks/${taskId}`, (route) =>
    route.request().method() === 'PUT' && failed
      ? route.fulfill({ status: 503, json: { error: 'TASK_BUSY' } })
      : route.fallback(),
  );
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect(card.locator('[data-task-error]')).toContainText(
    '工作流正在执行操作',
  );
  await expect(order).toHaveValue('recent');
  await expect(card.locator('[data-trigger-recent-minutes]')).toHaveValue('30');
  await order.selectOption('source');
  await expect(
    card.locator('[data-source-picker="priority"] [data-source-scope-warning]'),
  ).toBeVisible();
  await order.selectOption('recent');
  failed = false;
  await card.getByRole('button', { name: '保存触发方式', exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0].definition.onCollection).toMatchObject({
    sourceIds: [sourceChoices[1].id],
    recentWindowSeconds: 1800,
  });
  expect(state.writes[0].definition.onCollection).not.toHaveProperty(
    'prioritySourceIds',
  );
});

for (const theme of ['light', 'dark'] as const)
  for (const width of [320, 390, 650, 651, 768, 1440, 1920, 3840])
    test(`${theme} collection order reveals only applicable settings at ${width}px`, async ({
      page,
    }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 650 });
      const { card } = await openCollectionPicker(
        page,
        [sourceChoices[1].id, sourceChoices[399].id],
        [sourceChoices[1].id],
      );
      const order = card.locator('[data-collection-order]');
      const recent = card.locator('[data-trigger-recent-minutes]');
      const priority = card.locator('[data-source-picker="priority"]');
      for (const mode of ['oldest', 'recent', 'source']) {
        await order.selectOption(mode);
        await expect(recent).toBeVisible({ visible: mode === 'recent' });
        await expect(priority).toBeVisible({ visible: mode === 'source' });
        const field =
          mode === 'recent'
            ? recent
            : mode === 'source'
              ? priority.locator('[data-source-query]')
              : order;
        if (mode === 'recent') await recent.fill('60');
        await field.focus();
        await expect(field).toBeInViewport({ ratio: 0.99 });
        expect(
          await field.evaluate((e) => {
            const r = e.getBoundingClientRect();
            return e.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            );
          }),
        ).toBe(true);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth > innerWidth,
          ),
        ).toBe(false);
        if (theme === 'light' && (width === 390 || width === 1440))
          await page.screenshot({ path: info.outputPath(`order-${mode}.png`) });
      }
    });

for (const width of [390, 1440])
  test(`model setup returns to the same workflow assistant and retries its original context at ${width}px`, async ({
    page,
  }) => {
    await fixture(page);
    await page.setViewportSize({ width, height: 844 });
    const requests: Array<{
      message: string;
      retry?: boolean;
      taskContext?: unknown;
    }> = [];
    let fail = true;
    await page.route('**/api/settings/llm', (route) =>
      route.fulfill({
        json: { llm: { profiles: [], routing: { rules: [] } } },
      }),
    );
    await page.route('**/api/agent/chat/stream', (route) => {
      requests.push(route.request().postDataJSON());
      return fail
        ? route.fulfill({
            status: 400,
            json: { error: 'LLM_NOT_CONFIGURED', message: '请先配置 AI 模型' },
          })
        : route.fallback();
    });
    await page.goto('/#tasks');
    await page.getByRole('button', { name: '工作流详情', exact: true }).click();
    await expect(page.locator('[data-task-flow] .task-card')).toBeVisible();
    await page.getByRole('button', { name: '展开助手', exact: true }).click();
    await page.locator('#chat-input').fill('请调整这条工作流的摘要长度');
    await page.locator('#chat-send').click();
    const setup = page.getByRole('button', {
      name: '配置 AI 模型',
      exact: true,
    });
    await expect(setup).toBeVisible();
    await page.locator('#chat-input').fill('保留稍后发送的工作流问题');
    await setup.click();
    await expect(page.locator('#settings-llm')).toBeVisible();
    await page.goBack();
    await expect(page.locator('#tasks-page')).toBeVisible();
    await expect(page.locator('#chat-input')).toHaveValue(
      '保留稍后发送的工作流问题',
    );
    await expect(setup).toBeVisible();
    fail = false;
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await expect(page.locator('#chat-messages')).toContainText(
      '已了解你的修改要求',
    );
    expect(requests).toHaveLength(2);
    expect(requests[0].taskContext).toMatchObject({
      taskId,
      revision: 1,
      action: 'adjust-workflow',
    });
    expect(requests[1].taskContext).toEqual(requests[0].taskContext);
    expect(requests[1].message).toBe(requests[0].message);
    await expect(page.locator('#chat-input')).toHaveValue(
      '保留稍后发送的工作流问题',
    );
  });

test('workflow refresh recovers a failed read while retaining drafts and unrelated save guidance', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#tasks/' + taskId);
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card
    .locator('.task-inspector-tabs [data-inspector-tab="code"]')
    .click();
  const name = card.locator('[data-edit-name]');
  await name.fill('保留这一版草稿');
  let failed = true;
  await page.route('**/api/tasks/' + taskId, (route) =>
    failed
      ? route.fulfill({ status: 404, json: { error: 'TASK_NOT_FOUND' } })
      : route.fallback(),
  );
  await card.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(card.locator('[data-task-error]')).toContainText(
    '已有编辑仍保留',
  );
  await expect(name).toHaveValue('保留这一版草稿');
  await expect(card.locator('[data-task-content]')).toBeVisible();
  failed = false;
  await card.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(card.locator('[data-task-error]')).toBeEmpty();
  await expect(name).toHaveValue('保留这一版草稿');
  await expect(card.locator('[data-task-draft]')).toBeVisible();
  await card.getByRole('button', { name: '运行当前版本', exact: true }).click();
  await expect(card.locator('[data-task-error]')).toContainText('请先保存更改');
  await card.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(card.locator('[data-task-error]')).toContainText('请先保存更改');
  await expect(name).toHaveValue('保留这一版草稿');
});

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(`${language} ${theme} native workflow zoom`, () => {
      zoomTest.use({ colorScheme: theme });
      zoomTest(
        'native workflow zoom keeps the code draft and editor focus usable',
        async ({ page, zoom }, info) => {
          await page.addInitScript(
            (lang) => localStorage.setItem('ui_language', lang),
            language,
          );
          const zoomFixture = await fixture(page, false, language);
          await page.goto('/#tasks/' + taskId);
          const card = page.locator('[data-task-flow] .task-card');
          await card.locator('[data-node="summarize"]').click();
          await card.locator('[data-inspector-tab="code"]').first().click();
          const code = card.locator('[data-edit-code]');
          const draft =
            'export default async function() { return "uncommitted review"; }';
          await code.fill(draft);
          for (const factor of [2, 4, 1]) {
            expect(await zoom(factor)).toBeCloseTo(factor, 6);
            await expectZoomControl(code);
            await expect(code).toHaveValue(draft);
            if (factor === 4) {
              const save = card.locator('[data-action="save-node"]');
              await save.focus();
              await expectZoomControl(save);
              await save.press('Enter');
              await expect
                .poll(
                  () =>
                    zoomFixture.requests.filter((r) => r.method === 'PUT')
                      .length,
                )
                .toBe(1);
              const saved = zoomFixture.requests.find(
                (r) => r.method === 'PUT',
              )!.body as { definition: typeof definition };
              expect(
                saved.definition.nodes.find((n) => n.id === 'summarize')!.code,
              ).toBe(draft);
              await expect(card.locator('[data-task-meta]')).toContainText('2');
              await expect(code).toBeEnabled();
              await code.focus();
              await expectZoomControl(code);
            }
            expect(
              await page.evaluate(() => document.documentElement.scrollWidth),
            ).toBe(await page.evaluate(() => innerWidth));
            await nativeZoomScreenshot(
              page,
              info.outputPath(`workflow-zoom-${factor}.png`),
            );
          }
        },
      );
    });

for (const running of [false, true])
  for (const width of [320, 1440])
    test(`saved workflow ${running ? 'running' : 'completed'} reply remains readable with a newer dirty editor at ${width}px`, async ({
      page,
    }) => {
      await fixture(page);
      await page.setViewportSize({ width, height: 844 });
      let finished = !running;
      const posts: Array<{
        turnId: string;
        message: string;
        taskContext: unknown;
      }> = [];
      await page.route('**/api/agent/chat/stream', (route) => {
        posts.push(route.request().postDataJSON());
        return posts.length === 1
          ? route.abort('failed')
          : route.fulfill({
              status: 400,
              json: { error: 'LLM_NOT_CONFIGURED' },
            });
      });
      await page.route('**/api/agent/conversations', (route) =>
        route.fulfill({
          json: {
            items: posts[0]
              ? [
                  {
                    id: posts[0].turnId,
                    kind: 'internal_chat',
                    title: 'Saved workflow conversation',
                    status: finished ? 'completed' : 'running',
                    messageCount: 2,
                    updatedAt: new Date().toISOString(),
                  },
                ]
              : [],
          },
        }),
      );
      await page.route('**/api/agent/conversations/*', (route) => {
        const input = posts[0];
        if (!input) return route.fallback();
        return route.fulfill({
          json: {
            id: input.turnId,
            kind: 'internal_chat',
            status: finished ? 'completed' : 'running',
            messageCount: 2,
            messages: [
              {
                id: 'saved-user-row',
                role: 'user',
                content: {
                  uiMessage: {
                    id: input.turnId,
                    role: 'user',
                    parts: [
                      { type: 'text', text: input.message },
                      { type: 'data-task-context', data: input.taskContext },
                    ],
                  },
                },
              },
              {
                id: 'saved-assistant-row',
                role: 'assistant',
                content: {
                  uiMessage: {
                    id: 'saved-assistant',
                    role: 'assistant',
                    parts: [
                      {
                        type: 'text',
                        text:
                          finished && running
                            ? 'Finished saved workflow explanation'
                            : 'Previously saved workflow explanation',
                      },
                    ],
                    metadata: { status: finished ? 'completed' : 'running' },
                  },
                },
              },
            ],
          },
        });
      });
      await page.goto('/#tasks/' + taskId);
      await page.getByRole('button', { name: '展开助手', exact: true }).click();
      await page.locator('#chat-input').fill('解释当前工作流的保存结果');
      await page.locator('#chat-send').click();
      await expect(page.locator('.chat-error')).toBeVisible();
      await page.locator('#chat-input').fill('保留稍后发送的新问题');
      const card = page.locator('[data-task-flow] .task-card');
      await card.locator('[data-node="summarize"]').click();
      await card
        .locator('.task-inspector-tabs [data-inspector-tab="code"]')
        .click();
      await card.locator('[data-edit-name]').fill('尚未保存的新步骤名称');
      await page.locator('.chat-error [data-chat-retry]').click();
      await expect(page.locator('#chat-messages')).toContainText(
        'Previously saved workflow explanation',
      );
      expect(posts).toHaveLength(1);
      expect(posts[0].taskContext).toMatchObject({
        taskId,
        revision: 1,
        action: 'adjust-workflow',
      });
      await expect(card.locator('[data-edit-name]')).toHaveValue(
        '尚未保存的新步骤名称',
      );
      await expect(page.locator('#chat-input')).toHaveValue(
        '保留稍后发送的新问题',
      );
      await expect(page.locator('.chat-error')).toHaveCount(0);
      if (running) {
        finished = true;
        await expect(page.locator('#chat-messages')).toContainText(
          'Finished saved workflow explanation',
          { timeout: 8000 },
        );
        await expect(card.locator('[data-edit-name]')).toHaveValue(
          '尚未保存的新步骤名称',
        );
        await expect(page.locator('#chat-input')).toHaveValue(
          '保留稍后发送的新问题',
        );
        expect(posts).toHaveLength(1);
      }
    });

test('direct model steps edit plain instructions without changing the owner settings or generating code', async ({
  page,
}) => {
  await fixture(page);
  let saved: any;
  const modelCall = {
    prompt: '保留原文链接',
    includeInput: true,
    modelUsage: 'fixture',
    modelPurpose: 'general',
    maxTokens: 200,
  };
  const { code: _, ...summary } = definition.nodes[1];
  const current = {
    ...definition,
    nodes: [definition.nodes[0], { ...summary, modelCall }],
  };
  await page.route('**/api/tasks/' + taskId, (route) => {
    if (route.request().method() === 'PUT')
      saved = route.request().postDataJSON();
    return route.fulfill({
      json: {
        task: {
          id: taskId,
          revision: saved ? 2 : 1,
          definition: saved?.definition ?? current,
          nextRunAt: new Date().toISOString(),
        },
        runs: [],
      },
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('button', { name: '工作流详情', exact: true }).click();
  const card = page.locator('[data-task-flow] .task-card');
  await card.locator('[data-node="summarize"]').click();
  await card.locator('[data-inspector-tab="code"]').first().click();
  const prompt = card.getByLabel('模型指令');
  await expect(prompt).toHaveValue(modelCall.prompt);
  await prompt.fill('按产品分类并保留原文链接');
  await card.getByRole('button', { name: '保存步骤', exact: true }).click();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 2');
  expect(saved.definition.nodes[1].modelCall).toEqual({
    ...modelCall,
    prompt: '按产品分类并保留原文链接',
  });
  expect(saved.definition.nodes[1]).not.toHaveProperty('code');
});

test('bare platform can enable and disable collection without exposing an inactive navigation entry', async ({ page }) => {
  await fixture(page);
  const catalog = { revision: 1, items: [
    {id:'collection',title:'数据采集',views:['source.list'],state:'absent',requires:[]},
    {id:'topics',title:'专题',state:'absent',requires:[]},
  ] };
  await page.route('**/api/applications',async route=>{
    if(route.request().method()==='POST'){
      const {revision,id,action}=route.request().postDataJSON();
      expect(revision).toBe(catalog.revision);
      expect(id).toBe('collection');
      catalog.items[0].state=action==='install'?'enabled':'disabled';
      catalog.revision++;
    }
    await route.fulfill({json:catalog});
  });
  await page.route('**/api/marketplace/*',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/search'))return route.fulfill({json:{items:[{...catalog.items[0],name:'collection',version:'1.0.0',kinds:['official'],description:'采集',requires:{},requiredBy:[]}],nextOffset:null,total:1}});
    if(path.endsWith('/preview'))return route.fulfill({json:{name:'collection',actions:[{name:'collection',action:'install',version:'1.0.0',title:'数据采集'}],review:'fixture'}});
    expect(route.request().postDataJSON()).toEqual({target:{name:'collection'},review:'fixture'});
    catalog.items[0].state='enabled';catalog.revision++;
    return route.fulfill({json:{revision:catalog.revision}});
  });
  await page.goto('/');
  const panel=page.locator('#application-manager');
  await expect(panel).toBeVisible();
  const row=panel.getByRole('region',{name:'数据采集'});
  await expect(page.locator('#nav-all')).toBeHidden();
  await expect(page.locator('#nav-research')).toBeHidden();
  await expect(row).toHaveCount(0);
  await page.getByRole('tab',{name:'应用商店'}).click();
  await page.getByRole('button',{name:'预览安装'}).click();
  await page.getByRole('button',{name:'确认执行以上计划'}).click();
  await expect(row).toBeVisible();
  await expect(page.locator('#nav-all')).toBeVisible();
  await row.getByRole('button',{name:'停用'}).click();
  await expect(page.locator('#nav-all')).toBeHidden();
  await page.goto('/#sources');
  await expect(panel).toBeVisible();
  await expect(page.locator('#collection-view')).toBeHidden();
});

test('reviewing customized prompts opens an unsent upgrade draft without replacing local content', async ({page})=>{
  await fixture(page);
  const writes:string[]=[];
  await page.route('**/api/applications**',route=>{
    const req=route.request();
    if(req.method()!=='GET')writes.push(req.method());
    return route.fulfill({json:req.url().includes('/update?') ? {
      available:true,revision:3,changes:[],prompts:[{customized:true}],
    } : {revision:3,items:[{id:'topics',title:'专题',state:'enabled',views:['topic.directory'],requires:[],
      updateAvailable:true,installedVersion:'1.0.0',availableVersion:'1.1.0'}]}});
  });
  await page.goto('/#applications');
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('button',{name:'检查更新',exact:true}).click();
  await expect(page.locator('#chat-input')).toHaveValue(/topics.*定制/);
  expect(writes).toEqual([]);
});

test('a workspace publication opens its verified form on an instance without topics or collection',async({page})=>{
  await fixture(page);
  const item={name:'biz_cost',title:'报价试算',release:taskId+':3',target:'workspace',
    taskId,description:'仅试算',inputSchema:{type:'object',properties:{units:{title:'件数',type:'integer'}},required:['units']}};
  const posts: unknown[]=[];
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[],workspace:[item]}}));
  await page.route('**/api/services/biz_cost',route=>{
    if(route.request().method()==='GET')return route.fulfill({json:{item}});
    posts.push(route.request().postDataJSON());
    return route.fulfill({json:{status:'succeeded',runId,output:12}});
  });
  await page.goto('/');
  await openNavigation(page);
  const workspace=page.getByRole('region',{name:'我的应用'});
  await workspace.getByRole('button',{name:'报价试算'}).click();
  const dialog=page.getByRole('dialog',{name:'报价试算'});
  await dialog.getByLabel('件数').fill('4');
  expect(posts.length).toBe(0);
  await dialog.getByRole('button',{name:'确认执行'}).click();
  await expect(dialog).toContainText('12');
  expect(posts[0]).toMatchObject({input:{units:4},release:item.release});
});

test('application settings pause and withdraw an instance service using the displayed release', async({page})=>{
  await fixture(page);
  const name='biz_cost';
  let revision=1;
  const changes:string[]=[];
  const published=()=>({name,title:'报价试算',taskId,release:taskId+':'+revision,paused:revision===2});
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[],workspace:revision===1?[published()]:[]}}));
  await page.route('**/api/services**',route=>{
    const req=route.request();
    if(req.method()==='GET')return route.fulfill({json:{items:revision<3?[published()]:[],nextOffset:null}});
    const input=req.postDataJSON();
    expect(input.name).toBe(name);
    expect(input.release).toBe(published().release);
    changes.push(input.action);
    return route.fulfill({json:{revision:++revision,taskId,action:input.action}});
  });
  await page.goto('/#applications');
  const section=page.locator('#application-manager');
  await section.getByRole('button',{name:'暂停',exact:true}).click();
  await expect(page.locator('#workspace-applications')).toBeHidden();
  await expect(section.getByRole('button',{name:'恢复',exact:true})).toBeVisible();
  page.once('dialog',dialog=>dialog.accept());
  await section.getByRole('button',{name:'撤下',exact:true}).click();
  await expect(section.getByText('报价试算')).toHaveCount(0);
  expect(changes).toEqual(['pause','withdraw']);
});

test('portable workflow file requires review, installs paused and exports only the selected definition',async({page})=>{
  await fixture(page);
  const {readFile}=await import('node:fs/promises');
  const example=await readFile(new URL('../../../examples/estimate.application.json',import.meta.url));
  const document=JSON.parse(example.toString());
  const name=document.definition.service.name;
  const item={name,taskId,release:taskId+':1',title:document.definition.name,paused:true};
  const calls:string[]=[];
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[],workspace:[]}}));
  await page.route('**/api/services**',route=>{
    const action=new URL(route.request().url()).pathname.split('/').at(-1)!;
    if(action==='releases'||action==='withdrawn') return route.fulfill({json:{items:[],nextOffset:null}});
    if(action==='services')return route.fulfill({json:{items:calls.includes('install')?[item]:[],nextOffset:null}});
    const input=route.request().postDataJSON();
    expect(input.package).toEqual(document);
    calls.push(action);
    if(action==='preview')return route.fulfill({json:{name,title:item.title,version:'1.0.0',review:'a'.repeat(64),grants:[]}});
    expect(input.review).toBe('a'.repeat(64));
    return route.fulfill({status:201,json:item});
  });
  await page.route('**/api/services/export?*',route=>{
    const query=new URL(route.request().url()).searchParams;
    expect(Object.fromEntries(query)).toEqual({kind:'workflow',id:name,release:item.release});
    return route.fulfill({json:document});
  });
  await page.goto('/#applications');
  const panel=page.locator('#application-manager');
  await panel.locator('input[type=file]').setInputFiles({name:'test.json',mimeType:'application/json',buffer:example});
  const install=panel.getByRole('button',{name:'安装并保持暂停'});
  await expect(install).toBeVisible();
  expect(calls).toEqual(['preview']);
  await install.click();
  await expect(panel.getByText('已暂停',{exact:true})).toBeVisible();
  expect(calls).toEqual(['preview','install']);
  page.once('dialog',dialog=>dialog.accept());
  const downloading=page.waitForEvent('download');
  await panel.getByRole('button',{name:'导出',exact:true}).click();
  const downloaded=await downloading;
  expect(downloaded.suggestedFilename()).toBe('biz_estimate-1.0.0.json');
  expect(JSON.parse(await readFile(await downloaded.path(),'utf8'))).toEqual(document);
});

test('applications remain accessible with installed and absent entries on both themes',async({page},info)=>{
  await fixture(page);
  const items=['collection','report','repair','translation','research','topics'].map((id,i)=>({
    id,title:['数据采集','数据上报','AI 修复','文章翻译','调研','专题'][i],
    state:i===3?'absent':i===2?'disabled':'enabled',
    requires:i===0||i===5?[]:['collection'],views:[],updateAvailable:i===4,
    installedVersion:i===3?null:'1.0.0',availableVersion:'1.1.0',
  }));
  const item={name:'biz_estimate',title:'报价计算',release:taskId+':2',taskId};
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items,workspace:[item]}}));
  await page.route('**/api/services?includePaused=*',route=>route.fulfill({json:{items:[item]}}));
  await page.goto('/#applications');
  const panel=page.locator('#application-manager');
  await expect(panel.getByText('报价计算',{exact:true})).toBeVisible();
  await expect(panel.getByRole('button',{name:'检查更新'})).toBeVisible();
  await auditAcrossThemes(page,info,'application-lifecycle');
  await page.setViewportSize({width:320,height:640});
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('hide only the repair chat tab, preserve source history and allow restoring it', async ({page})=>{
  await fixture(page);
  const views=['chat.repairs','source.repair-history'];
  let revision=1,hidden=false;
  await page.route('**/api/applications',route=>{
    if(route.request().method()==='POST'){
      const input=route.request().postDataJSON();
      expect(input).toEqual({id:'repair',view:'chat.repairs',revision,action:hidden?'show':'hide'});
      revision++;
      hidden=!hidden;
    }
    return route.fulfill({json:{revision,items:[{id:'repair',title:'AI 修复',requires:[],state:'enabled',views:hidden?views.slice(1):views,hiddenViews:hidden?views.slice(0,1):[]}]}});
  });
  await page.goto('/#applications');
  const panel=page.locator('#application-manager');
  await panel.getByText('显示入口').click();
  const check=panel.getByRole('checkbox',{name:'对话中的修复记录'});
  await check.uncheck();
  await expect(page.locator('[data-chat-mode="auto_repair"]')).toHaveAttribute('hidden','');
  await expect(page.locator('#tab-repairs')).not.toHaveAttribute('hidden');
  await check.check();
  await expect(page.locator('[data-chat-mode="auto_repair"]')).not.toHaveAttribute('hidden');
});

test('failure subscription uses the same source picker and survives later edits',async({page})=>{
  const f=await fixture(page);
  await page.goto('/#tasks/'+taskId);
  const card=page.locator('[data-task-flow] .task-card');
  await card.locator('[data-trigger]').click();
  const mode=card.locator('[data-trigger-mode]');
  await mode.selectOption('failure');
  await expect(card.locator('[data-source-scope]')).toBeVisible();
  await expect(card.locator('[data-trigger-mode-section="failure"]')).toContainText('错误码');
  await card.locator('[data-trigger-enabled]').check();
  await card.getByRole('button',{name:'保存触发方式',exact:true}).click();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 2');
  const write=f.requests.find(request=>request.method==='PUT')!;
  expect(write.body).toMatchObject({definition:{onSourceFailure:{sourceIds:[]},enabled:true}});
  await expect(card.locator('[data-trigger]')).toContainText('采集失败后');
  await card.locator('[data-trigger]').click();
  await expect(mode).toHaveValue('failure');
});

test('custom workflow update stays local until the user submits the prepared merge request',async({page})=>{
  await fixture(page);
  const payload={format:'omniweaver.workflow/1',definition:{name:'Test',service:{name:'biz_test',version:'1.2.0'}}};
  const requests:string[]=[];
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[]}}));
  await page.route('**/api/services/package/*',route=>{
    requests.push(new URL(route.request().url()).pathname);
    return route.fulfill({json:{name:'biz_test',title:'升级测试',version:'1.2.0',review:'b'.repeat(64),grants:[],
      update:{scopeChanged:false,customized:true,original:{name:'Original'},current:{name:'Local',service:{paused:false}}}}});
  });
  await page.goto('/#applications');
  const panel=page.locator('#application-manager');
  await panel.locator('input[type=file]').setInputFiles({name:'upgrade.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(payload))});
  await expect(panel.getByText('用 AI 核对合并')).toBeVisible();
  await panel.locator('.application-files summary').click();
  await expect(panel.locator('pre')).toContainText('Local');
  page.once('dialog',dialog=>dialog.accept());
  await panel.getByText('用 AI 核对合并').click();
  await expect(page.locator('#chat-input')).toHaveValue(/services_package_preview.*\n.*biz_test/);
  expect(requests).toEqual(['/api/services/package/preview']);
});

test('application event subscription requires confirmation and can stop without withdrawing the manual action', async ({
  page,
}) => {
  await fixture(page);
  let automatic = false,
    revision = 1;
  const changes: string[] = [];
  await page.route('**/api/applications', (route) =>
    route.fulfill({ json: { revision: 1, items: [], workspace: [] } }),
  );
  await page.route('**/api/services**', (route) => {
    const item = {
      name: 'biz_triage',
      title: '采集自检',
      taskId,
      automatic,
      trigger: 'source_failure',
      release: taskId + ':' + revision,
    };
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { items: [item], nextOffset: null } });
    const { name, release, action } = route.request().postDataJSON();
    expect([name, release]).toEqual([item.name, item.release]);
    changes.push(action);
    automatic = action === 'enable_trigger';
    return route.fulfill({ json: { taskId, revision: ++revision, action } });
  });
  await page.goto('/#applications');
  const panel = page.locator('#application-manager');
  const enable = panel.getByRole('button', { name: '开启自动运行' });
  page.once('dialog', (dialog) => dialog.dismiss());
  await enable.click();
  expect(changes).toEqual([]);
  page.once('dialog', (dialog) => dialog.accept());
  await enable.click();
  await expect(panel.getByText(/采集失败（已开启）/)).toBeVisible();
  await panel.getByRole('button', { name: '关闭自动运行' }).click();
  await expect(enable).toBeVisible();
  await expect(
    panel.getByRole('button', { name: '暂停', exact: true }),
  ).toBeVisible();
  expect(changes).toEqual(['enable_trigger', 'disable_trigger']);
});

test('a workflow upgrade retains the pending request and checks its original receipt without resubmitting', async ({
  page,
}) => {
  await fixture(page);
  const name = 'biz_quote';
  let version = 1;
  const item = () => ({
    name,
    title: '跨版报价',
    release: taskId + ':' + version,
    taskId,
    target: 'workspace',
    description: '报价',
    inputSchema: { type: 'object' },
    outputSchema: { properties: { amount: { title: '新版金额' } } },
  });
  const ids: string[] = [];
  await page.route('**/api/applications', (route) =>
    route.fulfill({ json: { revision: 1, items: [], workspace: [item()] } }),
  );
  await page.route('**/api/services/biz_quote**', (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      ids.push(request.postDataJSON().requestId);
      return route.fulfill({ status: 202, json: { status: 'running', runId } });
    }
    if (request.url().includes('/requests/')) {
      expect(request.url()).toContain('/requests/' + ids[0]);
      return route.fulfill({
        json: {
          status: 'succeeded',
          release: taskId + ':1',
          output: { amount: 18 },
          itemFailures: 0,
        },
      });
    }
    return route.fulfill({ json: { item: item() } });
  });
  await page.goto('/');
  const open = async () => {
    await openNavigation(page);
    await page.getByRole('button', { name: '跨版报价' }).click();
  };
  await open();
  const dialog = page.locator('dialog.topic-service');
  await dialog.getByText('确认执行').click();
  await expect(dialog.getByText('查询结果')).toBeVisible();
  version++;
  await page.reload();
  await open();
  await dialog.getByText('查询结果').click();
  await expect(dialog).toContainText('来自之前的版本');
  await expect(dialog).toContainText('18');
  await expect(dialog).not.toContainText('新版金额');
  expect(ids).toHaveLength(1);
});

test('a standalone analysis app renders labeled rows and pages the original receipt without another call', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 840 });
  await fixture(page);
  const item = {
    name: 'biz_revenue',
    title: '门店营收',
    resultPage: {
      html:'<strong data-field="total"></strong><span data-field="hidden"></span><script>parent.bad=true</script><form><input></form><a href="https://fixture.invalid">test</a>',
      css:'strong{font-size:28px}',
    },
    release: taskId + ':1',
    taskId,
    target: 'workspace',
    description: '只读分析',
    inputSchema: { type: 'object' },
    outputSchema: {
      type: 'object',
      properties: {
        total:{type:'string', title:'总计'},
        rows: {
          title: '门店明细',
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { title: '门店' }, sales: { title: '销售额' } },
          },
        },
      },
    },
  };
  const rows = Array.from({ length: 23 }, (_, i) => ({
    name: i ? '门店' + i : '<img src=x>',
    sales: i,
    ...(i === 22 ? { other: '额外内容' } : {}),
  }));
  let count = 0;
  await page.route('**/api/applications', (route) =>
    route.fulfill({ json: { revision: 1, items: [], workspace: [item] } }),
  );
  await page.route('**/api/services/biz_revenue', (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { item } });
    count++;
    return route.fulfill({
      json: { status: 'succeeded', runId, itemFailures: 0, output: { rows, total:'<img src=x>18',hidden:'not bound' } },
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: '门店营收' }).click();
  const dialog = page.locator('dialog.topic-service');
  await dialog.getByText('确认执行').click();
  const frame=dialog.frameLocator('.service-result-page');
  await expect(frame.locator('strong')).toHaveText('<img src=x>18');
  await expect(frame.locator('strong')).toHaveCSS('font-size','28px');
  await expect(frame.locator('span')).toHaveText('—');
  await expect(frame.locator('a,script,img,form,input')).toHaveCount(0);
  await expect(dialog.locator('iframe')).toHaveAttribute('sandbox','');
  const table = dialog.getByRole('table', { name: '门店明细' });
  await expect(
    table.getByRole('columnheader', { name: '销售额' }),
  ).toBeVisible();
  await expect(table.locator('tbody tr')).toHaveCount(20);
  await expect(table).toContainText('<img src=x>');
  await expect(table.locator('img')).toHaveCount(0);
  expect(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBeTruthy();
  await dialog.getByRole('button', { name: '下一页' }).click();
  await expect(table.locator('tbody tr')).toHaveCount(3);
  await expect(table).toContainText('额外内容');
  await dialog.getByRole('button', { name: '上一页' }).click();
  await expect(table.locator('tbody tr')).toHaveCount(20);
  expect(count).toBe(1);
});

test('pausing a native trigger keeps the app enabled and resuming is independently confirmed', async ({
  page,
}) => {
  await fixture(page);
  const actions: string[] = [];
  const current = () => ({
    revision: actions.length + 1,
    items: [
      {
        id: 'research',
        state: 'enabled',
        title: '调研',
        requires: [],
        views: ['research.list'],
        automation: { operation: 'runDiscovery', paused: actions.length === 1 },
      },
    ],
  });
  await page.route('**/api/applications', (route) => {
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON();
      expect(input.revision).toBe(current().revision);
      expect(input.id).toBe('research');
      actions.push(input.action);
    }
    return route.fulfill({ json: current() });
  });
  await page.goto('/#applications');
  const panel = page.locator('#application-manager');
  await panel.getByRole('button', { name: '暂停定时调研' }).click();
  await expect(panel).toContainText('定时调研已暂停');
  await expect(
    panel.getByRole('button', { name: '停用', exact: true }),
  ).toBeVisible();
  const resume = panel.getByRole('button', { name: '恢复定时调研' });
  page.once('dialog', (dialog) => dialog.dismiss());
  await resume.click();
  expect(actions).toEqual(['pause_automation']);
  page.once('dialog', (dialog) => dialog.accept());
  await resume.click();
  await expect(
    panel.getByRole('button', { name: '暂停定时调研' }),
  ).toBeVisible();
  expect(actions).toEqual(['pause_automation', 'resume_automation']);
});

test('an app setting is edited without exposing code, keeps a failed draft and exports only defaults', async ({
  page,
}) => {
  const { readFile } = await import('node:fs/promises');
  await fixture(page);
  await page.setViewportSize({ width: 390, height: 840 });
  const name = 'biz_sales';
  let revision = 1;
  const writes: unknown[] = [];
  await page.route('**/api/applications', (route) =>
    route.fulfill({ json: { revision: 1, items: [], workspace: [] } }),
  );
  await page.route('**/api/services**', (route) => {
    const item = {
      name,
      title: '门店销量',
      taskId,
      release: taskId + ':' + revision,
      configurable: true,
    };
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { items: [item], nextOffset: null } });
    const input = route.request().postDataJSON();
    writes.push(input);
    if (writes.length === 1)
      return route.fulfill({
        status: 409,
        json: { error: 'TASK_REVISION_CONFLICT' },
      });
    return route.fulfill({
      json: { revision: ++revision, taskId, action: input.action },
    });
  });
  await page.route('**/api/tasks/' + taskId, (route) =>
    route.fulfill({
      json: {
        task: {
          id: taskId,
          revision,
          definition: {
            name: '门店销量',
            service: { name, version: '1.0.0' },
            appSettings: [
              {
                key: 'descending',
                title: '从高到低',
                defaultValue: true,
                value: revision === 1,
              },
              {
                key: 'minimum',
                title: '最低件数',
                defaultValue: 10,
                value: 12,
              },
            ],
            nodes: [{ code: 'APP_CODE_FIXTURE' }],
          },
        },
      },
    }),
  );
  await page.route('**/api/services/export?*',route=>{
    expect(Object.fromEntries(new URL(route.request().url()).searchParams)).toEqual({kind:'workflow',id:name,release:taskId+':2'});
    return route.fulfill({json:{format:'omniweaver.workflow/1',definition:{service:{name,version:'1.0.0'},appSettings:[
      {key:'descending',title:'从高到低',defaultValue:true},{key:'minimum',title:'最低件数',defaultValue:10}
    ]}}});
  });
  await page.goto('/#applications');
  const panel = page.locator('#application-manager');
  await panel.getByRole('button', { name: '应用设置' }).click();
  const dialog = page.getByRole('dialog', { name: /门店销量/ });
  await expect(dialog).not.toContainText('APP_CODE_FIXTURE');
  await dialog.getByLabel('从高到低').uncheck();
  await dialog.getByRole('button', { name: '保存设置' }).click();
  await expect(dialog).toContainText('修改已保留');
  await expect(dialog.getByLabel('从高到低')).not.toBeChecked();
  await dialog.getByRole('button', { name: '保存设置' }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual(
    Array(2).fill({
      name,
      action: 'configure',
      release: taskId + ':1',
      values: { descending: false },
    }),
  );
  await expect(panel).toContainText('应用设置已保存');
  page.once('dialog', (dialog) => dialog.accept());
  const downloading = page.waitForEvent('download');
  await panel.getByRole('button', { name: '导出', exact: true }).click();
  const output = JSON.parse(
    await readFile(await (await downloading).path(), 'utf8'),
  );
  expect(output.definition.appSettings).toEqual([
    { key: 'descending', title: '从高到低', defaultValue: true },
    { key: 'minimum', title: '最低件数', defaultValue: 10 },
  ]);
});

for (const example of ['shop', 'inventory'])
  test(
    'multi-workflow application file installs paused and exports and resumes both members together ' +
      example,
    async ({ page }) => {
      await fixture(page);
      const { readFile } = await import('node:fs/promises');
      const contents = await readFile(
        new URL(
          '../../../examples/' + example + '.bundle.json',
          import.meta.url,
        ),
      );
      const payload = JSON.parse(contents.toString());
      const members = payload.workflows.map(
        (d: { service: { name: string }; name: string }, i: number) => ({
          name: d.service.name,
          title: d.name,
          taskId: [taskId, runId][i],
          release: [taskId, runId][i] + ':1',
          paused: true,
          automatic: false,
        }),
      );
      const group = {
        title: payload.title,
        version: payload.version,
        key: payload.key,
        paused: true,
        release: 'c'.repeat(64),
        members,
        tables: payload.tables?.map((table: { id: string }) => ({
          id: table.id,
          revision: 1,
        })),
      };
      const calls: string[] = [];
      await page.route('**/api/applications', (route) =>
        route.fulfill({ json: { revision: 1, items: [], workspace: [] } }),
      );
      await page.route('**/api/services**', (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        if (req.method() === 'GET')
          return route.fulfill({
            json: {
              items: calls.includes('install') ? members : [],
              bundles: calls.includes('install') ? [group] : [],
              nextOffset: null,
            },
          });
        const body = req.postDataJSON();
        if (path === '/api/services/bundles') {
          expect(body).toEqual({
            key: payload.key,
            action: 'resume',
            release: group.release,
          });
          calls.push('resume');
          group.paused = false;
          return route.fulfill({ json: group });
        }
        expect(body.package).toEqual(payload);
        if (path === '/api/services/bundles/preview') {
          calls.push('preview');
          return route.fulfill({
            json: {
              title: payload.title,
              name: payload.key,
              version: payload.version,
              review: 'b'.repeat(64),
              members,
              tables: payload.tables?.map((incoming: unknown) => ({
                incoming,
                current: null,
              })),
              grants: [],
            },
          });
        }
        expect(path).toBe('/api/services/bundles/install');
        expect(body.review).toBe('b'.repeat(64));
        calls.push('install');
        return route.fulfill({ status: 201, json: group });
      });
      await page.route('**/api/services/export?*', (route) => {
        expect(
          Object.fromEntries(new URL(route.request().url()).searchParams),
        ).toEqual({ kind: 'bundle', id: payload.key, release: group.release });
        return route.fulfill({ json: payload });
      });
      await page.goto('/#applications');
      const panel = page.locator('#application-manager');
      await panel.locator('input[type=file]').setInputFiles({
        name: 'shop.json',
        mimeType: 'application/json',
        buffer: contents,
      });
      await expect(panel).toContainText(
        members.map((item: { title: string }) => item.title).join(' / '),
      );
      if (payload.tables)
        await expect(panel).toContainText('新建 商品库存 (shop_stock)');
      expect(calls).toEqual(['preview']);
      await panel.getByRole('button', { name: '安装并保持暂停' }).click();
      const groupRow = panel.getByRole('region', {
        name: payload.title,
        exact: true,
      });
      await expect(groupRow).toContainText('已暂停');
      await expect(
        panel.getByRole('button', { name: '恢复', exact: true }),
      ).toHaveCount(0);
      page.once('dialog', (dialog) => dialog.accept());
      const downloading = page.waitForEvent('download');
      await groupRow.getByRole('button', { name: '导出' }).click();
      expect(
        JSON.parse(await readFile(await (await downloading).path(), 'utf8')),
      ).toEqual(payload);
      await groupRow.getByRole('button', { name: '恢复整个应用' }).click();
      await expect(
        groupRow.getByRole('button', { name: '暂停整个应用' }),
      ).toBeVisible();
      expect(calls).toEqual(['preview', 'install', 'resume']);
    },
  );

test('an official release appears without changing the installed revision and a swapped version needs new review', async ({
  page,
}) => {
  await fixture(page);
  const writes: string[] = [];
  await page.route('**/api/applications**', (route) => {
    const req = route.request();
    if (req.method() !== 'GET') writes.push(req.method());
    const check = req.url().includes('check=1');
    return route.fulfill({
      json: req.url().includes('/update?')
        ? {
            available: true,
            revision: 3,
            changes: [],
            prompts: [],
            incoming: { version: '1.2.0' },
          }
        : {
            revision: 3,
            items: [
              {
                id: 'topics',
                title: '专题',
                state: 'enabled',
                views: ['topic.directory'],
                requires: [],
                updateAvailable: check,
                installedVersion: '1.0.0',
                availableVersion: check ? '1.1.0' : '1.0.0',
              },
            ],
          },
    });
  });
  await page.goto('/#applications');
  const panel = page.locator('#application-manager');
  await expect(panel.getByText(/v1\.0\.0/)).toBeVisible();
  await expect(panel.getByRole('button', { name: '检查更新' })).toHaveCount(0);
  await panel.getByRole('button', { name: '查找新版应用' }).click();
  await expect(panel.getByText(/可更新至 1\.1\.0/)).toBeVisible();
  await panel.getByRole('button', { name: '检查更新' }).click();
  await expect(panel.getByText('目录已变更，请重新检查。')).toBeVisible();
  expect(writes).toEqual([]);
});

test('a large local upgrade requires consent and opens only a short unsent draft for the internal assistant', async ({
  page,
}) => {
  await fixture(page);
  const payload = {
    format: 'omniweaver.bundle/1',
    workflows: [{ name: 'Test', code: 'private-text'.repeat(2000) }],
  };
  const requests: string[] = [];
  await page.route('**/api/applications', (route) =>
    route.fulfill({ json: { revision: 1, items: [] } }),
  );
  await page.route('**/api/services/bundles/preview', (route) =>
    route.fulfill({
      json: {
        name: 'biz_test',
        title: '升级测试',
        version: '1.2.0',
        review: 'b'.repeat(64),
        grants: [],
        update: {
          scopeChanged: false,
          customized: true,
          original: { name: 'Original' },
          current: { name: 'Local', service: { paused: false } },
        },
      },
    }),
  );
  await page.route('**/api/services/package/draft', (route) => {
    requests.push(route.request().method());
    expect(route.request().postDataJSON()).toEqual({
      package: payload,
      review: 'b'.repeat(64),
    });
    return route.fulfill({ json: { id: taskId } });
  });
  await page.goto('/#applications');
  const panel = page.locator('#application-manager');
  await panel
    .locator('input[type=file]')
    .setInputFiles({
      name: 'upgrade.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(payload)),
    });
  page.once('dialog', (dialog) => dialog.dismiss());
  await panel.getByText('用 AI 核对合并').click();
  expect(requests).toEqual([]);
  page.once('dialog', (dialog) => dialog.accept());
  await panel.getByText('用 AI 核对合并').click();
  await expect(page.locator('#chat-input')).toHaveValue(
    /services_bundle_preview.*bundle-drafts/,
  );
  expect(await page.locator('#chat-input').inputValue()).not.toContain(
    'private-text',
  );
  expect(requests).toEqual(['POST']);
});

test('an unavailable application explains storage recovery without suggesting a reinstall or upgrade',async({page})=>{
  await fixture(page);
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[
    {id:'repair',title:'AI 修复',state:'unavailable',views:[],requires:[],storageMissing:true,installedVersion:'1.0.0',availableVersion:'1.1.0',updateAvailable:true},
  ]}}));
  await page.goto('/#applications');
  const row=page.locator('#application-manager .application-row').filter({hasText:'AI 修复'});
  await expect(row).toContainText('存储结构不完整');
  await expect(row.locator('button')).toHaveCount(0);
});

test('importing an external MCP grant requires explicit local selection and preserves the caller ID',async({page})=>{
  await fixture(page);
  const id='33333333-3333-4333-8333-333333333333';
  const code="ctx.mcp.call('"+taskId+"','quote',{})";
  const payload={format:'omniweaver.workflow/1',definition:{name:'Test',nodes:[{code,mcp:[{connectionId:taskId,tools:['quote']}]}]}};
  const requests:any[]=[];
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[]}}));
  await page.route('**/api/task-mcp',route=>route.fulfill({json:{items:[{id,name:'本地报价',url:'https://prices.example/mcp'}]}}));
  await page.route('**/api/services/package/*',route=>{
    requests.push(route.request().postDataJSON());
    return route.fulfill({json:{name:'biz_quote',title:'报价',version:'1.0.0',review:'b'.repeat(64),grants:[]}});
  });
  await page.goto('/#applications');
  const panel=page.locator('#application-manager');
  await panel.locator('input[type=file]').setInputFiles({name:'quote.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(payload))});
  const review=panel.getByText('核对连接和应用包');
  await expect(review).toBeDisabled();
  expect(requests).toEqual([]);
  await panel.getByLabel(/quote.*11111111/).selectOption(id);
  await review.click();
  await expect(panel.getByText(/quote → 本地报价/)).toBeVisible();
  await panel.getByText('安装并保持暂停').click();
  await expect.poll(()=>requests.length).toBe(2);
  for(const request of requests)expect(request.package.definition.nodes[0]).toEqual({code,mcp:[{bindingId:taskId,connectionId:id,tools:['quote']}]});
});

test('the import form binds a subscription, priority and browser together and asks separately for the site account',async({page})=>{
  await fixture(page);
  const source='44444444-4444-4444-8444-444444444444';
  const account='55555555-5555-4555-8555-555555555555';
  const payload={format:'omniweaver.bundle/1',workflows:[
    {onCollection:{sourceIds:[taskId],prioritySourceIds:[taskId]},nodes:[{browserSourceIds:[taskId],httpAuthConnectionIds:[taskId]}]},
    {onSourceFailure:{sourceIds:[taskId]},nodes:[]},
  ]};
  const requests:any[]=[];
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[{id:'collection',title:'数据采集',state:'enabled',views:[],requires:[]}]}}));
  await page.route('**/api/overview',route=>route.fulfill({json:{sources:[{name:'商品目录',id:source}]}}));
  await page.route('**/api/auth/connections',route=>route.fulfill({json:{items:[
    {id:account,label:'门店',configured:true,credentials:[{preview:'fixture-private'}]},
    {id:taskId,label:'未完成登录',configured:false},
  ]}}));
  await page.route('**/api/services/bundles/preview',route=>{
    requests.push(route.request().postDataJSON());
    return route.fulfill({json:{name:'stock',title:'库存',version:'1.0.0',review:'b'.repeat(64),grants:[]}});
  });
  await page.goto('/#applications');
  const panel=page.locator('#application-manager section.application-files');
  await panel.locator('input[type=file]').setInputFiles({name:'stock.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(payload))});
  await expect(panel.locator('select')).toHaveCount(2);
  await panel.getByLabel(/订阅来源/).selectOption(source);
  const review=panel.getByText('核对连接和应用包');
  await expect(review).toBeDisabled();
  await expect(panel).not.toContainText('未完成登录');
  await panel.getByLabel(/HTTP 账号/).selectOption(account);
  await review.click();
  await expect(panel).toContainText('门店');
  const [first,second]=requests[0].package.workflows;
  expect(first.resourceBindings).toEqual({sources:{[taskId]:source},http:{[taskId]:account}});
  expect(first.nodes[0]).toEqual({browserSourceIds:[source],httpAuthConnectionIds:[account]});
  expect(first.onCollection).toEqual({sourceIds:[source],prioritySourceIds:[source]});
  expect(second.onSourceFailure.sourceIds).toEqual([source]);
  expect(JSON.stringify(requests)).not.toContain('fixture-private');
});

test('shared collector import checks code and never accepts an uploaded overwrite revision',async({page})=>{
  await fixture(page);
  const definition={key:'store-feed',name:'门店采集',description:'Example',code:'export const collect = async()=>[];'};
  const payload={format:'omniweaver.adapter/1',definition:{...definition,expectedUpdatedAt:'unsafe',consumerId:taskId}};
  const writes:any[]=[];
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[{id:'collection',title:'采集',state:'enabled',views:[],requires:[]}]}}));
  await page.route('**/api/platform-adapters**',route=>{
    const req=route.request();
    if(req.method()==='PUT'){writes.push(req.postDataJSON());return route.fulfill({json:{saved:true}});}
    if(req.url().includes('/validate'))return route.fulfill({json:{ok:true,total:0,review:'a'.repeat(64)}});
    if(req.url().includes('portable=1'))return route.fulfill({json:{format:payload.format,definition}});
    return route.fulfill({json:{items:writes.length?[definition]:[]}});
  });
  await page.goto('/#applications');
  const panel=page.locator('#application-manager');
  const upload=()=>panel.locator('input[type=file]').setInputFiles({name:'feed.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(payload))});
  await upload();
  await panel.getByText('保存模块，不创建采集源').click();
  await expect(panel).toContainText('模块已保存');
  expect(writes).toEqual([{...definition,expectedReview:'a'.repeat(64),expectedUpdatedAt:null}]);
  await upload();
  await expect(panel).toContainText('同名模块已存在');
  await expect(panel.getByText('保存模块，不创建采集源')).toHaveCount(0);
  await panel.getByText('导出共享采集模块').click();
  const download=page.waitForEvent('download');
  await panel.getByText('下载模块文件').click();
  expect((await download).suggestedFilename()).toBe('store-feed.adapter.json');
  expect(writes.length).toBe(1);
});

test('application entry names follow releases and local resets without replacing icons or counters',async({page})=>{
  await fixture(page);
  let revision=1,custom:string|null=null;
  const view='source.repair-history';
  await page.route('**/api/applications',route=>{
    if(route.request().method()==='POST'){
      const input=route.request().postDataJSON();
      expect(input).toEqual({id:'repair',view,action:'rename',revision,title:custom?null:'<b>诊断</b>'});
      revision++; custom=input.title;
    }
    return route.fulfill({json:{revision,items:[
      {id:'repair',title:'AI 修复',state:'enabled',requires:[],views:[view,'chat.repairs'],customTitles:custom?{[view]:custom}:{},viewTitles:{[view]:{title:'排障记录',englishTitle:'Diagnostics'},'chat.repairs':{title:'后台修复',englishTitle:'Background fixes'}}},
      {id:'research',title:'调研',state:'enabled',requires:[],views:['research.list'],viewTitles:{'research.list':{title:'寻找渠道',englishTitle:'Channel finder'}}}
    ]}});
  });
  await page.goto('/#applications');
  await expect(page.locator('#nav-research')).toHaveAccessibleName('寻找渠道');
  await expect(page.locator('#nav-research svg')).toHaveCount(1);
  await expect(page.locator('[data-chat-mode="auto_repair"]')).toContainText('后台修复');
  const tab=page.locator('#tab-repairs');
  await expect(tab).toContainText('排障记录');
  const panel=page.locator('#application-manager .application-row').filter({hasText:'AI 修复'});
  await panel.getByText('显示入口').click();
  const rename=panel.getByRole('button',{name:'改名 · 数据源修复记录'});
  page.once('dialog',d=>d.accept('<b>诊断</b>'));
  await rename.click();
  await expect(tab).toContainText('<b>诊断</b>');
  await expect(tab.locator('b')).toHaveCount(0);
  await expect(tab.locator('#repair-count')).toHaveCount(1);
  page.once('dialog',d=>d.accept(''));
  await rename.click();
  await expect(tab).toContainText('排障记录');
});

test('an application update warns about lost and restored workflow access before approval',async({page})=>{
  await fixture(page);
  const writes:string[]=[];
  await page.route('**/api/applications**',route=>{
    const request=route.request();
    if(request.method()!=='GET')writes.push(request.method());
    return route.fulfill({json:request.url().includes('/update?')?{
      revision:3,available:true,incoming:{version:'2.0.0'},changes:[],prompts:[],
      workflowChanges:{added:['items_translation_status'],removed:['task_article_translation_save','task_article_translation_input']},
    }:{revision:3,items:[{id:'translation',title:'文章翻译',state:'enabled',views:['settings.translation'],requires:[],
      updateAvailable:true,installedVersion:'1.2.0',availableVersion:'2.0.0'}]}});
  });
  await page.goto('/#applications');
  const messages:string[]=[];
  page.once('dialog',async dialog=>{messages.push(dialog.message());await dialog.dismiss();});
  await page.getByRole('button',{name:'检查更新',exact:true}).click();
  await expect.poll(()=>messages.length).toBe(1);
  expect(messages[0]).toContain('task_article_translation_save');
  expect(messages[0]).toContain('items_translation_status');
  expect(messages[0]).toContain('2.0.0');
  expect(writes).toEqual([]);
});

test('workflow trigger editor can disable automatic retries without turning off the schedule',async({page})=>{
  const f=await fixture(page);
  await page.goto('/#tasks/'+taskId);
  const card=page.locator('[data-task-flow] .task-card');
  await card.locator('[data-trigger]').click();
  const input=card.locator('[data-retry-minutes]');
  await expect(input).toHaveValue('5, 25');
  await card.locator('[data-trigger-enabled]').check();
  await input.fill('1, 2');
  const save=card.getByRole('button',{name:'保存触发方式',exact:true});
  await save.click();
  await expect(input).toBeFocused();
  expect(f.requests.some(request=>request.method==='PUT')).toBe(false);
  await input.fill('');
  await save.click();
  await expect(card.locator('[data-task-meta]')).toContainText('版本 2');
  expect(f.requests.find(request=>request.method==='PUT')!.body).toMatchObject({definition:{retryMinutes:[],enabled:true}});
});

test('an official workflow installs from the selected application without uploading JSON or enabling automation',async({page})=>{
  await fixture(page);
  const writes:any[]=[];
  const workflow={name:'biz_translate_article',version:'1.0.0',afterInstall:{zh:'请开启自动运行并绑定',en:'Review and enable'}};
  await page.route('**/api/applications',route=>route.fulfill({json:{revision:1,items:[{id:'translation',title:'文章翻译',state:'enabled',views:['settings.translation'],requires:[],workflow}]}}));
  await page.route('**/api/services/package/*',route=>{
    const input=route.request().postDataJSON();
    if(route.request().url().endsWith('/preview')){
      expect(input).toEqual({package:{application:'translation'}});
      return route.fulfill({json:{...workflow,title:'新文章自动翻译',review:'c'.repeat(64),grants:[],incoming:{description:'每篇文章最多一次模型请求',onCollection:{sourceIds:[]},nodes:[{code:'fixture workflow'}]}}});
    }
    writes.push(input);
    return route.fulfill({json:{name:workflow.name,paused:true}});
  });
  await page.goto('/#applications');
  const panel=page.locator('#application-manager');
  await panel.getByRole('button',{name:/查看官方工作流/}).click();
  await expect(panel).toContainText('每篇文章最多一次模型请求');
  await expect(panel).toContainText('订阅所有来源');
  await panel.getByText('检查完整定义').click();
  await expect(panel.locator('pre')).toContainText('fixture workflow');
  expect(writes).toEqual([]);
  await panel.getByText('安装并保持暂停').click();
  await expect(panel).toContainText('开启自动运行');
  expect(writes).toEqual([{package:{application:'translation'},review:'c'.repeat(64)}]);
});
