export type ApiClient = <T = unknown>(
  path: string,
  method?: string,
  body?: unknown,
) => Promise<T>;

const BRIDGE_SCRIPT = `<script>
(function () {
  var pending = new Map();
  var subs = new Map();
  var seq = 0;
  window.addEventListener('message', function (ev) {
    var msg = ev.data;
    if (!msg) return;
    if (msg.type === 'omni:event' && subs.has(msg.subId)) {
      try { subs.get(msg.subId)(msg.event); } catch (e) { console.error(e); }
      return;
    }
    if (msg.type !== 'omni:response' || !pending.has(msg.id)) return;
    var entry = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error));
    else entry.resolve(msg.result);
  });
  function rpc(method, params) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending.set(id, { resolve: resolve, reject: reject });
      window.parent.postMessage({ type: 'omni:request', id: id, method: method, params: params }, '*');
    });
  }
  window.omni = {
    db: {
      query: function (sql, params, limit) { return rpc('db.query', { sql: sql, params: params || [], limit: limit || 100 }); },
      exec: function (sql, params) { return rpc('db.exec', { sql: sql, params: params || [] }); },
    },
    action: function (actionId, input) {
      return rpc('action.call', { actionId: actionId, input: input === undefined ? {} : input });
    },
    call: function (moduleId, input, entry) {
      return rpc('module.call', { moduleId: moduleId, input: input, entry: entry });
    },
    events: {
      publish: function (topic, payload) { return rpc('events.publish', { topic: topic, payload: payload }); },
      recent: function (topicPrefix, limit) { return rpc('events.recent', { topicPrefix: topicPrefix, limit: limit }); },
      subscribe: function (topicPrefix, onEvent) {
        var subId = ++seq;
        subs.set(subId, onEvent);
        window.parent.postMessage({ type: 'omni:subscribe', subId: subId, prefix: topicPrefix || '*' }, '*');
        return function () {
          subs.delete(subId);
          window.parent.postMessage({ type: 'omni:unsubscribe', subId: subId }, '*');
        };
      },
    },
  };
})();
</script>`;

const THEME_STYLE = `<style>
:root {
  --omni-bg: #f8fafc;
  --omni-surface: #ffffff;
  --omni-text: #0f172a;
  --omni-muted: #64748b;
  --omni-border: #e2e8f0;
  --omni-accent: #2563eb;
  --omni-radius: 10px;
  --omni-font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
</style>`;

function injectBridge(html: string): string {
  const baseTag = `<base href="${window.location.origin}/">`;
  const headPayload = baseTag + THEME_STYLE + BRIDGE_SCRIPT;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => m + '\n' + headPayload);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (m) => m + '\n<head>' + headPayload + '</head>');
  }
  return `<!doctype html><html><head><meta charset="utf-8">${headPayload}</head><body>${html}</body></html>`;
}

/**
 * Mount a module's UI inside a sandboxed iframe with 100% layout freedom
 * and host-mediated postMessage RPC (no platform token exposure).
 */
