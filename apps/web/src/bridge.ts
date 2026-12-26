import { getThemeState, subscribeTheme, type ResolvedTheme, type ThemeMode } from './theme';
import { getBridgeStrings, getLocaleState, subscribeLocale, t } from './locale';

export type ApiClient = <T = unknown>(
  path: string,
  method?: string,
  body?: unknown,
) => Promise<T>;

export type ModalOpenSpec = {
  appId: string;
  entry: string;
  params?: Record<string, unknown>;
};

export type ConfirmDeleteRecordSpec = {
  recordId?: string;
  recordType?: string;
  recordKey?: string;
  subtitle?: string;
  metrics?: Array<{ value: string; label: string }>;
  notes?: string[];
  impactAction?: {
    action: string;
    input?: Record<string, unknown>;
  };
};

export type ConfirmDeleteRecordResult = {
  deleted: boolean;
  navigated?: boolean;
  recordId?: string;
  detachedRecordIds?: string[];
  cascadedRecordIds?: string[];
};

export type ShellRouteSnapshot = {
  route: string;
  params: Record<string, unknown>;
};

export type ExtensionSectionContribution = {
  id: string;
  appId: string;
  appName: string;
  title: string;
  width: 'half' | 'full';
  order: number;
  entry?: string;
  action?: string;
};

import { THEME_VARS_STYLE, BRIDGE_SCRIPT } from './bridge-runtime';
import {
  closeActiveHostModal,
  openHostModal,
  openRecordDeleteModal,
  registerModalMountCanvas,
} from './bridge-modal';

export { closeActiveHostModal, openHostModal, openRecordDeleteModal };

let workbenchFileToken = '';

