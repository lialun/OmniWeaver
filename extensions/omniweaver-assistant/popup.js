(function () {
  const $ = (id) => document.getElementById(id);

  function callBg(action, payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        { type: 'omniweaver:popup-call', action, payload: payload || {} },
        (resp) => {
          const err = chrome.runtime.lastError;
          if (err) return reject(new Error(err.message || '扩展通信失败'));
          if (!resp || resp.ok === false) return reject(new Error((resp && resp.error) || '操作失败'));
          resolve(resp.result);
        },
      );
    });
  }

  function showToast(text, tone) {
    const el = $('toast');
    if (!text) {
      el.className = 'toast';
      el.textContent = '';
      return;
    }
    el.className = 'toast show ' + (tone === 'err' ? 'err' : 'ok');
    el.textContent = text;
  }

  function renderState(st) {
    const origin = st.workspaceOrigin || 'http://localhost:5173';
    $('ws-origin-label').textContent = origin;
    $('origin-input').value = origin;

    const pill = $('ws-pill');
    const stTxt = $('ws-status-text');
    if (st.hostOnline) {
      pill.className = 'ws-pill online';
      stTxt.textContent = '工作台在线';
    } else {
      pill.className = 'ws-pill';
      stTxt.textContent = '工作台离线';
    }
  }

  async function refreshState() {
    try {
      const st = await callBg('get_state');
      renderState(st);
    } catch (err) {
      showToast(err && err.message ? err.message : String(err), 'err');
    }
  }

  $('btn-open-ws').onclick = async () => {
    await callBg('open_workspace', {});
    window.close();
  };

  $('btn-toggle-origin').onclick = () => {
    const box = $('origin-edit');
    const isOpen = box.classList.toggle('open');
    if (isOpen) $('origin-input').focus();
  };

  const saveOrigin = async () => {
    const val = $('origin-input').value.trim();
    if (!val) return;
    try {
      const st = await callBg('set_workspace_origin', { origin: val });
      $('origin-edit').classList.remove('open');
      renderState(st);
      showToast('已更新工作台地址', 'ok');
      setTimeout(() => showToast('', 'ok'), 1800);
    } catch {
      showToast('请输入合法的网址（如 http://localhost:5173）', 'err');
    }
  };

  $('btn-save-origin').onclick = saveOrigin;
  $('origin-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void saveOrigin();
    }
  });

  void refreshState();
})();