export async function mountModuleCanvas(
  container: HTMLElement,
  moduleId: string,
  entry: string,
  api: ApiClient,
): Promise<() => void> {
  container.innerHTML = '<div class="canvas-loading">正在加载模块页面…</div>';
  const fileRes = await api<{ content: string }>(
    `/modules/${encodeURIComponent(moduleId)}/files/${encodeURIComponent(entry)}`,
  );

  const iframe = document.createElement('iframe');
  iframe.className = 'module-canvas-frame';
  iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
  iframe.setAttribute('title', `${moduleId}:${entry}`);
  iframe.srcdoc = injectBridge(fileRes.content);

  const activeStreams = new Map<number, AbortController>();

  const onMessage = async (ev: MessageEvent) => {
    if (ev.source !== iframe.contentWindow) return;
    const msg = ev.data as {
      type?: string;
      id?: number;
      subId?: number;
      prefix?: string;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (!msg) return;

    if (msg.type === 'omni:subscribe' && typeof msg.subId === 'number') {
      const subId = msg.subId;
      const ac = new AbortController();
      activeStreams.set(subId, ac);
      const qs = new URLSearchParams({ prefix: String(msg.prefix ?? '*') });
      void (async () => {
        try {
          const token = localStorage.getItem('omniweaver_token') || '';
          const resp = await fetch(`/api/events/stream?${qs.toString()}`, {
            headers: token ? { authorization: `Bearer ${token}` } : {},
            signal: ac.signal,
          });
          if (!resp.ok || !resp.body) return;
          const reader = resp.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf('\n\n')) !== -1) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              for (const line of block.split('\n')) {
                if (line.startsWith('data: ')) {
                  try {
                    const event = JSON.parse(line.slice(6));
                    iframe.contentWindow?.postMessage({ type: 'omni:event', subId, event }, '*');
                  } catch {
                    // ignore parse error
                  }
                }
              }
            }
          }
        } catch {
          // stream aborted or closed
        }
      })();
      return;
    }

    if (msg.type === 'omni:unsubscribe' && typeof msg.subId === 'number') {
      activeStreams.get(msg.subId)?.abort();
      activeStreams.delete(msg.subId);
      return;
    }

    if (msg.type !== 'omni:request' || typeof msg.id !== 'number') return;

    const reply = (payload: { result?: unknown; error?: string }) => {
      iframe.contentWindow?.postMessage(
        { type: 'omni:response', id: msg.id, ...payload },
        '*',
      );
    };

    try {
      const p = msg.params ?? {};
      switch (msg.method) {
        case 'action.call': {
          const actionId = String(p.actionId ?? '');
          const dot = actionId.indexOf('.');
          if (dot <= 0) throw new Error(`Invalid actionId: ${actionId}`);
          const targetMod = actionId.slice(0, dot);
          const targetAct = actionId.slice(dot + 1);
          const result = await api(
            `/actions/${encodeURIComponent(targetMod)}/${encodeURIComponent(targetAct)}`,
            'POST',
            { input: p.input ?? {} },
          );
          reply({ result });
          break;
        }
        case 'db.query': {
          const result = await api('/db/query', 'POST', {
            sql: String(p.sql ?? ''),
            params: Array.isArray(p.params) ? p.params : [],
            limit: typeof p.limit === 'number' ? p.limit : 100,
          });
          reply({ result });
          break;
        }
        case 'db.exec': {
          const result = await api('/db/exec', 'POST', {
            sql: String(p.sql ?? ''),
            params: Array.isArray(p.params) ? p.params : [],
          });
          reply({ result });
          break;
        }
        case 'module.call': {
          const targetId = String(p.moduleId ?? moduleId);
          const result = await api(
            `/modules/${encodeURIComponent(targetId)}/run`,
            'POST',
            {
              ...(p.input !== undefined ? { input: p.input } : {}),
              ...(typeof p.entry === 'string' ? { entry: p.entry } : {}),
            },
          );
          reply({ result });
          break;
        }
        case 'events.publish': {
          const result = await api('/events/publish', 'POST', {
            topic: String(p.topic ?? ''),
            payload: p.payload ?? null,
          });
          reply({ result });
          break;
        }
        case 'events.recent': {
          const qs = new URLSearchParams();
          if (typeof p.topicPrefix === 'string' && p.topicPrefix) qs.set('prefix', p.topicPrefix);
          if (typeof p.limit === 'number') qs.set('limit', String(p.limit));
          const res = await api<{ items: unknown[] }>(`/events/recent?${qs.toString()}`);
          reply({ result: res.items });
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
  container.replaceChildren(iframe);

  return () => {
    for (const ac of activeStreams.values()) ac.abort();
    activeStreams.clear();
    window.removeEventListener('message', onMessage);
    iframe.remove();
  };
}
