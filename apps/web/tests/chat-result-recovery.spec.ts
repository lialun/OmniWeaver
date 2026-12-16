import { test, expect, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
import { zoomTest, expectZoomControl } from './browser-zoom';
import { openNavigation } from './navigation';

type Mode = 'completed' | 'failed' | 'missing' | 'running' | 'superseded';
type Input = {
  message: string;
  turnId: string;
  conversationId?: string;
  purpose?: string;
  taskContext?: unknown;
  researchContext?: unknown;
  retry?: boolean;
};
const at = '2026-12-03T09:00:00Z';
const rowId = (i: number) =>
  `a8111111-1111-4111-8111-${String(i).padStart(12, '0')}`;
async function fixture(
  page: Page,
  mode: Mode = 'completed',
  modelCode = 'LLM_NOT_CONFIGURED',
) {
  const state = {
    posts: [] as Input[],
    reads: 0,
    readFailure: false,
    gate: undefined as Promise<void> | undefined,
    deleted: false,
    finish: false,
    saved: mode !== 'missing',
  };
  const targetId = () =>
    state.posts[0]?.conversationId ?? state.posts[0]?.turnId;
  const records = () => {
    const input = state.posts[0];
    if (!input) return [];
    const user = {
      id: input.turnId,
      role: 'user',
      parts: [{ type: 'text', text: input.message }],
      metadata: input.purpose ? { purpose: input.purpose } : undefined,
    };
    const reply = {
      id: rowId(800),
      role: 'assistant',
      parts: [
        {
          type: 'text',
          text:
            mode === 'failed'
              ? 'Committed outcome survives model setup'
              : mode === 'running' && !state.finish
                ? 'Saved running checkpoint'
                : 'Stored completed answer',
        },
        ...(mode === 'failed'
          ? [
              {
                type: 'tool-sources_create',
                toolCallId: 'committed',
                state: 'output-available',
                input: {},
                output: { id: rowId(900), name: 'Already committed source' },
              },
            ]
          : []),
      ],
      metadata: {
        status:
          mode === 'failed'
            ? 'failed'
            : mode === 'running' && !state.finish
              ? 'running'
              : 'completed',
        error: mode === 'failed' ? 'Original model failure' : undefined,
      },
    };
    const before =
      mode === 'superseded'
        ? Array.from({ length: 300 }, (_, i) => ({
            id: rowId(i),
            role: i % 2 ? 'assistant' : 'user',
            parts: [{ type: 'text', text: `Earlier stored message ${i}` }],
            metadata: { status: 'completed' },
          }))
        : [];
    const after =
      mode === 'superseded'
        ? [
            {
              id: rowId(801),
              role: 'user',
              parts: [{ type: 'text', text: 'Later distinct user request' }],
            },
            {
              id: rowId(802),
              role: 'assistant',
              parts: [{ type: 'text', text: 'Later distinct answer' }],
              metadata: { status: 'completed' },
            },
          ]
        : [];
    return [...before, user, reply, ...after].map((uiMessage, i) => ({
      id: rowId(1000 + i),
      sequence: i + 1,
      role: uiMessage.role,
      content: { uiMessage },
    }));
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url()),
      path = url.pathname;
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return route.fulfill({ json: { sources: [], serverTime: at } });
    if (path === '/api/agent/chat/stream') {
      state.posts.push(route.request().postDataJSON());
      if (state.posts.length === 1) return route.abort('failed');
      if (mode !== 'missing')
        return route.fulfill({
          status: 400,
          json: {
            error: modelCode,
            message: 'Model configuration is unavailable',
          },
        });
      state.saved = true;
      const chunks = [
        { type: 'start', messageId: rowId(800) },
        { type: 'text-start', id: 'text' },
        {
          type: 'text-delta',
          id: 'text',
          delta: 'Executed only the missing request',
        },
        { type: 'text-end', id: 'text' },
        { type: 'finish', finishReason: 'stop' },
      ];
      return route.fulfill({
        headers: {
          'content-type': 'text/event-stream',
          'x-vercel-ai-ui-message-stream': 'v1',
          'x-conversation-id': targetId()!,
        },
        body:
          chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') +
          'data: [DONE]\n\n',
      });
    }
    const data = records();
    const summary = {
      id: targetId(),
      kind: 'internal_chat',
      title: 'Saved recovery conversation',
      status:
        mode === 'failed'
          ? 'failed'
          : mode === 'running' && !state.finish
            ? 'running'
            : 'completed',
      messageCount: data.length,
      sourceId: null,
      createdAt: at,
      updatedAt: at,
    };
    if (path === '/api/agent/conversations')
      return route.fulfill({
        json: {
          items: state.saved && !state.deleted && targetId() ? [summary] : [],
        },
      });
    if (path.startsWith('/api/agent/conversations/')) {
      if (route.request().method() === 'DELETE') {
        state.deleted = true;
        return route.fulfill({ json: { deleted: true } });
      }
      if (
        path !== `/api/agent/conversations/${targetId()}` ||
        !state.saved ||
        state.deleted
      )
        return route.fulfill({
          status: 400,
          json: { error: 'CONVERSATION_NOT_FOUND' },
        });
      state.reads++;
      if (state.gate) await state.gate;
      if (state.readFailure)
        return route.fulfill({
          status: 503,
          json: { error: 'READ_UNAVAILABLE' },
        });
      const offset = Number(url.searchParams.get('offset') ?? 0),
        limit = Number(url.searchParams.get('limit') ?? 100);
      return route.fulfill({
        json: { ...summary, messages: data.slice(offset, offset + limit) },
      });
    }
    return route.fulfill({ json: { items: [] } });
  });
  return state;
}
async function submitAndLoseAck(page: Page) {
  await page.goto('/#chat');
  await page.locator('#chat-input').fill('Recover this exact saved request');
  await page.locator('#chat-send').click();
  await expect(page.locator('.chat-error')).toBeVisible();
  await page.locator('#chat-input').fill('Keep this newer unsent draft');
}
for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    for (const width of [320, 1440])
      test(`${language} ${theme} saved results recover without model admission at${width}`, async ({
        page,
      }, info) => {
        test.setTimeout(40000);
        await page.addInitScript(
          (lang) => localStorage.setItem('ui_language', lang),
          language,
        );
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 800 });
        const f = await fixture(
          page,
          'completed',
          theme === 'light' ? 'LLM_NOT_CONFIGURED' : 'LLM_PROFILE_NOT_FOUND',
        );
        await submitAndLoseAck(page);
        await page.locator('.chat-error [data-chat-retry]').click();
        await expect(page.locator('#chat-messages')).toContainText(
          'Stored completed answer',
        );
        await expect(page.locator('[data-chat-jump]')).toBeHidden();
        expect(f.posts).toHaveLength(1);
        expect(f.reads).toBeGreaterThan(0);
        await expect(page.locator('.chat-error')).toHaveCount(0);
        await expect(page.locator('[data-chat-model-setup]')).toHaveCount(0);
        await expect(page.locator('#chat-input')).toHaveValue(
          'Keep this newer unsent draft',
        );
        await expect(page.locator('.chat-message.user')).toHaveCount(1);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await page.screenshot({
          path: info.outputPath('saved-result-without-model.png'),
        });
        if (language === 'zh' && theme === 'light' && width === 320)
          await auditAcrossThemes(page, info, 'saved-result-without-model');
      });

