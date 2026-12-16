import { test, expect, type Page } from '@playwright/test';
import { openNavigation } from './navigation';

async function openDelete(page: Page, id: string) {
  const more = page.locator(`[data-conversation-menu="${id}"]`);
  await more.focus();
  await more.press('Enter');
  await page.locator(`[data-conversation-delete="${id}"]`).click();
  return page.locator('#chat-delete-dialog');
}

for (const kind of ['internal_chat', 'auto_repair'] as const)
  test(`permanent deletion of ${kind} confirms, preserves on failure and clears saved bindings`, async ({ page }) => {
    const id = 'd0455516-e78b-44ad-bc30-22a66c7ce830';
    const title = '清理 “完整内容” & 摘要';
    let deleted = false, fail = false, deleteCalls = 0;
    await page.addInitScript(({ id }) => {
      if (localStorage.getItem('fixture.seeded')) return;
      localStorage.setItem('fixture.seeded', '1');
      localStorage.setItem('omniweaver.chatConversation', id);
      localStorage.setItem('omniweaver.chatPurpose:' + id, 'topic');
      localStorage.setItem('omniweaver.taskConversations', JSON.stringify({ task: id, other: 'e72f2166-a05b-4573-acbf-0053abf74179' }));
    }, { id });
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      const summary = { id, kind, title, status: 'completed', updatedAt: new Date().toISOString(), messageCount: 1 };
      if (url.pathname === `/api/agent/conversations/${id}` && route.request().method() === 'DELETE') {
        deleteCalls++;
        if (fail) return route.fulfill({ status: 500, json: { error: 'DELETE_FAILED', message: '删除失败，请重试' } });
        deleted = true;
        return route.fulfill({ json: { deleted: true } });
      }
      return route.fulfill({ json: (url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog') ? { sources: [], serverTime: new Date().toISOString() } : url.pathname === '/api/agent/conversations' ? { items: !deleted && url.searchParams.get('kind') === kind ? [summary] : [] } : url.pathname === `/api/agent/conversations/${id}` ? { ...summary, messages: [{ id: 'message', role: 'assistant', content: { uiMessage: { id: 'message', role: 'assistant', parts: [{ type: 'text', text: '待删除的完整会话内容' }] } } }] } : {} });
    });
    await page.goto('/'); await openNavigation(page); await page.locator('#nav-chat').click();
    await expect(page.locator('#chat-messages')).toContainText('待删除的完整会话内容');
    await expect(page.locator('[data-conversation-delete]')).toBeHidden();
    const dialog = await openDelete(page, id);
    await expect(dialog).toContainText(title);
    await expect(dialog).toContainText('全部消息、执行过程和会话摘要');
    await dialog.getByRole('button', { name: '取消' }).click();
    expect(deleteCalls).toBe(0);

    fail = true;
    await openDelete(page, id);
    await dialog.getByRole('button', { name: '永久删除' }).click();
    await expect(page.locator('#toast')).toContainText('删除失败');
    await expect(page.locator('#chat-messages')).toContainText('待删除的完整会话内容');

    fail = false;
    await openDelete(page, id);
    await dialog.getByRole('button', { name: '永久删除' }).click();
    await expect(page.locator(`[data-conversation-menu="${id}"]`)).toHaveCount(0);
    await expect(page.locator('#chat-messages')).not.toContainText('待删除的完整会话内容');
    if (kind === 'internal_chat') await expect(page.locator('#chat-form')).toBeVisible();
    else await expect(page.locator('#chat-form')).toBeHidden();
    expect(await page.evaluate(id => ({ current: localStorage.getItem('omniweaver.chatConversation'), purpose: localStorage.getItem('omniweaver.chatPurpose:' + id), tasks: JSON.parse(localStorage.getItem('omniweaver.taskConversations') ?? '{}') }), id)).toEqual({ current: null, purpose: null, tasks: { other: 'e72f2166-a05b-4573-acbf-0053abf74179' } });
    await page.reload(); await openNavigation(page); await page.locator('#nav-chat').click();
    await expect(page.locator(`[data-conversation="${id}"]`)).toHaveCount(0);
    await expect(page.locator('#chat-messages')).not.toContainText('待删除的完整会话内容');
    expect(deleteCalls).toBe(2);
  });

for (const width of [1280, 390]) test(`history and repair modes have room to browse at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  const now = new Date().toISOString();
  const rows = ['internal_chat', 'auto_repair'].flatMap(kind => Array.from({ length: 47 }, (_, i) => ({
    id: kind + i,
    kind,
    title: (kind === 'internal_chat' ? '用户会话 ' : '修复会话 ') + i,
    sourceName: kind === 'auto_repair' && i === 46 ? '深度调研通讯' : null,
    status: i === 0 ? 'running' : i === 46 ? 'failed' : 'completed',
    repairOutcome: kind === 'auto_repair' ? i === 0 ? 'running' : i === 46 ? 'needs_user' : 'succeeded' : undefined,
    messageCount: 2,
    updatedAt: now,
  })));
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/agent/conversations') {
      const kind = url.searchParams.get('kind');
      const query = url.searchParams.get('q') ?? '';
      const status = url.searchParams.get('repairOutcome');
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      const items = rows.filter(r => r.kind === kind && (!status || r.repairOutcome === status) &&
        (r.title.includes(query) || r.sourceName?.includes(query)));
      return route.fulfill({ json: { items: items.slice(offset, offset + limit) } });
    }
    const selected = rows.find(r => url.pathname === `/api/agent/conversations/${r.id}`);
    if (selected) return route.fulfill({ json: { ...selected, messages: [{ role: 'user', content: { text: '原始修复请求' } }, { role: 'assistant', content: { text: '可核对的修复正文' } }] } });
    return route.fulfill({ json: (url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog') ? { sources: [], serverTime: now } : {} });
  });
  await page.goto('/#chat');
  if (width === 390) await expect(page.locator('#chat-history-panel')).toBeHidden();
  await page.locator('#chat-input').fill('等会继续写的草稿');
  await page.getByRole('button', { name: '会话历史', exact: true }).click();
  const list = page.locator('#chat-conversations');
  await expect(list.getByText('用户会话 0', { exact: true })).toBeVisible();
  await expect(list.getByText('修复会话 0', { exact: true })).toHaveCount(0);
  const size = await list.locator('.chat-group-list').evaluate(el => ({ height: el.clientHeight, scroll: el.scrollHeight }));
  expect(size.height).toBeGreaterThan(180);
  expect(size.scroll).toBeGreaterThan(size.height);

  const more = page.locator('[data-conversation-menu="internal_chat0"]');
  await more.focus();
  await more.press('Enter');
  await expect(page.getByRole('button', { name: '删除', exact: true })).toBeDisabled();
  await expect(page.locator('#chat-menu-hint')).toContainText('停止生成或等待结束');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: '自动修复', exact: true }).click();
  const firstRepair = list.locator('[data-conversation="auto_repair0"]');
  await expect(firstRepair).toBeVisible();
  await expect.poll(() => firstRepair.evaluate(row => {
    const { x, y, height } = row.getBoundingClientRect();
    return row.contains(document.elementFromPoint(x + 12, y + height / 2));
  })).toBe(true);
  await expect(list.getByText('用户会话 0', { exact: true })).toHaveCount(0);
  await expect(page.locator('#chat-form')).toBeHidden();
  await expect(list.getByText('修复会话 46', { exact: true })).toHaveCount(0);
  await list.getByRole('button', { name: '加载更多' }).click();
  await expect(list.getByText('修复会话 46', { exact: true })).toBeVisible();
  await expect(list.getByText('修复会话 0', { exact: true })).toBeAttached();

  await page.getByRole('searchbox', { name: '搜索修复或来源' }).fill('深度调研通讯');
  await expect(list.locator('[data-conversation]')).toHaveCount(1);
  await page.getByRole('combobox', { name: '修复状态' }).selectOption('running');
  await expect(list).toContainText('没有匹配的记录');
  await page.getByRole('combobox', { name: '修复状态' }).selectOption('needs_user');
  await expect(list.getByText('需要人工处理', { exact: true })).toBeVisible();
  await list.getByText('修复会话 46', { exact: true }).click();
  await expect(page.locator('#chat-messages')).toContainText('可核对的修复正文');
  if (width === 390) await expect(page.locator('#chat-history-panel')).toBeHidden();
  await page.getByRole('button', { name: '会话历史', exact: true }).click();
  await expect(page.locator('#chat-input')).toHaveValue('等会继续写的草稿');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('deleting an inactive conversation preserves the selected transcript and draft', async ({ page }) => {
  const current = '60d5b69e-d822-4d6a-8ed1-f9f8fc8d49e8', other = 'cb6bb51d-3355-463f-830b-6c614c1d3dc1';
  let deleted = false;
  await page.addInitScript(id => localStorage.setItem('omniweaver.chatConversation', id), current);
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    const summary = (id: string) => ({ id, kind: 'internal_chat', title: id === current ? '保留会话' : '删除会话', status: 'completed', updatedAt: new Date().toISOString(), messageCount: 1 });
    if (route.request().method() === 'DELETE') { deleted = true; return route.fulfill({ json: { deleted: true } }); }
    return route.fulfill({ json: (url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog') ? { sources: [], serverTime: new Date().toISOString() } : url.pathname === '/api/agent/conversations' ? { items: url.searchParams.get('kind') === 'internal_chat' ? [summary(current), ...(!deleted ? [summary(other)] : [])] : [] } : url.pathname === `/api/agent/conversations/${current}` ? { ...summary(current), messages: [{ role: 'assistant', content: { text: '保留的正文' } }] } : {} });
  });
  await page.goto('/'); await openNavigation(page); await page.locator('#nav-chat').click();
  await expect(page.locator('#chat-messages')).toContainText('保留的正文');
  await page.locator('#chat-input').fill('保留的草稿');
  const dialog = await openDelete(page, other);
  await dialog.getByRole('button', { name: '永久删除' }).click();
  await expect(page.locator(`[data-conversation="${other}"]`)).toHaveCount(0);
  await expect(page.locator('#chat-input')).toHaveValue('保留的草稿');
  await expect(page.locator('#chat-messages')).toContainText('保留的正文');
  expect(await page.evaluate(() => localStorage.getItem('omniweaver.chatConversation'))).toBe(current);
});

test('a list response started before deletion cannot restore a removed conversation', async ({ page }) => {
  const id = '6ad72c0f-90fd-40ec-a459-32411959ce81';
  let hold = false, requested = false, deleted = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'DELETE') { deleted = true; return route.fulfill({ json: { deleted: true } }); }
    if (url.pathname === '/api/agent/conversations') {
      const items = url.searchParams.get('kind') === 'internal_chat' && !deleted ? [{ id, kind: 'internal_chat', status: 'completed', title: '迟到的会话列表', messageCount: 0, updatedAt: new Date().toISOString() }] : [];
      if (hold && url.searchParams.get('kind') === 'internal_chat') { requested = true; await gate; }
      return route.fulfill({ json: { items } });
    }
    return route.fulfill({ json: (url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog') ? { sources: [], serverTime: new Date().toISOString() } : {} });
  });
  await page.goto('/'); await openNavigation(page); await page.locator('#nav-chat').click();
  await expect(page.locator(`[data-conversation="${id}"]`)).toBeVisible();
  await openNavigation(page); await page.locator('#nav-all').click();
  hold = true;
  await openNavigation(page); await page.locator('#nav-chat').click();
  await expect.poll(() => requested).toBe(true);
  const dialog = await openDelete(page, id);
  await dialog.getByRole('button', { name: '永久删除' }).click();
  await expect(page.locator(`[data-conversation="${id}"]`)).toHaveCount(0);
  const response = page.waitForResponse(r => r.url().includes('/api/agent/conversations?kind=internal_chat'));
  release(); await response;
  await expect(page.locator(`[data-conversation="${id}"]`)).toHaveCount(0);
});
