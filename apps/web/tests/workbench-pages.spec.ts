import { test, expect } from '@playwright/test';
import { pageTemplate } from '@omniweaver/server/page-template';
import { openNavigation } from './navigation';

const id = '11111111-1111-4111-8111-111111111111';
const objectId = '22222222-2222-4222-8222-222222222222';
for (const [section, nav] of [
  ['sources', 'all'],
  ['tasks', 'tasks'],
  ['research', 'research'],
] as const)
  for (const width of [390, 1280])
    test(
      'editable ' + section + ' landing page at ' + width,
      async ({ page }) => {
        const template = pageTemplate({ section, language: 'zh' });
        const topic = {
          id,
          name: '自定义工作台',
          objective: '',
          views: [],
          taskIds: [],
          researchTaskIds: [],
          revision: 1,
          page: template.page,
        };
        const changes: string[] = [];
        const queries: string[] = [];
        await page.route('**/api/**', (route) => {
          const url = new URL(route.request().url());
          if (route.request().method() !== 'GET') changes.push(url.pathname);
          const send = (json: unknown) => route.fulfill({ json });
          if (url.pathname === '/api/topics')
            return send({
              items: [{ id, name: topic.name, viewCount: 0, entry: section }],
            });
          if (url.pathname === '/api/topics/' + id) return send({ topic });
          if (url.pathname === '/api/topics/directory') {
            expect(url.searchParams.get('section')).toBe(section);
            const query = url.searchParams.get('query') ?? '';
            queries.push(query);
            return send({
              items: [
                {
                  value: {
                    id: objectId,
                    name: query || '示例 <script>1</script>',
                    enabled: true,
                    status: null,
                  },
                },
              ],
              nextOffset: null,
            });
          }
          if (url.pathname === '/api/settings') return send({ language: 'zh' });
          return send({
            items: [],
            sources: [],
            serverTime: new Date().toISOString(),
          });
        });
        await page.setViewportSize({ width, height: 860 });
        await page.goto('/#chat');
        await openNavigation(page);
        await expect(
          page.locator('[data-open-topic="' + id + '"]'),
        ).toBeAttached();
        await page.locator('#nav-' + nav).click();
        await expect(page).toHaveURL(new RegExp('#topic/' + id));
        const frame = page.frameLocator('.topic-custom-page');
        await expect(frame.getByText('示例 <script>1</script>')).toBeVisible();
        await expect(frame.getByText('已启用')).toBeVisible();
        await expect(frame.locator('script')).toHaveCount(0);
        await frame.getByRole('searchbox').fill('按名查找');
        await expect(
          frame.getByText('按名查找', { exact: true }),
        ).toBeVisible();
        expect(queries).toEqual(['', '按名查找']);
        expect(
          await frame
            .locator('body')
            .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBeTruthy();
        await frame.getByText('完整管理').click();
        await expect(page).toHaveURL(new RegExp('#' + section + '$'));
        await expect(page.locator('#topics-page')).toBeHidden();
        expect(changes).toEqual([]);
      },
    );