for (const width of [320, 1440]) {
  test(`only an absent saved turn is executed at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const f = await fixture(page, 'missing');
    await submitAndLoseAck(page);
    await page.locator('[data-chat-retry]').click();
    await expect(page.locator('#chat-messages')).toContainText(
      'Executed only the missing request',
    );
    expect(f.posts).toHaveLength(2);
    expect(f.posts[1]).toMatchObject({
      turnId: f.posts[0].turnId,
      message: f.posts[0].message,
      retry: true,
    });
    await expect(page.locator('.chat-message.user')).toHaveCount(1);
    await expect(page.locator('#chat-input')).toHaveValue(
      'Keep this newer unsent draft',
    );
  });
  test(`model rejection retains committed failed-turn evidence at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const f = await fixture(page, 'failed');
    await submitAndLoseAck(page);
    await page.locator('[data-chat-retry]').click();
    await expect(page.locator('.chat-error')).toContainText(
      'Model configuration is unavailable',
    );
    await expect(page.locator('#chat-messages')).toContainText(
      'Committed outcome survives model setup',
    );
    await page.locator('.chat-activity > summary').click();
    await expect(page.locator('.chat-activity')).toContainText(
      'Already committed source',
    );
    expect(f.posts).toHaveLength(2);
    await expect(page.locator('[data-chat-retry]')).toHaveCount(1);
    await expect(page.locator('[data-chat-model-setup]')).toBeVisible();
  });
  test(`saved running turn follows checkpoints without re-execution at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const f = await fixture(page, 'running');
    await submitAndLoseAck(page);
    await page.locator('[data-chat-retry]').click();
    await expect(page.locator('#chat-messages')).toContainText(
      'Saved running checkpoint',
    );
    await expect(page.locator('#chat-note')).toContainText('服务端处理');
    expect(f.posts).toHaveLength(1);
    f.finish = true;
    await expect(page.locator('#chat-messages')).toContainText(
      'Stored completed answer',
      { timeout: 10000 },
    );
    await expect(page.locator('#chat-note')).not.toContainText('服务端处理');
    await expect(page.locator('#chat-input')).toHaveValue(
      'Keep this newer unsent draft',
    );
    expect(f.posts).toHaveLength(1);
  });
  test(`a superseded saved turn is found across raw pages at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const f = await fixture(page, 'superseded');
    await submitAndLoseAck(page);
    await page.locator('[data-chat-retry]').click();
    await expect(page.locator('#chat-messages')).toContainText(
      'Stored completed answer',
    );
    await expect(page.locator('#chat-messages')).toContainText(
      'Later distinct answer',
    );
    expect(f.posts).toHaveLength(1);
    expect(f.reads).toBeGreaterThanOrEqual(2);
    await expect(page.locator('.chat-message.user').first()).toContainText(
      'Recover this exact saved request',
    );
    await expect(page.locator('[data-chat-earlier]')).toBeVisible();
  });
  test(`a read failure can be checked again without another execution at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const f = await fixture(page);
    await submitAndLoseAck(page);
    f.readFailure = true;
    await page.locator('[data-chat-retry]').click();
    await expect(page.locator('.chat-error')).toContainText('核对');
    expect(f.posts).toHaveLength(1);
    f.readFailure = false;
    await page.locator('[data-chat-retry]').press('Enter');
    await expect(page.locator('#chat-messages')).toContainText(
      'Stored completed answer',
    );
    expect(f.posts).toHaveLength(1);
  });
  test(`cancelling a saved-result check retains the request and draft at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const f = await fixture(page);
    await submitAndLoseAck(page);
    let release!: () => void;
    f.gate = new Promise<void>((resolve) => (release = resolve));
    await page.locator('[data-chat-retry]').click();
    await expect(page.locator('#chat-stop')).toHaveText('取消核对');
    await expect.poll(() => f.reads).toBe(1);
    await page.locator('#chat-stop').click();
    await expect(page.locator('.chat-error')).toContainText('取消');
    await expect(page.locator('[data-chat-retry]')).toBeFocused();
    await expect(page.locator('.chat-failed-label')).toHaveCount(0);
    expect(f.posts).toHaveLength(1);
    f.gate = undefined;
    release();
    await page.locator('[data-chat-retry]').press('Enter');
    await expect(page.locator('#chat-messages')).toContainText(
      'Stored completed answer',
    );
    await expect(page.locator('#chat-input')).toHaveValue(
      'Keep this newer unsent draft',
    );
    expect(f.posts).toHaveLength(1);
  });
}
test('a complete saved-result lookup has a real bounded timeout and remains retryable', async ({
  page,
}) => {
  test.setTimeout(30000);
  const f = await fixture(page);
  await submitAndLoseAck(page);
  let release!: () => void;
  f.gate = new Promise<void>((resolve) => (release = resolve));
  await page.locator('[data-chat-retry]').click();
  await expect(page.locator('#chat-stop')).toBeVisible();
  await expect(page.locator('.chat-error')).toContainText('核对', {
    timeout: 18000,
  });
  await expect(page.locator('#chat-stop')).toBeHidden();
  expect(f.posts).toHaveLength(1);
  f.gate = undefined;
  release();
  await page.locator('[data-chat-retry]').click();
  await expect(page.locator('#chat-messages')).toContainText(
    'Stored completed answer',
  );
  expect(f.posts).toHaveLength(1);
});

