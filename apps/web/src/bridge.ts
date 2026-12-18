export type ApiClient = <T = unknown>(
  path: string,
  method?: string,
  body?: unknown,
) => Promise<T>;

const BRIDGE_SCRIPT = `<script>
(function () {
  var pending = new Map();
  var seq = 0;
  window.addEventListener('message', function (ev) {
    var msg = ev.data;
    if (!msg || msg.type !== 'omni:response' || !pending.has(msg.id)) return;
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
    call: function (moduleId, input, entry) {
      return rpc('module.call', { moduleId: moduleId, input: input, entry: entry });
    },
    events: {
      publish: function (topic, payload) { return rpc('events.publish', { topic: topic, payload: payload }); },
      recent: function (topicPrefix, limit) { return rpc('events.recent', { topicPrefix: topicPrefix, limit: limit }); },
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
  const headPayload = THEME_STYLE + BRIDGE_SCRIPT;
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

  const onMessage = async (ev: MessageEvent) => {
    if (ev.source !== iframe.contentWindow) return;
    const msg = ev.data as {
      type?: string;
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (!msg || msg.type !== 'omni:request' || typeof msg.id !== 'number') return;

    const reply = (payload: { result?: unknown; error?: string }) => {
      iframe.contentWindow?.postMessage(
        { type: 'omni:response', id: msg.id, ...payload },
        '*',
      );
    };

    try {
      const p = msg.params ?? {};
      switch (msg.method) {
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
    window.removeEventListener('message', onMessage);
    iframe.remove();
  };
}
