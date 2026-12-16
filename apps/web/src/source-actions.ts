import {
  bindServiceActions,
  type ServiceAction,
  type OperationEntry,
} from './topic-service-actions';
import { activeLanguage, t } from './i18n';

type Source = { id: string; name: string; lastRun?: { status: string } | null };
type Presentation = {
  title: string;
  englishTitle?: string;
  when: 'always' | 'failed' | 'succeeded' | 'neverRun';
};
export type NativeSourceAction = Presentation & {
  operation?: string;
  view: 'source.repair';
};
function label(action: Presentation) {
  return activeLanguage() === 'en'
    ? (action.englishTitle ?? action.title)
    : action.title;
}
function visible(action: Presentation | undefined, source: Source) {
  if (!action || action.when === 'always') return true;
  return action.when === 'neverRun'
    ? !source.lastRun
    : action.when === source.lastRun?.status;
}

export function nativeActions(
  entries: NativeSourceAction[],
  source: Source,
  locked: boolean,
  repairing: string,
) {
  const buttons = [];
  for (const entry of entries) {
    if (!visible(entry, source) || entry.view !== 'source.repair')
      continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button secondary';
    button.id = 'repair-source';
    button.disabled = locked || !!repairing;
    button.textContent =
      repairing === source.id ? t('detail.repairing') : label(entry);
    buttons.push(button.outerHTML);
  }
  return buttons.join('');
}

type Api = Parameters<typeof bindServiceActions>[2];
type Page = {
  items: (ServiceAction & {
    title: string;
    target: string;
    sourceAction?: Presentation;
  })[];
  nextOffset?: number | null;
};

export function sourceActions(api: Api) {
  let refreshConditions: ((source: Source) => void) | undefined;
  let release: (() => void) | undefined;
  let mounted: { id: string; name: string; root: HTMLElement } | undefined;
  function clear() {
    release?.();
    refreshConditions = undefined;
    release = undefined;
    mounted = undefined;
  }
  function mount(
    root: HTMLElement,
    source: Source,
    entries: OperationEntry[] = [],
  ) {
    // Refreshing collection metadata must not close an open form.
    if (mounted?.id === source.id && mounted.name === source.name) {
      root.replaceWith(mounted.root);
      return;
    }
    clear();
    mounted = { id: source.id, name: source.name, root };
    const controller = new AbortController();
    const items: ServiceAction[] = [];
    const buttons = new Map<HTMLButtonElement, Presentation | undefined>();
    refreshConditions = (next) => {
      source = next;
      for (const [button, action] of buttons)
        button.hidden = !visible(action, next);
      root.hidden = !root.querySelector('button:not([hidden])');
    };
    for (const entry of entries) {
      const action = { ...entry, when: entry.when ?? 'always' };
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button secondary';
      button.dataset.topicService = entry.name;
      button.textContent = label(action);
      buttons.set(button, action);
      items.push({ ...entry, operation: true });
      root.append(button);
    }
    refreshConditions(source);
    const unbind = bindServiceActions(root, items, api, {
      id: source.id,
      name: source.name,
    });
    release = () => {
      controller.abort();
      unbind();
    };
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'text-button';
    more.textContent = activeLanguage() === 'en' ? 'More actions' : '更多操作';
    async function load(offset: number) {
      more.disabled = true;
      try {
        const page = await api<Page>(
          '/services?target=source&limit=6&offset=' + offset,
          'GET',
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted || !Array.isArray(page.items)) return;
        more.remove();
        for (const item of page.items) {
          if (
            item.target !== 'source' ||
            !/^biz_[a-z][a-z0-9_]{0,58}$/.test(item.name)
          )
            continue;
          items.push(item);
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'button secondary';
          button.dataset.topicService = item.name;
          button.textContent = item.sourceAction
            ? label(item.sourceAction)
            : item.title;
          buttons.set(button, item.sourceAction);
          root.append(button);
        }
        const next = page.nextOffset;
        if (typeof next === 'number' && next > offset) {
          more.onclick = () => void load(next);
          root.append(more);
        }
        refreshConditions?.(source);
      } catch {
        if (controller.signal.aborted) return;
        more.textContent =
          activeLanguage() === 'en' ? 'Retry loading actions' : '重试加载操作';
        more.onclick = () => void load(offset);
        root.append(more);
        root.hidden = false;
      } finally {
        more.disabled = false;
      }
    }
    void load(0);
  }
  return {
    clear,
    mount,
    update: (source: Source) => refreshConditions?.(source),
  };
}