for (const action of ['new-draft', 'newer-owner', 'deleted-owner'])
  test(`late lookup respects ${action} ownership`, async ({ page }) => {
    const f = await fixture(page);
    await submitAndLoseAck(page);
    let release!: () => void;
    f.gate = new Promise<void>((resolve) => (release = resolve));
    await page.locator('[data-chat-retry]').click();
    await expect.poll(() => f.reads).toBe(1);
    f.gate = undefined;
    await page.locator('#new-chat').click();
    await page
      .locator('#chat-input')
      .fill('Newly selected draft owns this input');
    const aborted =
      action === 'deleted-owner'
        ? page.waitForEvent('requestfailed', {
            predicate: (request) =>
              request
                .url()
                .includes('/agent/conversations/' + f.posts[0].turnId),
          })
        : undefined;
    if (action !== 'new-draft') {
      await page.locator('#chat-history-search').fill('Saved');
      const id = f.posts[0].turnId;
      await page.locator(`[data-conversation="${id}"]`).click();
      await expect(page.locator('#chat-messages')).toContainText(
        'Stored completed answer',
      );
      await page.locator('#chat-input').fill('Newer saved owner draft');
      if (action === 'deleted-owner') {
        await page.locator(`[data-conversation-menu="${id}"]`).click();
        await page.locator(`[data-conversation-delete="${id}"]`).click();
        await page
          .locator('#chat-delete-dialog')
          .getByRole('button', { name: '永久删除' })
          .click();
        await expect.poll(() => f.deleted).toBe(true);
        await page
          .locator('#chat-input')
          .fill('Draft after confirmed deletion');
      }
    }
    const arrived =
      action !== 'deleted-owner'
        ? page.waitForResponse((response) =>
            response
              .url()
              .includes('/agent/conversations/' + f.posts[0].turnId),
          )
        : undefined;
    release();
    await (arrived ?? aborted);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(page.locator('#chat-stop')).toBeHidden();
    await expect(page.locator('#chat-input')).toHaveValue(
      action === 'new-draft'
        ? 'Newly selected draft owns this input'
        : action === 'newer-owner'
          ? 'Newer saved owner draft'
          : 'Draft after confirmed deletion',
    );
    expect(f.posts).toHaveLength(1);
    if (action === 'deleted-owner') {
      await expect(page.locator('#chat-messages')).not.toContainText(
        'Stored completed answer',
      );
      // Refresh the list and return to the retained draft: a deleted request must not be resurrected in the session cache.
      await page.locator('#chat-history-search').fill('Other');
      await page.locator('#chat-history-search').fill('Saved');
      await expect(
        page.locator(`[data-conversation="${f.posts[0].turnId}"]`),
      ).toHaveCount(0);
    }
  });

