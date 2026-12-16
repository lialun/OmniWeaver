import { managedMarkdown } from './content-view';
import { activeLanguage } from './i18n';
import { TopicPage } from './topic-page';
import type { ServiceAction } from './topic-service-actions';
import './application-page.css';

type Api = <T>(
  path: string,
  method?: string,
  body?: unknown,
  signal?: AbortSignal,
) => Promise<T>;
interface PageContract extends ServiceAction {
  target: string;
  title: string;
  page?: {
    html: string;
    css: string;
    views: {
      id: string;
      fields: string[];
      where?: Record<string, unknown>;
      orderBy?: { field: string; direction: 'asc' | 'desc' };
    }[];
  };
}
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);

export function openApplicationPage(
  action: ServiceAction & { title: string },
  api: Api,
  onClose: () => void,
) {
  const dialog = document.createElement('dialog');
  dialog.className = 'application-page';
  dialog.setAttribute('aria-label', action.title);
  const header = document.createElement('header');
  const title = document.createElement('h2');
  title.textContent = action.title;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'button secondary';
  close.textContent = tr('关闭', 'Close');
  header.append(title, close);
  const root = document.createElement('div');
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = tr('正在读取应用…', 'Loading application…');
  root.append(status);
  dialog.append(header, root);
  document.body.append(dialog);
  const controller = new AbortController();
  let page: TopicPage | undefined;
  function dispose() {
    controller.abort();
    page?.dispose();
    page = undefined;
  }
  function invalidate() {
    dispose();
    status.textContent = tr(
      '此应用已更改或暂停。请关闭页面并重新打开。',
      'This application changed or paused. Close and reopen the page.',
    );
    root.replaceChildren(status);
  }
  function dismiss() {
    dispose();
    dialog.close();
    dialog.remove();
    onClose();
  }
  close.onclick = dismiss;
  dialog.oncancel = (event) => {
    event.preventDefault();
    dismiss();
  };
  dialog.showModal();
  void api<{ item: PageContract; pageActions?: ServiceAction[] }>(
    '/services/' + action.name,
    'GET',
    undefined,
    controller.signal,
  )
    .then(async ({ item, pageActions }) => {
      if (controller.signal.aborted) return;
      if (
        !item.page ||
        item.target !== 'workspace' ||
        item.name !== action.name ||
        item.release !== action.release
      )
        return invalidate();
      // Only the server's live sibling bindings can extend this page. Keep
      // this snapshot fixed even if a later action GET returns newer pins.
      const actions: ServiceAction[] = [
        { name: item.name, release: item.release },
      ];
      if (Array.isArray(pageActions)) {
        for (const sibling of pageActions) {
          if (
            typeof sibling?.name !== 'string' ||
            !/^biz_[a-z][a-z0-9_]{0,58}$/.test(sibling.name) ||
            typeof sibling.release !== 'string' ||
            !/^\S{1,80}$/.test(sibling.release) ||
            actions.some((action) => action.name === sibling.name)
          )
            continue;
          actions.push({ name: sibling.name, release: sibling.release });
        }
      }
      page = new TopicPage(
        root,
        {
          name: item.title,
          page: { html: item.page.html, css: item.page.css, actions },
          views: item.page.views.map((view) => ({
            id: view.id,
            tableId: '',
            where: view.where ?? {},
            orderBy: view.orderBy,
            fields: view.fields.map((key) => ({ key })),
          })),
        },
        api,
        managedMarkdown,
        undefined,
        { name: item.name, release: item.release, invalidate },
      );
      await page.show();
    })
    .catch(() => {
      if (controller.signal.aborted) return;
      dispose();
      status.textContent = tr(
        '暂时无法读取应用，请核对当前版本后重试。',
        'Unable to load this application. Check the current version and try again.',
      );
      root.replaceChildren(status);
    });
  return { action, dismiss };
}
