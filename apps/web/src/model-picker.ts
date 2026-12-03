import { activeLanguage } from './i18n';

const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);

/** The saved model is a value, not a search query. Opening always browses all models. */
export function mountModelPicker(input: HTMLInputElement) {
  const root = input.closest<HTMLElement>('.llm-model-field')!;
  const trigger = root.querySelector<HTMLButtonElement>('[data-model-browse]')!;
  const panel = document.createElement('div');
  panel.className = 'model-picker-panel';
  panel.setAttribute('popover', 'auto');
  const list = document.createElement('div');
  list.id = `${input.id}s`;
  list.setAttribute('role', 'listbox');
  list.setAttribute(
    'aria-label',
    `${input.labels?.[0]?.textContent ?? tr('模型', 'Models')} ${tr('候选列表', 'options')}`,
  );
  const message = document.createElement('p');
  message.className = 'model-picker-message';
  message.setAttribute('role', 'status');
  panel.append(list, message);
  root.append(panel);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', list.id);
  trigger.setAttribute('aria-expanded', 'false');
  let models: string[] = [];
  let query = '';
  let state: 'loading' | 'ready' | 'error' = 'loading';
  let matches: string[] = [];
  let active = -1;
  let selecting = false;
  const isOpen = () => panel.matches(':popover-open');

  function position() {
    if (!isOpen()) return;
    const rect = root.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0,
      top = viewport?.offsetTop ?? 0;
    const width = viewport?.width ?? innerWidth,
      height = viewport?.height ?? innerHeight;
    if (rect.bottom < top || rect.top > top + height) {
      close();
      return;
    }
    const below = top + height - rect.bottom - 12;
    const above = rect.top - top - 12;
    const upwards = below < 220 && above > below;
    const panelWidth = Math.min(Math.max(rect.width, 300), width - 24);
    panel.style.width = `${panelWidth}px`;
    panel.style.maxHeight = `${Math.max(32, Math.min(320, upwards ? above : below))}px`;
    panel.style.left = `${Math.max(left + 12, Math.min(rect.left, left + width - panelWidth - 12))}px`;
    panel.style.top = `${upwards ? rect.top - panel.getBoundingClientRect().height - 6 : rect.bottom + 6}px`;
  }
  function close() {
    if (isOpen()) panel.hidePopover();
    input.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
  function choose(model: string) {
    if (input.disabled) return;
    selecting = true;
    input.value = model;
    close();
    input.focus({ preventScroll: true });
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    selecting = false;
  }
  function highlight() {
    [...list.children].forEach((node, i) =>
      node.classList.toggle('is-active', i === active),
    );
    const option = list.children[active] as HTMLElement | undefined;
    if (option) {
      input.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }
  function render() {
    matches = models.filter((model) =>
      model.toLowerCase().includes(query.toLowerCase().trim()),
    );
    active = -1;
    list.replaceChildren(
      ...matches.map((model, i) => {
        const option = document.createElement('div');
        option.id = `${list.id}-${i}`;
        option.className = 'model-picker-option';
        option.setAttribute('role', 'option');
        option.setAttribute('aria-label', model);
        option.setAttribute('aria-selected', String(model === input.value));
        option.textContent = model;
        option.addEventListener('mousedown', (event) => event.preventDefault());
        option.addEventListener('click', () => choose(model));
        return option;
      }),
    );
    message.textContent =
      state === 'loading'
        ? tr('正在获取模型列表…', 'Loading models…')
        : state === 'error'
          ? tr(
              '列表获取失败，可刷新重试或直接填写模型 ID。',
              'Could not load models. Refresh or enter a model ID.',
            )
          : !models.length
            ? tr(
                '来源未提供模型列表，可直接填写模型 ID。',
                'No model catalog. Enter a model ID directly.',
              )
            : !matches.length
              ? tr(
                  '没有匹配的模型，可直接使用填写的 ID。',
                  'No matches. You can use the entered ID.',
                )
              : tr(
                  '输入可搜索，也可直接填写模型 ID',
                  'Type to search or enter a model ID',
                );
    list.setAttribute('aria-busy', String(state === 'loading'));
    input.removeAttribute('aria-activedescendant');
    position();
  }
  function open() {
    if (input.disabled || selecting) return;
    query = '';
    render();
    if (!isOpen()) panel.showPopover();
    input.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-expanded', 'true');
    panel.scrollTop = 0;
    position();
  }
  input.addEventListener('focus', open);
  input.addEventListener('click', () => {
    if (!isOpen()) open();
  });
  input.addEventListener('input', () => {
    if (input.disabled || selecting) return;
    if (!isOpen()) open();
    query = input.value;
    render();
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen()) open();
      const down = event.key === 'ArrowDown';
      active = !matches.length
        ? -1
        : active < 0
          ? down
            ? 0
            : matches.length - 1
          : (active + (down ? 1 : -1) + matches.length) % matches.length;
      highlight();
    } else if (event.key === 'Enter' && isOpen()) {
      event.preventDefault();
      if (active >= 0) choose(matches[active]!);
      else close();
    } else if (event.key === 'Escape' && isOpen()) {
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') close();
  });
  // Light dismissal runs before click when the invoker is outside the popover.
  let browseWasOpen: boolean | undefined;
  trigger.addEventListener('pointerdown', () => {
    browseWasOpen = isOpen();
  });
  trigger.addEventListener('mousedown', (event) => event.preventDefault());
  trigger.addEventListener('click', () => {
    const wasOpen = browseWasOpen ?? isOpen();
    browseWasOpen = undefined;
    input.focus({ preventScroll: true });
    if (wasOpen) close();
    else open();
  });
  panel.addEventListener('toggle', () => {
    const expanded = String(isOpen());
    input.setAttribute('aria-expanded', expanded);
    trigger.setAttribute('aria-expanded', expanded);
    if (!isOpen()) input.removeAttribute('aria-activedescendant');
  });
  document.addEventListener('focusin', (event) => {
    if (!root.contains(event.target as Node)) close();
  });
  window.addEventListener('resize', position);
  document.addEventListener(
    'scroll',
    (event) => {
      if (!panel.contains(event.target as Node)) position();
    },
    true,
  );
  window.visualViewport?.addEventListener('resize', position);
  window.visualViewport?.addEventListener('scroll', position);
  return {
    setCatalog(next: string[], nextState: typeof state) {
      models = [...new Set(next)];
      state = nextState;
      render();
    },
    close,
  };
}
