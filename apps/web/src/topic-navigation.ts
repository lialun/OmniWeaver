import { activeLanguage } from './i18n';
const esc = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        character
      ]!,
  );

const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
type Topic = {
  entry?: string;
  id: string;
  name: string;
};
/** Platform navigation lives outside the topic's presentation root. */
export class TopicNavigation {
  private topics: Topic[] = [];
  private active?: Pick<Topic, 'id'> & Partial<Pick<Topic, 'name'>>;
  private request = 0;
  private signature = '';
  private managementOpen = false;

  constructor(
    private sidebar: HTMLElement,
    private options: {
      api: <T>(path: string) => Promise<T>;
      open: (id: string) => void;
      create: () => void;
      manage: (id: string) => void;
    },
  ) {
    sidebar.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest<HTMLButtonElement>('button');
      if (button?.dataset.openTopic) options.open(button.dataset.openTopic);
      if (button?.dataset.manageTopic)
        options.manage(button.dataset.manageTopic);
      if (button?.hasAttribute('data-create-topic')) options.create();
      if (button?.hasAttribute('data-retry-topics')) void this.refresh();
    });
    this.render();
    this.sidebar.querySelector('.platform-topic-list')!.innerHTML =
      `<p class="platform-topic-empty">${tr('正在加载专题…', 'Loading topics…')}</p>`;
  }

  async refresh() {
    const request = ++this.request;
    try {
      const { items } = await this.options.api<{ items: Topic[] }>('/topics');
      if (request !== this.request) return;
      if (
        !Array.isArray(items) ||
        items.some(
          (topic) =>
            !topic ||
            typeof topic.id !== 'string' ||
            typeof topic.name !== 'string',
        )
      )
        throw Error('Invalid topic index');
      this.topics = items;
      if (
        this.active?.name &&
        !items.some((topic) => topic.id === this.active?.id)
      )
        this.topics = [
          { id: this.active.id, name: this.active.name },
          ...items,
        ];
      const signature = JSON.stringify(
        this.topics.map(({ id, name }) => [id, name]),
      );
      if (signature === this.signature) return;
      this.signature = signature;
      this.render();
    } catch {
      if (request !== this.request || this.topics.length) return;
      this.sidebar.querySelector('.platform-topic-list')!.innerHTML =
        `<button type="button" class="nav-item" data-retry-topics>${tr('重试加载专题', 'Retry loading topics')}</button>`;
    }
  }

  select(topic?: Pick<Topic, 'id'> & Partial<Pick<Topic, 'name'>>) {
    this.active = topic;
    if (topic?.name && !this.topics.some((entry) => entry.id === topic.id)) {
      this.topics.unshift({ id: topic.id, name: topic.name });
      this.render();
      return;
    }
    for (const button of this.sidebar.querySelectorAll<HTMLElement>(
      '[data-open-topic]',
    )) {
      const selected = button.dataset.openTopic === topic?.id;
      button.classList.toggle('active', selected);
      if (selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
  }

  openEntry(section: string) {
    const page = this.topics.find((item) => item.entry === section);
    if (!page) return false;
    this.options.open(page.id);
    return true;
  }

  management(open: boolean) {
    this.managementOpen = open;
    for (const button of this.sidebar.querySelectorAll<HTMLElement>(
      '[data-manage-topic]',
    )) {
      const expanded = open && button.dataset.manageTopic === this.active?.id;
      button.setAttribute('aria-expanded', String(expanded));
      button.classList.toggle('active', expanded);
    }
  }

  private render() {
    const heading=esc(this.sidebar.getAttribute('aria-label')??tr('专题','Topics'));
    this.sidebar.innerHTML = `<div class="platform-topic-heading"><span>${heading}</span><button type="button" data-create-topic aria-label="${tr('添加专题', 'Add topic')}">＋</button></div>
      <nav class="platform-topic-list" aria-label="${heading}">${this.topics.map((topic) => `<div class="topic-nav-row"><button type="button" class="nav-item" data-open-topic="${esc(topic.id)}" title="${esc(topic.name)}" aria-label="${esc(topic.name)}"><i class="topic-nav-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M5 3h14v18l-7-4-7 4V3Z"/></svg></i><span>${esc(topic.name)}</span></button><button type="button" class="topic-manage-trigger" data-manage-topic="${esc(topic.id)}" aria-label="${tr('管理专题：', 'Manage topic: ')}${esc(topic.name)}" aria-controls="topic-management" aria-expanded="false" title="${tr('管理专题', 'Manage topic')}"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg></button></div>`).join('') || `<p class="platform-topic-empty">${tr('还没有专题', 'No topics yet')}</p>`}</nav>`;
    this.select(this.active);
    this.management(this.managementOpen);
  }
}