for (const kind of [
  'missing-total',
  'incomplete-page',
  'wrong-identity',
  'unknown-status',
])
  test(`an unconfirmed ${kind} read never admits execution`, async ({
    page,
  }) => {
    const f = await fixture(page);
    await submitAndLoseAck(page);
    await page.route('**/api/agent/conversations/*', (route) =>
      route.fulfill({
        json: {
          id: kind === 'wrong-identity' ? rowId(999) : f.posts[0].turnId,
          kind: 'internal_chat',
          status: kind === 'unknown-status' ? 'unknown' : 'completed',
          messageCount: kind === 'missing-total' ? undefined : 2,
          messages: [],
        },
      }),
    );
    await page.locator('[data-chat-retry]').click();
    await expect(page.locator('.chat-error')).toContainText('核对');
    expect(f.posts).toHaveLength(1);
    await expect(page.locator('#chat-input')).toHaveValue(
      'Keep this newer unsent draft',
    );
  });
for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(
      `${language} ${theme} native saved-check recovery`,
      () => {
        zoomTest.use({ colorScheme: theme });
        zoomTest(
          'saved-check cancellation remains reachable at native400percent',
          async ({ page, zoom }) => {
            await page.addInitScript(
              (lang) => localStorage.setItem('ui_language', lang),
              language,
            );
            const f = await fixture(page);
            await submitAndLoseAck(page);
            await zoom(4);
            let release!: () => void;
            f.gate = new Promise<void>((resolve) => (release = resolve));
            await page.locator('[data-chat-retry]').focus();
            await expectZoomControl(page.locator('[data-chat-retry]'));
            await page.locator('[data-chat-retry]').press('Enter');
            const stop = page.locator('#chat-stop');
            await stop.focus();
            await expectZoomControl(stop);
            await stop.press('Enter');
            const retry = page.locator('[data-chat-retry]');
            await expect(retry).toBeFocused();
            await expectZoomControl(retry);
            f.gate = undefined;
            release();
            await retry.press('Enter');
            await expect(page.locator('#chat-messages')).toContainText(
              'Stored completed answer',
            );
            await page.locator('#chat-input').focus();
            await expectZoomControl(page.locator('#chat-input'));
            expect(f.posts).toHaveLength(1);
          },
        );
      },
    );
