import { copyText } from './copy-text';
import { chatCopy } from './chat-starters';

type Api = <T>(
  path: string,
  method?: string,
  data?: unknown,
  signal?: AbortSignal,
) => Promise<T>;
type Client = {
  id: string;
  name: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
};
const say = (zh: string, en: string) => chatCopy([zh, en]);

/** Pairing stays in the owner UI. No token enters a model or browser storage. */
export function mountMcpClients(root: HTMLDetailsElement, api: Api) {
  root.innerHTML = `<summary>${say('连接外部 AI（MCP）', 'Connect external AI (MCP)')}</summary>
 <p class="settings-hint">${say('外部 AI 可以管理整个实例，即使内置模型暂时无法使用。请只连接你信任的客户端。', 'External AI can manage this entire instance even if the built-in model is unavailable. Connect only trusted clients.')}</p>
 <p class="settings-hint">${say('本机默认地址', 'Default local endpoint')} <code>http://127.0.0.1:3000/mcp</code> · Streamable HTTP<br>${say('远程部署请使用管理员提供的受保护地址。令牌只填到客户端的 Bearer Token 字段，不要发送给 AI。', 'For remote installations use the protected address from the administrator. Put the token only in the client’s Bearer Token field. Keep it out of chat.')}</p>
 <form><label for="mcp-client-label">${say('客户端名称', 'Client name')}</label>
 <div class="mcp-row"><input id="mcp-client-label" required maxlength="80" autocomplete="off" placeholder="${say('例如，我的笔记本', 'For example, my laptop')}"/>
 <button type="submit" class="button secondary">${say('授权新客户端', 'Authorize client')}</button></div></form>
 <p data-feedback role="status" class="settings-hint"></p>
 <div data-list></div>
 <div class="mcp-row"><button type="button" class="text-button" data-reload>${say('刷新授权列表', 'Refresh clients')}</button>
 <button type="button" class="text-button" data-older hidden>${say('加载更多', 'Load more')}</button></div>
 <p role="status" data-status class="settings-hint"></p>
 <dialog class="compact-dialog" aria-labelledby="mcp-credential-title">
 <div class="config-form">
 <h2 id="mcp-credential-title">${say('保存客户端令牌', 'Save client token')}</h2>
 <p>${say('此令牌可管理整个实例。关闭后或两分钟后将无法再次查看。令牌持续有效，直至撤销。', 'This token grants full management access. You cannot view it again after closing or two minutes. It remains valid until revoked.')}</p>
 <input aria-label="Bearer Token" type="password" autocomplete="off" readonly/>
 <p data-copy-status role="status"></p>
 <div class="mcp-row"><button type="button" class="button primary" data-copy>${say('复制令牌', 'Copy token')}</button>
 <button type="button" class="button secondary" data-done>${say('关闭', 'Close')}</button></div>
 </div></dialog>`;
  const get = <T extends HTMLElement>(selector: string) =>
    root.querySelector<T>(selector)!;
  const label = get<HTMLInputElement>('#mcp-client-label'),
    form = get<HTMLFormElement>('form');
  const feedback = get('[data-feedback]'),
    status = get('[data-status]'),
    list = get('[data-list]');
  const dialog = get<HTMLDialogElement>('dialog'),
    token = get<HTMLInputElement>('dialog input');
  const more = get<HTMLButtonElement>('[data-older]'),
    refresh = get<HTMLButtonElement>('[data-reload]');
  let expiry: number | undefined,
    writing = false,
    offset = 0;
  let request: AbortController | undefined;
  function clear() {
    clearTimeout(expiry);
    token.value = '';
    get('[data-copy-status]').textContent = '';
    if (dialog.open) dialog.close();
  }
  dialog.addEventListener('close', clear);
  get('[data-done]').onclick = clear;
  window.addEventListener('pagehide', clear);
  window.addEventListener('hashchange', clear);
  get('[data-copy]').onclick = async () => {
    const copied = await copyText(token.value, dialog);
    if (!dialog.open) return;
    if (!copied) {
      token.focus();
      token.select();
    }
    get('[data-copy-status]').textContent = copied
      ? say(
          '已复制，请保管好剪贴板内容。',
          'Copied. Protect your clipboard contents.',
        )
      : say('已选中令牌，请手动复制。', 'Token selected. Copy it manually.');
  };
  function busy(value: boolean) {
    writing = value;
    for (const button of root.querySelectorAll<HTMLButtonElement>(
      'form button,[data-list] button',
    ))
      button.disabled = value;
    label.disabled = value;
  }
  async function load(append = false) {
    request?.abort();
    const current = (request = new AbortController());
    if (!root.open) return;
    const start = append ? offset : 0;
    status.textContent = say('正在读取授权…', 'Loading clients…');
    more.disabled = true;
    try {
      const data = await api<{ items: Client[] }>(
        '/mcp/clients?limit=25&offset=' + start,
        'GET',
        undefined,
        current.signal,
      );
      if (current.signal.aborted || !root.open) return;
      if (!append) list.replaceChildren();
      for (const client of data.items) {
        const row = document.createElement('div');
        row.className = 'mcp-row';
        const name = document.createElement('span');
        const last = client.revokedAt
          ? say('已撤销', 'Revoked')
          : client.lastUsedAt
            ? say('上次使用 ', 'Last used ') +
              new Date(client.lastUsedAt).toLocaleString()
            : say('还未使用', 'Unused');
        name.textContent =
          client.name + ' · ' + last + ' · ' + client.id.slice(0, 8);
        row.append(name);
        if (!client.revokedAt) {
          const revoke = document.createElement('button');
          revoke.type = 'button';
          revoke.className = 'text-button';
          revoke.disabled = writing;
          revoke.textContent = say('撤销', 'Revoke');
          revoke.setAttribute(
            'aria-label',
            revoke.textContent +
              ' ' +
              client.name +
              ' ' +
              client.id.slice(0, 8),
          );
          revoke.onclick = async () => {
            if (
              writing ||
              !confirm(
                say(
                  '确认撤销此客户端的管理权限？',
                  'Revoke this client’s management access?',
                ) +
                  '\n' +
                  name.textContent,
              )
            )
              return;
            busy(true);
            try {
              await api(
                '/mcp/clients/' + encodeURIComponent(client.id),
                'DELETE',
              );
              feedback.textContent = say('已撤销授权。', 'Access revoked.');
            } catch {
              feedback.textContent = say(
                '撤销结果未确认，请刷新列表核对。',
                'Revocation unconfirmed. Refresh the list to check.',
              );
            } finally {
              busy(false);
              void load();
            }
          };
          row.append(revoke);
        }
        list.append(row);
      }
      offset = start + data.items.length;
      more.hidden = data.items.length < 25;
      status.textContent = offset
        ? ''
        : say('还没有授权客户端。', 'No clients yet.');
    } catch {
      if (!current.signal.aborted)
        status.textContent = say(
          '无法读取授权列表，请刷新。',
          'Could not read clients. Refresh to retry.',
        );
    } finally {
      if (request === current) more.disabled = false;
    }
  }
  refresh.onclick = () => void load();
  more.onclick = () => void load(true);
  root.ontoggle = () => {
    if (root.open) void load();
    else {
      request?.abort();
      clear();
    }
  };
  const visible = () => root.open && !root.closest('[hidden]');
  form.onsubmit = async (event) => {
    event.preventDefault();
    const clientName = label.value.trim();
    if (!clientName) {
      label.focus();
      return;
    }
    if (
      writing ||
      !confirm(
        say(
          '授予此客户端整个实例的管理权限？这也会使尚未使用的配对码失效。',
          'Grant this client full instance access? This also expires any unused pairing code.',
        ) +
          '\n' +
          clientName,
      )
    )
      return;
    busy(true);
    try {
      const { code } = await api<{ code: string }>('/mcp/pair-codes', 'POST');
      if (!visible()) return;
      const issued = await api<{ clientId: string; token: string }>(
        '/mcp/pair',
        'POST',
        { clientName, code },
      );
      if (!issued.token || !issued.clientId) throw Error();
      feedback.textContent = say(
        '已授权。若未能保存令牌，请先撤销该授权。',
        'Client authorized. Revoke access if the token could not be saved.',
      );
      label.value = '';
      if (visible()) {
        token.value = issued.token;
        dialog.showModal();
        expiry = window.setTimeout(clear, 120000);
      }
    } catch {
      clear();
      feedback.textContent = say(
        '授权结果未确认。请先核对授权列表，避免重复创建。',
        'Authorization unconfirmed. Check the client list before trying again.',
      );
    } finally {
      busy(false);
      void load();
    }
  };
}
