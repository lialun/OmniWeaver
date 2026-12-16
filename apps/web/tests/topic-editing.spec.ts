import { openTopicManagement } from './navigation';
import { expect, test, type Page } from '@playwright/test';

const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
async function fixture(page: Page) {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const topics = [
      {
        id: first,
        name: '专题甲',
        objective: '原有目标',
        revision: 1,
        taskIds: [],
        researchTaskIds: [],
        views: [],
        viewCount: 0,
      },
      {
        id: second,
        name: '专题乙',
        objective: '另一个目标',
        revision: 1,
        taskIds: [],
        researchTaskIds: [],
        views: [],
        viewCount: 0,
      },
    ];
    return route.fulfill({
      json:
        (path === '/api/overview' || path === '/api/sources/catalog')
          ? { sources: [], serverTime: '2026-12-03T00:00:00Z' }
          : path === '/api/settings'
            ? { language: 'zh' }
            : path === '/api/topics'
              ? { items: topics }
              : path.startsWith('/api/topics/')
                ? {
                    topic: topics.find(
                      (topic) => path === `/api/topics/${topic.id}`,
                    ),
                  }
                : { items: [] },
    });
  });
  await page.goto('/#topic/' + first);
  await openTopicManagement(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await expect(page.getByLabel('专题名称')).toHaveValue('专题甲');
}

test('topic drafts survive another page and only an actual discard needs confirmation', async ({
  page,
}) => {
  await fixture(page);
  await page.getByLabel('专题名称').fill('尚未保存的专题名');
  await page
    .getByRole('textbox', { name: '关注目标', exact: true })
    .fill('本地编辑目标');
  await page.getByRole('button', { name: '系统设置', exact: true }).click();
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '专题甲', exact: true })
    .click();
  await openTopicManagement(page);
  await expect(page.getByLabel('专题名称')).toHaveValue('尚未保存的专题名');
  await expect(
    page.getByRole('textbox', { name: '关注目标', exact: true }),
  ).toHaveValue('本地编辑目标');
  page.once('dialog', (prompt) => prompt.dismiss());
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByLabel('专题名称')).toHaveValue('尚未保存的专题名');
  page.once('dialog', (prompt) => prompt.accept());
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '修改关注内容', exact: true }),
  ).toBeVisible();
  await openTopicManagement(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '修改关注内容', exact: true }),
  ).toBeVisible();
});

test('rejecting a topic switch retains its draft and route; accepting opens the requested topic', async ({
  page,
}) => {
  await fixture(page);
  await page.getByLabel('专题名称').fill('保留的草稿');
  const other = page
    .locator('#platform-topics')
    .getByRole('button', { name: '专题乙', exact: true });
  page.once('dialog', (prompt) => prompt.dismiss());
  await other.click();
  await expect(page).toHaveURL(new RegExp('#topic/' + first));
  await expect(page.getByLabel('专题名称')).toHaveValue('保留的草稿');
  page.once('dialog', (prompt) => prompt.accept());
  await other.click();
  await expect(page).toHaveURL(new RegExp('#topic/' + second));
  await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
    '专题乙',
  );
});

test('a pending topic save locks submitted fields and cannot replace a later topic', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let submitted: Record<string, unknown> | undefined;
  await page.route('**/api/topics', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    submitted = route.request().postDataJSON();
    await gate;
    return route.fulfill({
      json: {
        topic: {
          id: first,
          revision: 2,
          ...route.request().postDataJSON().definition,
        },
      },
    });
  });
  await page.getByLabel('专题名称').fill('甲的新名称');
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(
    page.getByRole('button', { name: '正在保存…', exact: true }),
  ).toBeDisabled();
  await expect(page.getByLabel('专题名称')).toBeDisabled();
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '专题乙', exact: true })
    .click();
  await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
    '专题乙',
  );
  const refreshed = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === '/api/topics' &&
      request.method() === 'GET',
  );
  release();
  await refreshed;
  await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
    '专题乙',
  );
  await expect(page).toHaveURL(new RegExp('#topic/' + second));
  await expect
    .poll(() => submitted)
    .toMatchObject({ id: first, definition: { name: '甲的新名称' } });
});

test('topic save failures keep the editable draft and a retry can complete', async ({
  page,
}) => {
  await fixture(page);
  let failed = true;
  await page.route('**/api/topics', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    return failed
      ? route.fulfill({
          status: 503,
          json: { error: '保存暂时不可用' },
        })
      : route.fulfill({
          json: {
            topic: {
              id: first,
              revision: 2,
              ...route.request().postDataJSON().definition,
            },
          },
        });
  });
  await page.getByLabel('专题名称').fill('失败后仍在的名称');
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(page.locator('[data-topic-error]')).toContainText(
    '保存暂时不可用',
  );
  await expect(page.getByLabel('专题名称')).toBeEnabled();
  await expect(page.getByLabel('专题名称')).toHaveValue('失败后仍在的名称');
  failed = false;
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(page.locator('.topic-workspace-heading h1')).toHaveText(
    '失败后仍在的名称',
  );
});

test('browser Back cannot silently discard a topic editor', async ({
  page,
}) => {
  await fixture(page);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '专题乙', exact: true })
    .click();
  await openTopicManagement(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await page.getByLabel('专题名称').fill('乙的历史导航草稿');
  page.once('dialog', (prompt) => prompt.dismiss());
  await page.goBack();
  await expect(page).toHaveURL(new RegExp('#topic/' + second));
  await expect(page.getByLabel('专题名称')).toHaveValue('乙的历史导航草稿');
});

test('topic revision conflicts retain the draft and reload only after explicit discard', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/topics', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 409,
          json: { error: 'TOPIC_REVISION_CONFLICT' },
        })
      : route.fallback(),
  );
  await page.getByLabel('专题名称').fill('冲突时保留的草稿');
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  const note = page.locator('[data-topic-error]');
  await expect(note).toContainText('你的编辑仍保留');
  await note.getByText('技术信息', { exact: true }).click();
  await expect(note.locator('pre')).toHaveText('TOPIC_REVISION_CONFLICT');
  const reload = note.getByRole('button', {
    name: '重新加载已保存内容',
    exact: true,
  });
  page.once('dialog', (prompt) => prompt.dismiss());
  await reload.click();
  await expect(page.getByLabel('专题名称')).toHaveValue('冲突时保留的草稿');
  page.once('dialog', (prompt) => prompt.accept());
  await reload.click();
  await expect(page.getByLabel('专题名称')).toHaveValue('专题甲');
  await expect(page.locator('[data-topic-error]')).toBeEmpty();
});
