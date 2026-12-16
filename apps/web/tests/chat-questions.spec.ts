import { test, expect } from '@playwright/test';

const id='a1111111-1111-4111-8111-111111111111';
for(const width of [390,1440]) test(`workflow question link opens its saved conversation at ${width}`,async({page})=>{
  await page.setViewportSize({width,height:844});
  const writes:string[]=[];
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(route.request().method()!=='GET')writes.push(path);
    if(path==='/api/overview')return route.fulfill({json:{sources:[],serverTime:'2026-12-03T08:00:00Z'}});
    const summary={id,kind:'internal_chat',title:'待确认｜截图中的账号',status:'completed',messageCount:1,createdAt:'2026-12-03T08:00:00Z',updatedAt:'2026-12-03T08:00:00Z'};
    if(path==='/api/agent/conversations')return route.fulfill({json:{items:[summary]}});
    if(path===`/api/agent/conversations/${id}`)return route.fulfill({json:{...summary,messages:[{id,sequence:1,role:'assistant',content:{uiMessage:{id,role:'assistant',parts:[{type:'text',text:'这类截图的账号属于谁？\n\n已提取的证据：红色文字和引用关系。请直接回复；不知道也可以。'}],metadata:{status:'completed'}}}}]}});
    return route.fulfill({json:{items:[]}});
  });
  await page.goto(`/#chat/${id}`);
  await expect(page.locator('#chat-messages')).toContainText('这类截图的账号属于谁');
  await expect(page.locator('#chat-input')).toBeVisible();
  await page.locator('#chat-input').fill('这是转发账号，原作者还不清楚');
  await page.reload();
  await expect(page.locator('#chat-messages')).toContainText('已提取的证据');
  expect(writes).toEqual([]);
});
