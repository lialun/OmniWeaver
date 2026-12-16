import { activeLanguage } from './i18n';

export interface GuidanceDraft {
  name: string;
  objective: string;
  guidance: string;
}
interface Scope {
  revision?:number;
  taskId?: string;
  runId?: string;
  runTime?: string;
  approved?: GuidanceDraft;
}
interface Message {
  role: 'user' | 'assistant';
  content: string;
}
interface Conversation {
  scope: Scope;
  messages: Message[];
  composer: string;
  draft: GuidanceDraft | null;
  previousDraft?: GuidanceDraft;
  sending: boolean;
  committing: boolean;
}
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);

export class ResearchConversation {
  private dialog = document.createElement('section');
  private conversations = new Map<string, Conversation>();
  private current?: Conversation;
  private trigger?: HTMLElement;

  constructor(
    private root: HTMLElement,
    private api: <T>(
      path: string,
      method?: string,
      body?: unknown,
    ) => Promise<T>,
    private approve: (
      scope: Scope,
      draft: GuidanceDraft,
      run: boolean,
    ) => Promise<void>,
    private describeError: (error: unknown) => string,
    private changed: () => void,
  ) {
    this.dialog.className = 'research-guide-panel';
    this.dialog.setAttribute('aria-labelledby', 'research-guide-title');
    this.dialog.hidden = true;
    this.dialog.innerHTML = `
      <header class="research-guide-head">
        <div><h2 id="research-guide-title"></h2><p class="subtle" data-guide-topic></p></div>
        <button type="button" class="button secondary" data-guide-close>${tr('收起讨论', 'Close discussion')}</button>
      </header>
      <div class="research-guide-grid">
        <section aria-label="${tr('与 AI 讨论', 'Discuss with AI')}">
          <h3>${tr('与 AI 讨论', 'Discuss with AI')}</h3>
          <div data-guide-messages class="research-guide-messages" role="log" aria-live="polite"></div>
          <form data-guide-composer>
            <label for="research-guide-message">${tr('告诉 AI 你希望怎么找', 'Tell AI what to look for')}</label>
            <textarea id="research-guide-message" rows="3" maxlength="3000" required></textarea>
            <button class="button primary" type="submit" data-guide-send>${tr('发送给 AI', 'Send to AI')}</button>
            <button class="button secondary" type="button" data-guide-retry hidden>${tr('重试回复', 'Retry reply')}</button>
          </form>
        </section>
        <section class="research-guide-proposal" aria-label="${tr('指导草案', 'Guidance draft')}">
          <h3>${tr('待确认的指导', 'Guidance to review')}</h3>
          <details data-guide-current hidden><summary>${tr('当前已确认的指导', 'Currently approved guidance')}</summary><p class="research-prose"></p></details>
          <p class="subtle" data-guide-waiting></p>
          <div data-guide-draft hidden>
            <strong data-guide-name></strong>
            <p data-guide-objective class="subtle research-prose"></p>
            <label for="research-guide-draft">${tr('指导词，可直接编辑或继续和 AI 修改', 'Edit the draft or ask AI to revise it')}</label>
            <textarea id="research-guide-draft" rows="10" maxlength="6000"></textarea>
          </div>
          <div class="research-actions">
            <button class="button primary" type="button" data-guide-approve hidden></button>
            <button class="button secondary" type="button" data-guide-run hidden>${tr('确认并立即再跑', 'Approve and run now')}</button>
          </div>
        </section>
      </div>
      <p class="research-error" role="alert" data-guide-error hidden></p>`;
    root.querySelector('.research-desk')!.append(this.dialog);
    const composer = this.q<HTMLTextAreaElement>('#research-guide-message');
    composer.addEventListener('input', () => {
      if (this.current) this.current.composer = composer.value;
    });
    this.q('[data-guide-close]').addEventListener('click', () => this.close());
    this.q('[data-guide-composer]').addEventListener('submit', (event) => {
      event.preventDefault();
      const state = this.current!;
      const field = this.q<HTMLTextAreaElement>('#research-guide-message');
      const content = field.value.trim();
      if (!content || state.sending || state.committing) return;
      // Replace an unsent/failed request with the user's amended message.
      if (state.messages.at(-1)?.role === 'user') state.messages.pop();
      state.messages.push({ role: 'user', content });
      state.composer = '';
      field.value = '';
      void this.send(state);
    });
    this.q('[data-guide-retry]').addEventListener(
      'click',
      () => void this.send(this.current!),
    );
    this.q<HTMLTextAreaElement>('#research-guide-draft').addEventListener(
      'input',
      (event) => {
        if (this.current?.draft) {
          this.current.draft.guidance = (
            event.target as HTMLTextAreaElement
          ).value;
          this.refreshButtons(this.current);
        }
      },
    );
    this.q('[data-guide-approve]').addEventListener(
      'click',
      () => void this.commit(!this.current?.scope.taskId),
    );
    this.q('[data-guide-run]').addEventListener(
      'click',
      () => void this.commit(true),
    );
  }

