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
  id: string;
  name: string;
};
/** Platform navigation lives outside the topic's presentation root. */
export class TopicNavigation {
  private topics: Topic[] = [];
  private active?: Pick<Topic, 'id'>;
  private request = 0;
  private signature = '';

  constructor(
    private sidebar: HTMLElement,
    private options: {
      api: <T>(path: string) => Promise<T>;
      open: (id: string) => void;
      create: () => void;
    },
  ) {
    sidebar.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest<HTMLButtonElement>('button');
      if (button?.dataset.openTopic) options.open(button.dataset.openTopic);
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
      const signature = JSON.stringify(items.map(({ id, name }) => [id, name]));
      if (signature === this.signature) return;
      this.signature = signature;
      this.render();
    } catch {
      if (request !== this.request || this.topics.length) return;
      this.sidebar.querySelector('.platform-topic-list')!.innerHTML =
        `<button type="button" class="nav-item" data-retry-topics>${tr('重试加载专题', 'Retry loading topics')}</button>`;
    }
  }

  select(topic?: Pick<Topic, 'id'>) {
    this.active = topic;
    for (const button of this.sidebar.querySelectorAll<HTMLElement>(
      '[data-open-topic]',
    )) {
      const selected = button.dataset.openTopic === topic?.id;
      button.classList.toggle('active', selected);
      if (selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
  }

  private render() {
    this.sidebar.innerHTML = `<div class="platform-topic-heading"><span>${tr('专题', 'Topics')}</span><button type="button" data-create-topic aria-label="${tr('添加专题', 'Add topic')}">＋</button></div>
      <nav class="platform-topic-list" aria-label="${tr('专题', 'Topics')}">${this.topics.map((topic) => `<button type="button" class="nav-item" data-open-topic="${esc(topic.id)}" title="${esc(topic.name)}" aria-label="${esc(topic.name)}"><i class="topic-nav-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M5 3h14v18l-7-4-7 4V3Z"/></svg></i><span>${esc(topic.name)}</span></button>`).join('') || `<p class="platform-topic-empty">${tr('还没有专题', 'No topics yet')}</p>`}</nav>`;
    this.select(this.active);
  }
}
