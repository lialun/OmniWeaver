import type { SourceSummary } from '@omniweaver/collector-engine/contracts';
import { activeLanguage } from './i18n';

const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const esc = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
const glyphs: Record<string, string> = {
  topic:
    '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M9 4v16M9 10h11"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  sources: '<path d="m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5"/>',
  flow: '<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><path d="M6 9v9h9M9 6h9v9"/>',
  chat: '<path d="m4 19 1-4a8 8 0 1 1 3 3l-4 1Z"/><path d="m12 7 1 3 3 1-3 1-1 3-1-3-3-1 3-1 1-3Z"/>',
  file: '<path d="M14 3H5v18h14V8l-5-5ZM14 3v5h5M8 12h8M8 16h6"/>',
};
const workbenchIcon = (name: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${glyphs[name] ?? glyphs.topic}</svg>`;

interface TopicIndex {
  id: string;
  name: string;
}
export type PlatformPage =
  'sources' | 'research' | 'tasks' | 'chat' | 'settings' | 'topic';
interface Options {
  api: <T>(path: string) => Promise<T>;
  navigate: (page: Exclude<PlatformPage, 'topic'>) => void;
  openTopic: (id: string) => void;
  openSource: (id: string) => void;
}

/** Shared page location and quick navigation; topics themselves are the destination. */
export class PlatformNavigation {
  private topics: TopicIndex[] = [];
  private sources: SourceSummary[] = [];
  private request = 0;
  private page?: PlatformPage;
  private command: HTMLDialogElement;

  constructor(private options: Options) {
    this.command = document.createElement('dialog');
    this.command.className = 'workbench-command';
    this.command.setAttribute('aria-label', tr('快速查找', 'Quick find'));
    this.command.innerHTML = `<div class="workbench-command-search">${workbenchIcon('search')}<input type="search" aria-label="${tr('搜索专题、来源和页面', 'Search topics, sources, and pages')}" placeholder="${tr('搜索专题、来源和页面…', 'Search topics, sources, and pages…')}"><button type="button" data-command-close aria-label="${tr('关闭搜索', 'Close search')}">Esc</button></div><div class="workbench-command-results"></div><footer>${tr('↑ ↓ 选择　Enter 打开　Esc 关闭', '↑ ↓ navigate　Enter open　Esc close')}</footer>`;
    document.body.append(this.command);
    const input = this.command.querySelector('input')!;
    input.addEventListener('input', () => this.renderCommands(input.value));
    this.command.addEventListener('click', (event) => {
      if (
        event.target === this.command ||
        (event.target instanceof Element &&
          event.target.closest('[data-command-close]'))
      )
        this.command.close();
    });
    this.command.addEventListener('keydown', (event) => {
      const buttons = [
        ...this.command.querySelectorAll<HTMLButtonElement>(
          '[data-command-result]',
        ),
      ];
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const index = buttons.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        const next =
          event.key === 'ArrowDown'
            ? index + 1
            : index < 0
              ? buttons.length - 1
              : index - 1;
        buttons[(next + buttons.length) % buttons.length]?.focus();
      } else if (event.key === 'Enter' && event.target === input) {
        event.preventDefault();
        buttons[0]?.click();
      }
    });
    document.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        if (document.querySelector('dialog[open]:not(.workbench-command)'))
          return;
        event.preventDefault();
        if (this.command.open) this.command.close();
        else this.find();
      }
    });
  }

  setPage(page: PlatformPage, title: string) {
    if (this.page !== undefined && this.page !== page)
      window.scrollTo({ top: 0, behavior: 'instant' });
    this.page = page;
    const mobileLocation = document.querySelector<HTMLElement>(
      '[data-mobile-location]',
    );
    if (mobileLocation) {
      mobileLocation.textContent = title;
      mobileLocation.title = title;
    }
    const navigation: Partial<Record<PlatformPage, string>> = {
      sources: 'nav-all',
      research: 'nav-research',
      tasks: 'nav-tasks',
      chat: 'nav-chat',
      settings: 'nav-settings',
    };
    for (const button of document.querySelectorAll<HTMLElement>(
      '.sidebar .nav-item[id^="nav-"]',
    )) {
      const selected = button.id === navigation[page];
      button.classList.toggle('active', selected);
      if (selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    if (page !== 'topic') document.title = `${title} · OmniWeaver`;
  }

  update(sources: SourceSummary[]) {
    this.sources = sources;
  }

  async refresh() {
    const request = ++this.request;
    try {
      const { items } = await this.options.api<{ items: TopicIndex[] }>(
        '/topics',
      );
      if (request !== this.request) return;
      if (
        !Array.isArray(items) ||
        items.some(
          (item) =>
            typeof item?.id !== 'string' || typeof item?.name !== 'string',
        )
      )
        return;
      this.topics = items;
    } catch {
      /* The topic workspace owns loading and recovery. Quick find retains its last index. */
    }
  }

  find() {
    const input = this.command.querySelector('input')!;
    input.value = '';
    this.renderCommands('');
    this.command.showModal();
    input.focus();
  }

  private renderCommands(query: string) {
    const pages = [
      ['sources', tr('数据中心', 'All sources')],
      ['research', tr('来源发现', 'Source discovery')],
      ['tasks', tr('工作流', 'Workflows')],
      ['chat', tr('AI 对话', 'AI chat')],
      ['settings', tr('系统设置', 'Settings')],
    ] as const;
    const entries = [
      ...this.topics.map((topic) => ({
        name: topic.name,
        kind: tr('专题', 'Topic'),
        icon: 'topic',
        open: () => this.options.openTopic(topic.id),
      })),
      ...pages.map(([id, name]) => ({
        name,
        kind: tr('页面', 'Page'),
        icon: id === 'sources' ? 'sources' : 'topic',
        open: () => this.options.navigate(id),
      })),
      ...this.sources.map((source) => ({
        name: source.name,
        kind: tr('来源', 'Source'),
        icon: 'sources',
        open: () => this.options.openSource(source.id),
      })),
    ]
      .filter((entry) =>
        entry.name
          .toLocaleLowerCase()
          .includes(query.trim().toLocaleLowerCase()),
      )
      .slice(0, 30);
    const container = this.command.querySelector('.workbench-command-results')!;
    container.innerHTML =
      entries
        .map(
          (entry, index) =>
            `<button type="button" data-command-result="${index}">${workbenchIcon(entry.icon)}<span>${esc(entry.name)}</span><small>${entry.kind}</small></button>`,
        )
        .join('') ||
      `<p>${tr('没有找到匹配的专题、来源或页面。', 'No matching topics, sources, or pages.')}</p>`;
    for (const button of container.querySelectorAll<HTMLButtonElement>(
      'button',
    ))
      button.addEventListener('click', () => {
        this.command.close();
        entries[Number(button.dataset.commandResult)]?.open();
      });
  }
}
