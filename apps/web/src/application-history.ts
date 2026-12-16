import { activeLanguage } from './i18n';
import { workspaceHref } from './workspace-location';

export interface HistoryView {
  name: string;
  title: string;
  release: string;
  surfaces: ('chat' | 'source')[];
}
interface Page {
  taskId: string;
  items: {
    runId: string;
    startedAt: string;
    status: string;
    trigger?: string;
    revision: number;
  }[];
  nextOffset: number | null;
}
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const triggers: Record<string, [string, string]> = {
  manual: ['手动', 'Manual'],
  schedule: ['定时', 'Scheduled'],
  table: ['数据表变化', 'Table change'],
  collection: ['采集更新', 'Collection update'],
  source_failure: ['采集失败', 'Collection failure'],
  retry: ['重试', 'Retry'],
};
const labels: Record<string, [string, string]> = {
  succeeded: ['已完成', 'Completed'],
  failed: ['失败', 'Failed'],
  running: ['执行中', 'Running'],
  interrupted: ['已中断', 'Interrupted'],
  cancelled: ['已取消', 'Cancelled'],
};

export function applicationHistory(
  api: <T>(path: string) => Promise<T>,
  openChat: () => void,
  sourceChanged: () => void,
) {
  const sourceTabs = document.querySelector<HTMLElement>(
    '.tabs-row [role="tablist"]',
  )!;
  const chatTabs = document.querySelector<HTMLElement>('.chat-history-switch')!;
  const panel = document.getElementById('chat-history-panel')!;
  const chatList = document.createElement('section');
  chatList.hidden = true;
  chatList.id = 'application-chat-history';
  panel.append(chatList);
  let activeChat = '';
  let views: HistoryView[] = [];
  let key = '';
  const sourceTab = (name?: string): name is `biz_${string}` =>
    views.some(
      (view) => view.name === name && view.surfaces.includes('source'),
    );
  function read(root: HTMLElement, view: HistoryView, sourceId?: string) {
    const list = document.createElement('section');
    list.className = 'application-history';
    list.setAttribute('aria-label', view.title);
    const more = document.createElement('button');
    more.className = 'text-button';
    more.type = 'button';
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    root.replaceChildren(list);
    async function load(offset = 0) {
      more.disabled = true;
      status.textContent = tr('正在读取记录…', 'Loading records…');
      try {
        const query = new URLSearchParams({
          release: view.release,
          offset: String(offset),
        });
        if (sourceId) query.set('sourceId', sourceId);
        const page = await api<Page>(
          '/services/' + view.name + '/history?' + query,
        );
        if (!list.isConnected) return;
        if (offset === 0) list.replaceChildren();
        for (const item of page.items) {
          const link = document.createElement('a');
          link.href = workspaceHref('tasks', page.taskId, item.runId);
          const label = labels[item.status];
          const trigger = triggers[item.trigger ?? ''];
          link.textContent = [
            new Date(item.startedAt).toLocaleString(
              activeLanguage() === 'en' ? 'en-US' : 'zh-CN',
            ),
            ...(trigger ? [tr(...trigger)] : []),
            label ? tr(...label) : item.status,
            tr('版本 ', 'Revision ') + item.revision,
          ].join(' · ');
          list.append(link);
        }
        status.textContent =
          offset === 0 && !page.items.length
            ? tr('还没有执行记录', 'No runs yet')
            : '';
        const next = page.nextOffset;
        more.textContent =
          typeof next === 'number'
            ? tr('更多记录', 'More records')
            : tr('刷新记录', 'Refresh');
        more.onclick = () => void load(next ?? 0);
      } catch {
        status.textContent = tr(
          '无法读取记录，请核对当前应用版本。',
          'Records unavailable. Check the application release.',
        );
        more.textContent = tr('重试', 'Retry');
        more.onclick = () => void load(offset);
      } finally {
        more.disabled = false;
        list.append(status, more);
      }
    }
    void load();
  }
  function resetChat() {
    activeChat = '';
    panel.removeAttribute('data-application-history');
    chatList.hidden = true;
    chatList.replaceChildren();
    for (const tab of chatTabs.querySelectorAll('[data-app-history]'))
      tab.setAttribute('aria-pressed', 'false');
  }
  function update(next: HistoryView[]) {
    if (JSON.stringify(next) === key) return;
    key = JSON.stringify(next);
    views = next.filter((v) => /^biz_[a-z][a-z0-9_]{0,58}$/.test(v.name));
    resetChat();
    for (const tab of document.querySelectorAll('[data-app-history]'))
      tab.remove();
    for (const view of views) {
      for (const surface of view.surfaces) {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.textContent = view.title;
        tab.title = view.title;
        tab.dataset.appHistory = view.name;
        if (surface === 'source') {
          tab.id = 'tab-' + view.name;
          tab.setAttribute('role', 'tab');
          tab.setAttribute('aria-selected', 'false');
          tab.tabIndex = -1;
          tab.className = 'tab';
          sourceTabs.append(tab);
        } else if (surface === 'chat') {
          tab.setAttribute('aria-pressed', 'false');
          tab.setAttribute('aria-controls', chatList.id);
          tab.onclick = () => {
            activeChat = view.name;
            for (const button of chatTabs.querySelectorAll('button'))
              button.setAttribute('aria-pressed', String(button === tab));
            panel.dataset.applicationHistory = view.name;
            chatList.hidden = false;
            openChat();
            read(chatList, view);
          };
          chatTabs.append(tab);
        }
      }
    }
    sourceChanged();
  }
  function renderSource(root: HTMLElement, name: string, sourceId: string) {
    const view = views.find(
      (v) => v.name === name && v.surfaces.includes('source'),
    );
    if (!view) return;
    const current = sourceId + ':' + view.release;
    if (
      root.firstElementChild?.getAttribute('data-application-run') === current
    )
      return;
    read(root, view, sourceId);
    root.firstElementChild!.setAttribute('data-application-run', current);
  }
  return {
    update,
    sourceTab,
    renderSource,
    resetChat,
    chatActive: () => Boolean(activeChat),
  };
}