  private q<T extends HTMLElement = HTMLElement>(selector: string) {
    return this.dialog.querySelector<T>(selector)!;
  }
  private key(scope: Scope) {
    return scope.taskId ? `${scope.taskId}:${scope.runId ?? ''}` : 'new';
  }
  open(scope: Scope, trigger: HTMLElement, feedback = '') {
    const key = this.key(scope);
    let state = this.conversations.get(key);
    if (!state || state.scope.revision !== scope.revision || state.scope.approved?.guidance !== scope.approved?.guidance) {
      state = {
        scope,
        messages: [],
        composer: '',
        draft: null,
        sending: false,
        committing: false,
      };
      this.conversations.set(key, state);
    }
    this.current = state;
    this.trigger = trigger;
    this.q('#research-guide-title').textContent = scope.taskId
      ? tr('与 AI 制定下一轮', 'Plan the next pass with AI')
      : tr('新建发现任务', 'New discovery task');
    this.q('[data-guide-topic]').textContent = [
      scope.approved?.name,
      scope.runTime,
    ]
      .filter(Boolean)
      .join(' · ');
    this.q<HTMLTextAreaElement>('#research-guide-message').value =
      state.composer;
    this.error();
    this.render(state);
    this.dialog.hidden = false;
    this.root.classList.add('research-editing');
    this.root.classList.toggle('research-new', !scope.taskId);
    this.changed();
    if (feedback) {
      if (state.sending) {
        state.composer = feedback;
        this.q<HTMLTextAreaElement>('#research-guide-message').value = feedback;
      } else {
        if (state.messages.at(-1)?.role === 'user') state.messages.pop();
        state.messages.push({ role: 'user', content: feedback });
        void this.send(state);
      }
    }
    this.q('#research-guide-message').focus();
  }
  close() {
    if (this.current?.committing) return;
    this.dialog.hidden = true;
    this.root.classList.remove('research-editing', 'research-new');
    this.changed();
    if (this.trigger?.isConnected) this.trigger.focus();
  }
  hasUnsavedChanges() {
    return [...this.conversations.values()].some(state =>
      Boolean(state.composer.trim() || state.messages.length || state.draft || state.sending || state.committing),
    );
  }
  private error(message = '') {
    const node = this.q('[data-guide-error]');
    node.textContent = message;
    node.hidden = !message;
  }
  private async send(state: Conversation) {
    if (
      state.sending ||
      state.committing ||
      state.messages.at(-1)?.role !== 'user'
    )
      return;
    state.sending = true;
    this.error();
    this.render(state);
    try {
      const { taskId, runId } = state.scope;
      if (state.draft?.guidance.trim()) state.previousDraft = state.draft;
      const result = await this.api<{
        reply: string;
        draft: GuidanceDraft | null;
      }>('/research/guidance', 'POST', {
        taskId,
        runId,
        messages: state.messages.slice(-19),
        previousDraft: state.previousDraft,
      });
      state.messages.push({ role: 'assistant', content: result.reply });
      state.draft = result.draft;
    } catch (error) {
      if (this.current === state) this.error(this.describeError(error));
    } finally {
      state.sending = false;
      if (this.current === state && !this.dialog.hidden) {
        this.render(state);
        this.q('#research-guide-message').focus();
      }
    }
  }
  private async commit(run: boolean) {
    const state = this.current!;
    if (
      !state.draft?.guidance.trim() ||
      state.sending ||
      state.committing ||
      state.messages.at(-1)?.role !== 'assistant'
    )
      return;
    state.committing = true;
    this.error();
    this.refreshButtons(state);
    try {
      await this.approve(state.scope, state.draft, run);
      this.conversations.delete(this.key(state.scope));
      state.committing = false;
      this.close();
    } catch (error) {
      this.error(this.describeError(error));
    } finally {
      state.committing = false;
      this.refreshButtons(state);
    }
  }
  private refreshButtons(state: Conversation) {
    const busy = state.sending || state.committing;
    const canApprove =
      Boolean(state.draft?.guidance.trim()) &&
      state.messages.at(-1)?.role === 'assistant' &&
      !busy;
    const action = this.q<HTMLButtonElement>('[data-guide-approve]');
    action.hidden = !state.draft;
    action.disabled = !canApprove;
    action.textContent = state.scope.taskId
      ? tr('确认指导', 'Approve guidance')
      : tr('确认并开始首轮', 'Approve and start first run');
    const run = this.q<HTMLButtonElement>('[data-guide-run]');
    run.hidden = !state.draft || !state.scope.taskId;
    run.disabled = !canApprove;
    this.q<HTMLButtonElement>('[data-guide-close]').disabled = state.committing;
    this.q<HTMLButtonElement>('[data-guide-send]').disabled = busy;
    this.q<HTMLButtonElement>('[data-guide-retry]').hidden =
      busy || state.messages.at(-1)?.role !== 'user';
    this.q<HTMLTextAreaElement>('#research-guide-draft').disabled = busy;
  }
  private render(state: Conversation) {
    const log = this.q('[data-guide-messages]');
    log.replaceChildren();
    const add = (label: string, content: string) => {
      const message = document.createElement('article');
      const name = document.createElement('strong');
      name.textContent = label;
      const text = document.createElement('p');
      text.className = 'research-prose';
      text.textContent = content;
      message.append(name, text);
      log.append(message);
    };
    add(
      'AI',
      state.scope.taskId
        ? tr(
            '看过这轮结果后，你希望下轮重点找什么？',
            'After reviewing the results, what would you change?',
          )
        : tr(
            '你想持续获取哪些信息？可以说说它们要帮你做什么判断。',
            'What information should we find and what decisions will it support?',
          ),
    );
    for (const { role, content } of state.messages)
      add(role === 'assistant' ? 'AI' : tr('你', 'You'), content);
    if (state.sending)
      add('AI', tr('正在整理你的要求…', 'Reviewing your feedback…'));
    log.scrollTop = log.scrollHeight;
    const current = this.q('[data-guide-current]');
    current.hidden = !state.scope.approved;
    current.querySelector('p')!.textContent =
      state.scope.approved?.guidance || tr('暂无指导。', 'No guidance yet.');
    this.q('[data-guide-draft]').hidden = !state.draft;
    this.q('[data-guide-waiting]').hidden = Boolean(state.draft);
    this.q('[data-guide-waiting]').textContent = tr(
      '沟通清楚后，AI 会在这里给出可确认的版本。',
      'The draft will appear here once the scope is clear.',
    );
    if (state.draft) {
      this.q('[data-guide-name]').textContent = state.draft.name;
      this.q('[data-guide-objective]').textContent = state.draft.objective;
      this.q<HTMLTextAreaElement>('#research-guide-draft').value =
        state.draft.guidance;
    }
    this.refreshButtons(state);
  }
}
