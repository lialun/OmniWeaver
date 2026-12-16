import { openNavigation } from './navigation';
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

const now = new Date().toISOString();

// The API shadows the platform language setting so the reload after a switch
// reads the persisted language back.
async function mock(
  page: Page,
  initial: 'zh' | 'en' = 'zh',
  withArticle = false,
) {
  let language: 'zh' | 'en' = initial;
  let enabled = false;
  let taskId: string | null = null;
  const sourceId = '00000000-0000-4000-8000-000000000001';
  const translationTaskId = '00000000-0000-4000-8000-000000000002';
  const source = {
    id: sourceId,
    name: 'News feed',
    type: 'rss',
    url: 'https://example.com/feed',
    enabled: true,
    itemCount: 1,
    recentItemCount: 1,
    intervalSeconds: 1200,
  };
  const article = () => ({
    id: 'article',
    externalId: 'news',
    sourceId,
    title: '城市公布新的公共交通方案',
    summary: '公共交通将服务更多社区。',
    contentHtml: '<p>市政府将新增两条公交线路。</p>',
    firstSeenAt: now,
    lastSeenAt: now,
    publishedAt: now,
    ...(enabled &&
      language === 'en' && {
        translation: {
          language: 'en',
          truncation: { sourceCharacters: 200000, includedCharacters: 120000 },
          title: 'City announces new transit plan',
          content:
            'The city will introduce two bus routes. <script>throw 1</script>',
        },
      }),
  });
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    let result: unknown;
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      result = { sources: withArticle ? [source] : [], serverTime: now };
    else if (url.pathname === '/api/applications' && withArticle)
      result = {revision:1,items:[
        {id:'collection',title:'采集',state:'enabled',views:['source.list'],requires:[]},
        {id:'topics',title:'专题',state:'enabled',views:['topic.directory'],requires:[]},
        {id:'translation',title:'内容翻译',englishTitle:'Content translation',state:'enabled',views:['settings.translation'],requires:['collection']},
      ]};
    else if (url.pathname === '/api/settings')
      result = {
        language,
        articleTranslation: { enabled, taskId },
        proxy: {
          configured: false,
          url: null,
          hasCredentials: false,
          source: null,
        },
      };
    else if (url.pathname === '/api/settings/language') {
      language = route.request().postDataJSON().language as 'zh' | 'en';
      result = { language, languageExplicit: true };
    } else if (url.pathname === '/api/tasks') {
      result = {
        items: [
          {
            id: translationTaskId,
            name: 'News translation',
            onCollection: { contentKinds: ['document'] },
          },
        ],
      };
    } else if (url.pathname === '/api/settings/translation') {
      enabled = route.request().postDataJSON().enabled === true;
      taskId = route.request().postDataJSON().taskId;
      result = { articleTranslation: { enabled, taskId } };
    } else if (url.pathname === `/api/sources/${sourceId}/items`) {
      result = [article()];
    } else result = { items: [] };
    await route.fulfill({ json: result });
  });
}

test('platform language defaults to Chinese and switching to English persists and re-renders', async ({
  page,
}) => {
  await mock(page);
  await page.goto('/');
  await expect(page.locator('#nav-language')).toHaveValue('zh');
  await expect(page.getByText('平台', { exact: true })).toBeVisible();
  await expect(page).toHaveTitle(/专题/);

  await page.locator('#nav-language').selectOption('en');
  await expect(page.locator('#nav-language')).toHaveValue('en');
  await expect(page.getByText('Platform', { exact: true })).toBeVisible();
  await expect(page.getByText('Platform', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('heading', {
      name: 'Bring the content you follow together',
      exact: true,
    }),
  ).toBeVisible();
});

test('a persisted English setting renders English on a fresh load', async ({
  page,
}) => {
  await mock(page, 'en');
  await page.addInitScript(() => localStorage.setItem('ui_language', 'en'));
  await page.goto('/');
  await expect(page.locator('#nav-language')).toHaveValue('en');
  await expect(page.locator('body')).not.toContainText('工作空间');
  await expect(page.getByText('Platform', { exact: true })).toBeVisible();
});

test('language settings persist and translated articles offer the collected original', async ({
  page,
}) => {
  await mock(page, 'zh', true);
  await page.goto('/#settings/language');
  await expect(page.getByRole('tab', { name: '平台语言' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByLabel('默认语言', { exact: true }).selectOption('en');
  await page.getByRole('button', { name: '保存语言' }).click();
  await expect(
    page.getByLabel('Default language', { exact: true }),
  ).toHaveValue('en');
  await expect(page.locator('#settings-language #translation-form')).toHaveCount(0);
  await page.goto('/#applications');
  await expect(page.locator('[data-native-application="translation"] #translation-form')).toBeVisible();
  const toggle = page.getByLabel('Automatically translate collected documents');
  await expect(toggle).not.toBeChecked();
  await page
    .getByLabel('Translation task', { exact: true })
    .selectOption({ label: 'News translation' });
  await toggle.check();
  await page.getByRole('button', { name: 'Save translation setting' }).click();
  await expect(page.getByText('Translation setting saved')).toBeVisible();
  await page.reload();
  await expect(toggle).toBeChecked();
  await expect(
    page
      .getByLabel('Translation task', { exact: true })
      .locator('option:checked'),
  ).toHaveText('News translation');
  await openNavigation(page);
  await page.locator('#nav-all').click();
  await expect(
    page.getByRole('button', { name: 'Translated articles' }),
  ).toHaveCount(0);
  await page
    .getByRole('searchbox', { name: 'Filter loaded content' })
    .fill('transit plan');
  await page
    .getByRole('button', { name: /^City announces new transit plan/ })
    .click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.locator('.article-translation')).toContainText(
    'AI excerpt translation',
  );
  await expect(drawer.locator('.article-summary')).toHaveCount(0);
  await expect(
    drawer.getByRole('heading', { name: 'City announces new transit plan' }),
  ).toBeVisible();
  await expect(drawer.locator('.article-html')).toContainText(
    '<script>throw 1</script>',
  );
  await expect(drawer.locator('.article-html script')).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Show collected original' }).click();
  await expect(drawer.locator('.article-summary')).toContainText(
    '公共交通将服务更多社区。',
  );
  await expect(drawer.locator('.article-translation')).not.toContainText(
    'AI excerpt translation',
  );
  await expect(
    drawer.getByRole('heading', { name: '城市公布新的公共交通方案' }),
  ).toBeVisible();
  await expect(drawer.locator('.article-html p')).toHaveText(
    '市政府将新增两条公交线路。',
  );
  await drawer.getByRole('button', { name: 'Show AI translation' }).click();
  await expect(
    drawer.getByRole('heading', { name: 'City announces new transit plan' }),
  ).toBeVisible();
});