export function appendWorkbenchFileToken(rawUrl: string, token = workbenchFileToken): string {
  if (!token || !rawUrl.startsWith('/files/apps/')) return rawUrl;
  const hashIdx = rawUrl.indexOf('#');
  const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  if (/[?&](?:wt|pt|token)=/.test(base)) return rawUrl;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}wt=${encodeURIComponent(token)}${hash}`;
}

export function decorateFileUrlsInString(input: string, token = workbenchFileToken): string {
  if (!token || !input.includes('/files/apps/')) return input;
  if (/^\/files\/apps\/[a-zA-Z0-9_-]{1,64}\/\S+$/.test(input)) {
    return appendWorkbenchFileToken(input, token);
  }
  let out = input.replace(
    /\b(src|href|poster)=(["'])(\/files\/apps\/[a-zA-Z0-9_-]{1,64}\/[^"'<>\\\s]+)\2/gi,
    (_m, attr: string, quote: string, url: string) =>
      `${attr}=${quote}${appendWorkbenchFileToken(url, token)}${quote}`,
  );
  if (out.includes('](/files/apps/')) {
    out = out.replace(
      /(\]\()(\/files\/apps\/[a-zA-Z0-9_-]{1,64}\/[^)\s]+)(\))/g,
      (_m, open: string, url: string, close: string) =>
        `${open}${appendWorkbenchFileToken(url, token)}${close}`,
    );
  }
  if (out.includes('/files/apps/') && /\burl\(/i.test(out)) {
    out = out.replace(
      /(\burl\(\s*["']?)(\/files\/apps\/[a-zA-Z0-9_-]{1,64}\/[^"')\s]+)(["']?\s*\))/gi,
      (_m, open: string, url: string, close: string) =>
        `${open}${appendWorkbenchFileToken(url, token)}${close}`,
    );
  }
  return out;
}

export function decorateFileUrlsInValue<T>(value: T, token = workbenchFileToken): T {
  if (!token || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return decorateFileUrlsInString(value, token) as unknown as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const decorated = decorateFileUrlsInValue(item, token);
      if (decorated !== item) changed = true;
      return decorated;
    });
    return (changed ? next : value) as unknown as T;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const decorated = decorateFileUrlsInValue(v, token);
      if (decorated !== v) changed = true;
      next[k] = decorated;
    }
    return (changed ? next : value) as unknown as T;
  }
  return value;
}

export function injectBridge(
  html: string,
  options?: {
    appId?: string;
    fileToken?: string;
    navParams?: Record<string, unknown>;
    isModal?: boolean;
    slot?: 'sidebar' | 'settings' | 'modal' | 'section';
    storageScope?: string;
    autoHeight?: boolean;
    theme?: ResolvedTheme;
    themeMode?: ThemeMode;
  },
): string {
  const isModal = Boolean(options?.isModal);
  const slot = isModal ? 'modal' : (options?.slot ?? 'sidebar');
  const storageScope = options?.storageScope ?? 'default';
  const appOwnerId =
    options?.appId ?? (storageScope.startsWith('app:') ? storageScope.slice(4) : '');
  const fileToken = options?.fileToken ?? workbenchFileToken;
  const autoHeight = Boolean(options?.autoHeight);
  const navParams = options?.navParams;
  const themeState = getThemeState();
  const theme = options?.theme ?? themeState.resolved;
  const themeMode = options?.themeMode ?? themeState.mode;
  const locState = getLocaleState();
  const bridgeStringsJson = JSON.stringify(getBridgeStrings()).replace(/</g, '\\u003c');
  const decoratedHtml = decorateFileUrlsInString(html, fileToken);

  const hasViewport = /<meta[^>]+name=["']viewport["']/i.test(decoratedHtml);
  const viewportTag = hasViewport ? '' : '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">';
  const baseTag = `<base href="${window.location.origin}/">`;
  const bootFlagsScript = `<script>window.__OMNI_IS_MODAL__=${isModal ? 'true' : 'false'};window.__OMNI_SLOT__=${JSON.stringify(slot)};window.__OMNI_STORAGE_SCOPE__=${JSON.stringify(storageScope)};window.__OMNI_APP_ID__=${JSON.stringify(appOwnerId)};window.__OMNI_FILE_TOKEN__=${JSON.stringify(fileToken)};window.__OMNI_AUTO_HEIGHT__=${autoHeight ? 'true' : 'false'};window.__OMNI_THEME__=${JSON.stringify(theme)};window.__OMNI_THEME_MODE__=${JSON.stringify(themeMode)};window.__OMNI_LOCALE__=${JSON.stringify(locState.locale)};window.__OMNI_LOCALE_DIR__=${JSON.stringify(locState.dir)};window.__OMNI_BRIDGE_STRINGS__=${bridgeStringsJson};document.documentElement.setAttribute('data-omni-slot',${JSON.stringify(slot)});document.documentElement.setAttribute('data-theme',${JSON.stringify(theme)});document.documentElement.setAttribute('data-theme-mode',${JSON.stringify(themeMode)});document.documentElement.style.colorScheme=${JSON.stringify(theme)};document.documentElement.lang=${JSON.stringify(locState.locale)};document.documentElement.dir=${JSON.stringify(locState.dir)};</script>`;
  const paramsScript = navParams && Object.keys(navParams).length
    ? `<script>window.__OMNI_NAV_PARAMS__=${JSON.stringify(navParams).replace(/</g, '\\u003c')};</script>`
    : `<script>window.__OMNI_NAV_PARAMS__={};</script>`;
  const headPayload = viewportTag + baseTag + THEME_VARS_STYLE + bootFlagsScript + paramsScript + BRIDGE_SCRIPT;
  if (/<head[^>]*>/i.test(decoratedHtml)) {
    return decoratedHtml.replace(/<head[^>]*>/i, (m) => m + '\n' + headPayload);
  }
  if (/<html[^>]*>/i.test(decoratedHtml)) {
    return decoratedHtml.replace(/<html[^>]*>/i, (m) => m + '\n<head>' + headPayload + '</head>');
  }
  return `<!doctype html><html><head><meta charset="utf-8">${headPayload}</head><body>${decoratedHtml}</body></html>`;
}

type SharedSubscriber = {
  prefix: string;
  deliver: (event: { type?: string }) => void;
};

const sharedSubscribers = new Map<string, SharedSubscriber>();
let sharedStreamController: AbortController | null = null;
let sharedCanvasSeq = 0;
const mountedFrames = new Set<HTMLIFrameElement>();
let themeSyncAttached = false;

function ensureThemeBroadcast(): void {
  if (themeSyncAttached) return;
  themeSyncAttached = true;
  subscribeTheme(({ mode, resolved }) => {
    const msg = { type: 'omni:theme', theme: resolved, mode };
    for (const frame of mountedFrames) {
      try {
        frame.contentWindow?.postMessage(msg, '*');
      } catch {
        // ignore detached frames
      }
    }
  });
  subscribeLocale(({ locale, base, dir }) => {
    const msg = { type: 'omni:locale', locale, base, dir, bridgeStrings: getBridgeStrings() };
    for (const frame of mountedFrames) {
      try {
        frame.contentWindow?.postMessage(msg, '*');
      } catch {
        // ignore detached frames
      }
    }
  });
}

function matchesEventTypePrefix(rawPrefix: string, eventType: string): boolean {
  if (!rawPrefix || rawPrefix === '*') return true;
  const clean = rawPrefix.endsWith('*') ? rawPrefix.slice(0, -1) : rawPrefix;
  return eventType.startsWith(clean);
}

function ensureSharedEventStream(): void {
  if (sharedStreamController || sharedSubscribers.size === 0) return;
  const ac = new AbortController();
  sharedStreamController = ac;

  void (async () => {
    while (!ac.signal.aborted && sharedSubscribers.size > 0) {
      try {
        const resp = await fetch('/api/events/stream?prefix=*', {
          headers: { 'x-omniweaver-ui': '1' },
          signal: ac.signal,
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`SSE HTTP ${resp.status}`);
        }
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (!ac.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data: ')) continue;
              try {
                const event = JSON.parse(line.slice(6)) as { type?: string };
                const evType = typeof event?.type === 'string' ? event.type : '';
                for (const sub of sharedSubscribers.values()) {
                  if (matchesEventTypePrefix(sub.prefix, evType)) {
                    sub.deliver(event);
                  }
                }
              } catch {
                // ignore malformed frame
              }
            }
          }
        }
      } catch {
        // aborted or disconnected
      }
      if (ac.signal.aborted || sharedSubscribers.size === 0) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1500);
        ac.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
    if (sharedStreamController === ac) {
      sharedStreamController = null;
    }
  })();
}

function addSharedSubscriber(key: string, sub: SharedSubscriber): void {
  sharedSubscribers.set(key, sub);
  ensureSharedEventStream();
}

function removeSharedSubscriber(key: string): void {
  sharedSubscribers.delete(key);
  if (sharedSubscribers.size === 0 && sharedStreamController) {
    sharedStreamController.abort();
    sharedStreamController = null;
  }
}

let hostSubSeq = 0;

export function subscribeHostEvents(
  prefix: string,
  deliver: (event: unknown) => void,
): () => void {
  const key = `host:${++hostSubSeq}`;
  addSharedSubscriber(key, { prefix, deliver });
  return () => removeSharedSubscriber(key);
}

async function fetchAppEntryHtml(appId: string, entry: string): Promise<string> {
  const entryPath = entry
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeURIComponent)
    .join('/');
  const htmlRes = await fetch(`/api/apps/${encodeURIComponent(appId)}/${entryPath}`, {
    headers: { 'X-OmniWeaver-UI': '1' },
  });
  const fileTokenHeader = htmlRes.headers.get('x-omni-file-token');
  if (fileTokenHeader) {
    workbenchFileToken = fileTokenHeader;
  }
  if (!htmlRes.ok) {
    throw new Error(t('bridge.loadViewFailed', { msg: String(htmlRes.status) }));
  }
  return htmlRes.text();
}

/**
 * Mounts an app's UI inside a sandboxed iframe with CSS variables only, platform-backed storage,
 * nested extension section forwarding, and Action-only RPC.
 */
export async function mountAppCanvas(
  container: HTMLElement,
  appId: string,
  entry: string,
  api: ApiClient,
  options?: {
    isModal?: boolean;
    slot?: 'sidebar' | 'settings' | 'modal' | 'section';
    autoHeight?: boolean;
    storageScope?: string;
    navParams?: Record<string, unknown>;
    onNavigate?: (route: string, params: Record<string, unknown>) => void;
    onSyncRoute?: (params: Record<string, unknown>, replace: boolean) => void;
    onCloseModal?: (result: unknown) => void;
    getShellState?: () => ShellRouteSnapshot;
  },
): Promise<() => void> {
  container.innerHTML = `<div class="canvas-loading">${t('bridge.loadingPage')}</div>`;
  const html = await fetchAppEntryHtml(appId, entry);

  const iframe = document.createElement('iframe');
  iframe.className = options?.autoHeight ? 'app-canvas-frame auto-height' : 'app-canvas-frame';
  iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads');
  iframe.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen');
  iframe.setAttribute('allowfullscreen', 'true');
  iframe.setAttribute('title', `${appId}:${entry}`);
  if (options?.isModal) {
    iframe.setAttribute('allowtransparency', 'true');
  }
  const slot = options?.isModal ? 'modal' : (options?.slot ?? 'sidebar');
  iframe.srcdoc = injectBridge(html, {
    navParams: options?.navParams,
    isModal: Boolean(options?.isModal),
    slot,
    storageScope: options?.storageScope ?? `app:${appId}`,
    autoHeight: Boolean(options?.autoHeight),
  });

  const canvasId = ++sharedCanvasSeq;
  const activeSubKeys = new Set<string>();

  function requestHostExtension<T = unknown>(extAction: string, payload: unknown, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const reqId = `omni_ext_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      const timer = window.setTimeout(() => {
        window.removeEventListener('message', onExtReply);
        if (extAction === 'ping') resolve({ installed: false } as unknown as T);
        else reject(new Error(`EXTENSION_NOT_INSTALLED: ${t('bridge.extNotDetected')}`));
      }, timeoutMs);
      function onExtReply(e: MessageEvent) {
        if (e.source !== window) return;
        const d = e.data as { source?: string; reqId?: string; ok?: boolean; result?: unknown; error?: string } | null;
        if (!d || d.source !== 'omniweaver-extension' || d.reqId !== reqId) return;
        window.clearTimeout(timer);
        window.removeEventListener('message', onExtReply);
        if (d.ok === false) reject(new Error(d.error || t('bridge.extFailed', { msg: 'unknown' })));
        else resolve(d.result as T);
      }
      window.addEventListener('message', onExtReply);
      window.postMessage(
        {
          source: 'omniweaver-host',
          reqId,
          action: extAction,
          payload: payload ?? {},
        },
        window.location.origin,
      );
    });
  }

  async function probeHostExtension(timeoutMs: number): Promise<{ installed: boolean; version?: string }> {
    const firstTryMs = document.readyState === 'complete' ? timeoutMs : Math.min(450, timeoutMs);
    const first = await requestHostExtension<{ installed?: boolean; version?: string }>('ping', {}, firstTryMs);
    if (first && first.installed) return { installed: true, version: first.version };
    if (document.readyState !== 'complete') {
      await new Promise<void>((resolve) => {
        window.addEventListener('load', () => setTimeout(resolve, 140), { once: true });
        setTimeout(resolve, 1200);
      });
      const second = await requestHostExtension<{ installed?: boolean; version?: string }>('ping', {}, Math.max(1200, timeoutMs));
      if (second && second.installed) return { installed: true, version: second.version };
    } else if (document.documentElement.hasAttribute('data-omniweaver-assistant')) {
      const retry = await requestHostExtension<{ installed?: boolean; version?: string }>('ping', {}, Math.max(2200, timeoutMs));
      if (retry && retry.installed) return { installed: true, version: retry.version };
    }
    return { installed: false };
  }

  let hostExtAnnounced = false;
  const announceExtIfInstalled = async () => {
    if (hostExtAnnounced) return;
    const res = await requestHostExtension<{ installed?: boolean; version?: string }>('ping', {}, 1200).catch(
      (): { installed?: boolean; version?: string } => ({ installed: false }),
    );
    if (res && res.installed) {
      hostExtAnnounced = true;
      iframe.contentWindow?.postMessage({ type: 'omni:extension-ready', version: res.version || '1.0.0' }, '*');
    }
  };
  const onHostWindowMessage = (e: MessageEvent) => {
    if (e.source !== window) return;
    const d = e.data as { source?: string; version?: string } | null;
    if (d && d.source === 'omniweaver-extension-ready') {
      hostExtAnnounced = true;
      iframe.contentWindow?.postMessage({ type: 'omni:extension-ready', version: d.version || '1.1.0' }, '*');
    }
  };
  const onHostVisibilityOrFocus = () => {
    if (document.visibilityState === 'visible') {
      void announceExtIfInstalled();
    }
  };
  window.addEventListener('message', onHostWindowMessage);
  window.addEventListener('focus', onHostVisibilityOrFocus);
  document.addEventListener('visibilitychange', onHostVisibilityOrFocus);

  const onMessage = async (ev: MessageEvent) => {
    if (ev.source !== iframe.contentWindow) return;
    const msg = ev.data as {
      type?: string;
      id?: number;
      subId?: number;
      prefix?: string;
      method?: string;
      height?: number;
      params?: Record<string, unknown>;
      replace?: boolean;
      result?: unknown;
    };
    if (!msg) return;

    if (msg.type === 'omni:resize' && options?.autoHeight && typeof msg.height === 'number') {
      iframe.style.height = `${Math.max(80, Math.ceil(msg.height))}px`;
      return;
    }

    if (msg.type === 'omni:modal-close') {
      options?.onCloseModal?.(msg.result ?? null);
      return;
    }

    if (msg.type === 'omni:navigate' && typeof (msg as { route?: unknown }).route === 'string') {
      const m = msg as { route: string; params?: Record<string, unknown> };
      options?.onNavigate?.(m.route, m.params ?? {});
      return;
    }

    if (msg.type === 'omni:sync-route') {
      options?.onSyncRoute?.(msg.params ?? {}, msg.replace !== false);
      return;
    }

    if (msg.type === 'omni:reload-resume') {
      const m = msg as { resume?: Record<string, unknown> };
      const rawResume = m.resume ?? {};
      let toPersist: Record<string, unknown> = rawResume;
      if (options?.isModal && !('route' in rawResume)) {
        const shellState = options.getShellState?.();
        toPersist = {
          ...(shellState ? { route: shellState.route, params: shellState.params } : {}),
          modal: {
            appId,
            entry,
            params: { ...(options.navParams ?? {}), ...rawResume },
          },
        };
      }
      try {
        sessionStorage.setItem('omniweaver_resume_nav', JSON.stringify(toPersist));
      } catch {
        // ignore storage quota errors
      }
      window.location.reload();
      return;
    }

    if (msg.type === 'omni:download' && typeof (msg as { url?: unknown }).url === 'string') {
      const m = msg as { url: string; filename?: string };
      let resolvedUrl: URL;
      try {
        resolvedUrl = new URL(m.url, window.location.origin);
      } catch {
        return;
      }
      if (!['http:', 'https:', 'blob:', 'data:'].includes(resolvedUrl.protocol)) return;
      const a = document.createElement('a');
      a.href = resolvedUrl.toString();
      a.download = typeof m.filename === 'string' && m.filename ? m.filename : '';
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 200);
      return;
    }

    if (msg.type === 'omni:subscribe' && typeof msg.subId === 'number') {
      const subId = msg.subId;
      const key = `${canvasId}:${subId}`;
      activeSubKeys.add(key);
      addSharedSubscriber(key, {
        prefix: String(msg.prefix ?? '*'),
        deliver: (event) => {
          iframe.contentWindow?.postMessage(
            { type: 'omni:event', subId, event: decorateFileUrlsInValue(event) },
            '*',
          );
        },
      });
      return;
    }

    if (msg.type === 'omni:unsubscribe' && typeof msg.subId === 'number') {
      const key = `${canvasId}:${msg.subId}`;
      activeSubKeys.delete(key);
      removeSharedSubscriber(key);
      return;
    }

    if (msg.type !== 'omni:request' || typeof msg.id !== 'number') return;

    const reply = (payload: { result?: unknown; error?: string }) => {
      const decorated =
        payload.result !== undefined
          ? { ...payload, result: decorateFileUrlsInValue(payload.result) }
          : payload;
      iframe.contentWindow?.postMessage(
        { type: 'omni:response', id: msg.id, ...decorated },
        '*',
      );
    };

    try {
      const p = msg.params ?? {};
      switch (msg.method) {
        case 'modal.open': {
          const modalRes = await openHostModal(
            {
              appId: String(p.appId ?? ''),
              entry: String(p.entry ?? ''),
              params:
                p.params && typeof p.params === 'object' && !Array.isArray(p.params)
                  ? (p.params as Record<string, unknown>)
                  : {},
            },
            api,
            {
              onNavigate: options?.onNavigate,
              getShellState: options?.getShellState,
            },
          );
          reply({ result: modalRes });
          break;
        }
        case 'record.confirmDelete': {
          const recType = typeof p.recordType === 'string' ? p.recordType.trim() : '';
          const recKey = typeof p.recordKey === 'string' ? p.recordKey.trim() : '';
          const rawRecId = typeof p.recordId === 'string' ? p.recordId.trim() : '';
          const targetRecId = recType && recKey ? `${appId}:${recType}:${recKey}` : rawRecId;
          if (!targetRecId || !targetRecId.startsWith(`${appId}:`)) {
            throw new Error(`RECORD_DELETE_HOST_MISMATCH: app "${appId}" can only delete its own hosted records.`);
          }
          let impactPromise:
            | Promise<{
                subtitle?: string;
                metrics?: Array<{ value: string; label: string }>;
                notes?: string[];
              } | null>
            | undefined;
          if (p.impactAction && typeof p.impactAction === 'object' && !Array.isArray(p.impactAction)) {
            const ia = p.impactAction as { action?: unknown; input?: unknown };
            const actStr = typeof ia.action === 'string' ? ia.action.trim() : '';
            if (actStr) {
              if (!actStr.startsWith(`${appId}.`)) {
                throw new Error(`CROSS_APP_IMPACT_ACTION_DENIED: "${actStr}" does not belong to "${appId}".`);
              }
              const actName = actStr.slice(appId.length + 1);
              impactPromise = api<{ output?: Record<string, unknown> }>(
                `/actions/${encodeURIComponent(appId)}/${encodeURIComponent(actName)}`,
                'POST',
                { input: ia.input ?? {} },
              ).then((r) => {
                const o = r?.output ?? {};
                return {
                  subtitle: typeof o.subtitle === 'string' ? o.subtitle : undefined,
                  metrics: Array.isArray(o.metrics)
                    ? (o.metrics as Array<{ value: string; label: string }>)
                    : undefined,
                  notes: Array.isArray(o.notes) ? (o.notes as string[]) : undefined,
                };
              });
            }
          }
          const delRes = await openRecordDeleteModal(targetRecId, api, {
            subtitle: typeof p.subtitle === 'string' ? p.subtitle : undefined,
            metrics: Array.isArray(p.metrics)
              ? (p.metrics as Array<{ value: string; label: string }>)
              : undefined,
            notes: Array.isArray(p.notes) ? (p.notes as string[]) : undefined,
            impactPromise,
            onNavigate: (route, navParams) => {
              if (options?.isModal) {
                closeActiveHostModal({ navigated: true, route });
              }
              options?.onNavigate?.(route, navParams);
            },
          });
          reply({ result: delRes });
          break;
        }
        case 'action.call': {
          const actionId = String(p.actionId ?? '');
          const dot = actionId.indexOf('.');
          if (dot <= 0) throw new Error(`Invalid actionId: ${actionId}`);
          const targetApp = actionId.slice(0, dot);
          const targetAct = actionId.slice(dot + 1);
          const result = await api(
            `/actions/${encodeURIComponent(targetApp)}/${encodeURIComponent(targetAct)}`,
            'POST',
            { input: p.input ?? {} },
          );
          reply({ result });
          break;
        }
        case 'extensions.blocks': {
          const point = String(p.point ?? '');
          const res = await api<{ items: unknown[] }>(
            `/extensions/${encodeURIComponent(point)}/blocks`,
            'POST',
            { payload: p.payload ?? {} },
          );
          reply({ result: res.items });
          break;
        }
        case 'extensions.sections': {
          const point = String(p.point ?? '');
          const sectionParams =
            p.params && typeof p.params === 'object' && !Array.isArray(p.params)
              ? (p.params as Record<string, unknown>)
              : {};
          const contribs = await api<{ extensions: Record<string, ExtensionSectionContribution[]> }>('/contributions');
          const list = (contribs.extensions?.[point] ?? []).filter((c) => Boolean(c.entry));
          const compiledSections = await Promise.all(
            list.map(async (sec) => {
              const rawHtml = await fetchAppEntryHtml(sec.appId, sec.entry!);
              const srcdoc = injectBridge(rawHtml, {
                navParams: sectionParams,
                slot: 'section',
                storageScope: `app:${sec.appId}`,
                autoHeight: true,
              });
              return {
                id: sec.id,
                appId: sec.appId,
                title: sec.title,
                width: sec.width,
                srcdoc,
              };
            }),
          );
          reply({ result: { sections: compiledSections } });
          break;
        }
        case 'storage.get': {
          const scope = encodeURIComponent(String(p.scope ?? `app:${appId}`));
          const key = encodeURIComponent(String(p.key ?? ''));
          const r = await api<{ value: unknown }>(`/storage/${scope}/${key}`);
          reply({ result: r.value });
          break;
        }
        case 'storage.set': {
          const scope = encodeURIComponent(String(p.scope ?? `app:${appId}`));
          const key = encodeURIComponent(String(p.key ?? ''));
          await api(`/storage/${scope}/${key}`, 'PUT', { value: p.value ?? null });
          reply({ result: { ok: true } });
          break;
        }
        case 'storage.remove': {
          const scope = encodeURIComponent(String(p.scope ?? `app:${appId}`));
          const key = encodeURIComponent(String(p.key ?? ''));
          await api(`/storage/${scope}/${key}`, 'DELETE');
          reply({ result: { ok: true } });
          break;
        }
        case 'events.recent': {
          const qs = new URLSearchParams();
          const pref = typeof p.typePrefix === 'string' ? p.typePrefix : '';
          if (pref) qs.set('prefix', pref);
          if (typeof p.limit === 'number') qs.set('limit', String(p.limit));
          const res = await api<{ items: unknown[] }>(`/events/recent?${qs.toString()}`);
          reply({ result: res.items });
          break;
        }
        case 'extension.request': {
          const extAction = String(p.action ?? '');
          const timeoutMs = typeof p.timeoutMs === 'number' && p.timeoutMs > 0 ? p.timeoutMs : 5000;
          const extResult =
            extAction === 'ping'
              ? await probeHostExtension(timeoutMs)
              : await requestHostExtension(extAction, p.payload ?? {}, timeoutMs);
          if (extAction === 'ping' && (extResult as { installed?: boolean })?.installed) {
            hostExtAnnounced = true;
          }
          reply({ result: extResult });
          break;
        }
        default:
          reply({ error: `Unknown bridge method: ${String(msg.method)}` });
      }
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  window.addEventListener('message', onMessage);
  ensureThemeBroadcast();
  mountedFrames.add(iframe);
  iframe.addEventListener('load', () => {
    const { mode, resolved } = getThemeState();
    iframe.contentWindow?.postMessage({ type: 'omni:theme', theme: resolved, mode }, '*');
    const loc = getLocaleState();
    iframe.contentWindow?.postMessage({ type: 'omni:locale', locale: loc.locale, base: loc.base, dir: loc.dir, bridgeStrings: getBridgeStrings() }, '*');
  });
  container.replaceChildren(iframe);

  return () => {
    mountedFrames.delete(iframe);
    for (const key of activeSubKeys) {
      removeSharedSubscriber(key);
    }
    activeSubKeys.clear();
    window.removeEventListener('message', onMessage);
    window.removeEventListener('message', onHostWindowMessage);
    window.removeEventListener('focus', onHostVisibilityOrFocus);
    document.removeEventListener('visibilitychange', onHostVisibilityOrFocus);
    iframe.remove();
  };
}


registerModalMountCanvas(mountAppCanvas);
