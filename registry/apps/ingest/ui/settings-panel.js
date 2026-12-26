/**
 * Unified declarative settings renderer & source settings tab for the Ingest Workbench.
 */
import {
  esc,
  evalSettingConditions,
  DUR_MULT,
  splitDurSec,
  createSectionStatusHelper,
} from './formatters.js';

export const SETTINGS_SLOT_ORDER = ['general', 'schedule', 'preferences', 'auth', 'network', 'processing', 'reliability', 'automation', 'assistant'];

export function createSettingsRenderer(deps) {
  const {
    t,
    loc,
    fmtDurZh,
    deliveryLabelZh,
    goAccounts,
    openUnifiedLoginModal,
    openDeleteSourceModal,
    loadSources,
    loadSummaryAndGroups,
    selectSource,
    renderRightShell,
    getSelectedSource,
    setSelectedSource,
  } = deps;

  const DUR_LABEL = { sec: t('ui_187'), min: t('ui_188'), hour: t('ui_189'), day: t('ui_190') };

function buildDeclarativeSectionDOM(spec, opts) {
  const secEl = document.createElement('div');
  const values = {};
  const rows = Array.isArray(spec.rows) ? spec.rows : [];
  for (const r of rows) {
    if (r && r.id && r.kind !== 'info' && r.kind !== 'action') values[r.id] = r.value;
  }

  const head = document.createElement('div');
  head.className = 'set-sec-head';
  head.innerHTML =
    '<div class="set-sec-head-left"><h3 class="set-sec-title">' + esc(spec.sectionTitle) + '</h3>' +
      '<span class="set-sec-status" data-status></span></div>' +
    (spec.sectionLink && spec.sectionLink.route
      ? '<a href="#" class="set-sec-link" data-sec-link>' + esc(spec.sectionLink.label) + '</a>'
      : '');
  secEl.appendChild(head);

  const setStatus = createSectionStatusHelper(head.querySelector('[data-status]'));
  const lnkEl = head.querySelector('[data-sec-link]');
  if (lnkEl && spec.sectionLink) {
    lnkEl.onclick = (ev) => {
      ev.preventDefault();
      if (window.omni && typeof window.omni.navigate === 'function') {
        window.omni.navigate(spec.sectionLink.route, spec.sectionLink.params || {});
      }
    };
  }

  const rowMap = new Map();
  const syncConditions = () => {
    rowMap.forEach(({ el, row }) => {
      const vis = evalSettingConditions(row.visibleWhen, values);
      el.style.display = vis ? '' : 'none';
      const dis = row.disabledWhen ? evalSettingConditions(row.disabledWhen, values) : false;
      el.classList.toggle('is-disabled', dis);
      el.querySelectorAll('input, select, button').forEach((ctrl) => {
        if (!ctrl.dataset.busy) ctrl.disabled = dis;
      });
    });
  };

  const persistRow = async (row, nextVal, prevVal, rollback) => {
    values[row.id] = nextVal;
    syncConditions();
    setStatus(t('ui_191'), 'muted', false);
    try {
      if (opts && typeof opts.onSave === 'function' && !row.action) {
        await opts.onSave(row, nextVal, values);
      } else {
        const dynAct = String(row.action || spec.saveAction || '');
        if (!dynAct) throw new Error(t('ui_192'));
        const paramKey = row.valueParam || row.id;
        const inp = Object.assign({}, row.input || spec.saveInput || {});
        inp[paramKey] = nextVal;
        await window.omni.action(dynAct, inp);
      }
      setStatus(t('ui_193'), 'ok', true);
      if (row.reloadSource && opts && typeof opts.onReloadSource === 'function') {
        await opts.onReloadSource();
      }
    } catch (e) {
      values[row.id] = prevVal;
      rollback();
      syncConditions();
      setStatus('❌ ' + (e && e.message ? e.message : String(e)), 'err', false);
    }
  };

  const formatRowEquiv = (eq, rawVal) => {
    if (!eq || typeof eq !== 'object') return '';
    const n = Number(rawVal);
    if (!Number.isFinite(n) || n <= 0) return eq.zeroLabel ? String(eq.zeroLabel) : '';
    const items = Array.isArray(eq.items) ? eq.items : [];
    const parts = items
      .filter((it) => it && typeof it.rate === 'number' && it.rate > 0)
      .map((it) => (it.label + ' ~' + Math.round(n * it.rate) + ' ' + (it.unit || '')).trim());
    return parts.length ? (eq.prefix ? String(eq.prefix) : '') + parts.join(' · ') : '';
  };

  const makeRow = (row) => {
    const el = document.createElement('div');
    el.className = 'set-row';
    const eqInit = row.equivalents ? formatRowEquiv(row.equivalents, row.value) : '';
    const infoHtml = '<div class="set-info"><div class="set-label">' + esc(row.label) + '</div>' +
      (row.description ? '<div class="set-desc">' + esc(row.description) + '</div>' : '') +
      (row.equivalents ? '<div class="set-equiv" data-equiv' + (eqInit ? '' : ' style="display:none;"') + '>' + esc(eqInit) + '</div>' : '') +
      (row.details ? '<details class="set-details"><summary>' + esc(row.detailsTitle || t('ui_194')) + '</summary><div>' + esc(row.details) + '</div></details>' : '') +
      '</div>';

    if (row.kind === 'toggle') {
      el.innerHTML = infoHtml + '<div class="set-ctrl"><label class="switch"><input type="checkbox" ' + (row.value ? 'checked' : '') + ' /><span class="switch-slider"></span></label></div>';
      const inp = el.querySelector('input');
      inp.onchange = () => {
        const prev = Boolean(values[row.id]);
        const next = Boolean(inp.checked);
        void persistRow(row, next, prev, () => { inp.checked = prev; });
      };
    } else if (row.kind === 'segmented' && Array.isArray(row.options)) {
      el.innerHTML = infoHtml + '<div class="set-ctrl"><div class="seg-pill">' +
        row.options.map((o) => '<button type="button" data-val="' + esc(o.value) + '" class="' + (String(o.value) === String(row.value ?? '') ? 'active' : '') + '"' + (o.disabled ? ' disabled' : '') + '>' + esc(o.label) + '</button>').join('') +
        '</div></div>';
      const btns = el.querySelectorAll('.seg-pill button');
      const setAct = (v) => btns.forEach((b) => b.classList.toggle('active', b.dataset.val === String(v ?? '')));
      btns.forEach((b) => {
        b.onclick = () => {
          const prev = values[row.id];
          const next = b.dataset.val;
          if (String(prev) === String(next)) return;
          setAct(next);
          void persistRow(row, next, prev, () => setAct(prev));
        };
      });
    } else if (row.kind === 'select' && Array.isArray(row.options)) {
      el.innerHTML = infoHtml + '<div class="set-ctrl"><select>' +
        row.options.map((o) => '<option value="' + esc(o.value) + '" ' + (String(o.value) === String(row.value ?? '') ? 'selected' : '') + (o.disabled ? ' disabled' : '') + '>' + esc(o.label) + '</option>').join('') +
        '</select></div>';
      const sel = el.querySelector('select');
      sel.onchange = () => {
        const prev = values[row.id];
        const next = sel.value;
        void persistRow(row, next, prev, () => { sel.value = String(prev ?? ''); });
      };
    } else if (row.kind === 'number') {
      const scale = Number(row.scale || 1);
      const min = Number.isFinite(Number(row.min)) ? Number(row.min) : 0;
      const max = Number.isFinite(Number(row.max)) ? Number(row.max) : 100000;
      const step = Number.isFinite(Number(row.step)) ? Number(row.step) : 1;
      const disp = Number.isFinite(Number(row.value)) ? Math.min(max, Math.max(min, Math.round((Number(row.value) / scale) * 1000) / 1000)) : min;
      const presets = Array.isArray(row.presets) ? row.presets : [];
      const presetsHtml = presets.length
        ? '<div class="preset-chips" style="justify-content:flex-end;">' +
            presets.map((p) => '<button type="button" class="preset-chip ' + (Number(p.value) === Number(disp) ? 'active' : '') + '" data-preset-val="' + esc(p.value) + '" style="padding:3px 9px;font-size:11.5px;">' + esc(p.label) + '</button>').join('') +
          '</div>'
        : '';
      el.innerHTML = infoHtml + '<div class="set-ctrl set-num-col"><div class="set-num-line"><input type="number" min="' + min + '" max="' + max + '" step="' + step + '" value="' + esc(disp) + '" />' +
        (row.unit ? '<span style="font-size:12px;color:var(--muted);min-width:24px;">' + esc(row.unit) + '</span>' : '') + '</div>' + presetsHtml + '</div>';
      const inp = el.querySelector('input');
      const eqEl = el.querySelector('[data-equiv]');
      const pBtns = el.querySelectorAll('[data-preset-val]');
      const syncHints = (v) => {
        pBtns.forEach((b) => b.classList.toggle('active', Number(b.getAttribute('data-preset-val')) === v));
        if (eqEl && row.equivalents) {
          const txt = formatRowEquiv(row.equivalents, v * scale);
          eqEl.textContent = txt;
          eqEl.style.display = txt ? '' : 'none';
        }
      };
      const commitVal = (parsed) => {
        if (!Number.isFinite(parsed)) {
          const cur = Number(values[row.id] ?? 0) / scale;
          inp.value = String(cur);
          syncHints(cur);
          return;
        }
        const clamped = Math.min(max, Math.max(min, parsed));
        inp.value = String(clamped);
        syncHints(clamped);
        const nextRaw = Math.round(clamped * scale);
        const prevRaw = values[row.id];
        if (Number(prevRaw) === nextRaw) return;
        void persistRow(row, nextRaw, prevRaw, () => {
          const prevDisp = Number(prevRaw ?? 0) / scale;
          inp.value = String(prevDisp);
          syncHints(prevDisp);
        });
      };
      inp.addEventListener('input', () => {
        const parsed = Number(inp.value);
        if (Number.isFinite(parsed)) syncHints(parsed);
      });
      inp.addEventListener('blur', () => commitVal(Number(inp.value)));
      inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); inp.blur(); } });
      pBtns.forEach((b) => { b.onclick = () => commitVal(Number(b.getAttribute('data-preset-val'))); });
    } else if (row.kind === 'duration') {
      const units = Array.isArray(row.units) && row.units.length ? row.units : ['min', 'hour', 'day'];
      const init = splitDurSec(Number(row.value) || 60, units);
      el.innerHTML = infoHtml + '<div class="set-ctrl"><input type="number" min="1" max="9999" step="any" value="' + esc(init.val) + '" style="width:80px;" />' +
        '<select style="min-width:72px;">' + units.map((u) => '<option value="' + u + '" ' + (u === init.unit ? 'selected' : '') + '>' + DUR_LABEL[u] + '</option>').join('') + '</select></div>';
      const numEl = el.querySelector('input');
      const unitEl = el.querySelector('select');
      const minSec = Number.isFinite(Number(row.min)) ? Number(row.min) : 1;
      const maxSec = Number.isFinite(Number(row.max)) ? Number(row.max) : 86400 * 30;
      const commit = () => {
        const raw = Math.round(Math.max(0.1, Number(numEl.value) || 1) * (DUR_MULT[unitEl.value] || 60));
        const clamped = Math.min(maxSec, Math.max(minSec, raw));
        const prev = Number(values[row.id]);
        if (prev === clamped) return;
        const np = splitDurSec(clamped, units);
        numEl.value = String(np.val);
        unitEl.value = np.unit;
        void persistRow(row, clamped, prev, () => {
          const pp = splitDurSec(prev, units);
          numEl.value = String(pp.val);
          unitEl.value = pp.unit;
        });
      };
      numEl.addEventListener('blur', commit);
      numEl.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); numEl.blur(); } });
      unitEl.addEventListener('change', commit);
    } else if (row.kind === 'text') {
      el.innerHTML = infoHtml + '<div class="set-ctrl"><input type="text" placeholder="' + esc(row.placeholder || '') + '" value="' + esc(row.value ?? '') + '" /></div>';
      const inp = el.querySelector('input');
      const commit = () => {
        const next = inp.value.trim();
        const prev = String(values[row.id] ?? '');
        if (next === prev) return;
        void persistRow(row, next, prev, () => { inp.value = prev; });
      };
      inp.addEventListener('blur', commit);
      inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); inp.blur(); } });
    } else if (row.kind === 'action' && (row.action || row.modal || row.navigate)) {
      const toneCls = row.tone === 'primary' ? 'btn-primary' : (row.tone === 'danger' ? 'btn-danger' : '');
      el.innerHTML = infoHtml + '<div class="set-ctrl"><button type="button" class="btn btn-sm ' + toneCls + '">' + esc(loc(row.buttonLabel || row.label)) + '</button></div>';
      const btn = el.querySelector('button');
      if ((row.navigate || row.modal) && !row.action) {
        btn.onclick = async () => {
          await window.omni.runAction(row, { button: btn });
          if (row.reloadSource && opts && typeof opts.onReloadSource === 'function') await opts.onReloadSource();
        };
        rowMap.set(row.id, { el, row });
        return el;
      }
      btn.onclick = async () => {
        const orig = btn.textContent;
        btn.dataset.busy = '1';
        setStatus(t('ui_195'), 'muted', false);
        try {
          await window.omni.runAction(Object.assign({}, row, { pendingLabel: row.pendingLabel || t('ui_195') }), { button: btn });
          setStatus(t('ui_196'), 'ok', true);
          if (row.reloadSource && opts && typeof opts.onReloadSource === 'function') {
            delete btn.dataset.busy;
            await opts.onReloadSource();
          } else {
            btn.disabled = true;
            btn.textContent = t('ui_148');
            setTimeout(() => { btn.textContent = orig; btn.disabled = false; delete btn.dataset.busy; }, 1200);
          }
        } catch (e) {
          delete btn.dataset.busy;
          setStatus('❌ ' + (e && e.message ? e.message : String(e)), 'err', false);
        }
      };
    } else {
      const toneMap = { ok: 'color:var(--ok);background:var(--ok-soft);', warn: 'color:var(--warn);background:var(--warn-soft);', danger: 'color:var(--danger);background:var(--danger-soft);' };
      const st = toneMap[row.tone] || 'color:var(--text-2);background:var(--surface-2);';
      el.innerHTML = infoHtml + '<div class="set-ctrl"><span style="font-size:12px;padding:3px 9px;border-radius:999px;font-weight:500;' + st + '">' + esc(row.badge || row.value || '—') + '</span></div>';
    }

    rowMap.set(row.id, { el, row });
    return el;
  };

  const group = document.createElement('div');
  group.className = 'set-group';
  const primary = rows.filter((r) => !r.advanced);
  const advanced = rows.filter((r) => r.advanced);
  primary.forEach((r) => group.appendChild(makeRow(r)));
  if (advanced.length) {
    const det = document.createElement('details');
    det.className = 'set-adv';
    det.innerHTML = t('ui_197') + advanced.length + t('ui_198');
    const ab = document.createElement('div');
    ab.className = 'set-adv-body';
    advanced.forEach((r) => ab.appendChild(makeRow(r)));
    det.appendChild(ab);
    group.appendChild(det);
  }
  secEl.appendChild(group);
  syncConditions();
  return secEl;
}

async function renderSettingsTab(body, s) {
  const cfgObj = (s.config_json && typeof s.config_json === 'object' && !Array.isArray(s.config_json)) ? s.config_json : {};
  const caps = (s.capabilities && typeof s.capabilities === 'object') ? s.capabilities : {};
  const schemaFields = Array.isArray(s.settingsSchema) ? s.settingsSchema : [];
  const siteConnections = Array.isArray(s.site_connections) ? s.site_connections : [];
  const browserProviders = Array.isArray(s.browser_providers) ? s.browser_providers : [];

  const isPush = s.delivery_mode === 'push' || s.type === 'push';
  const isStream = s.delivery_mode === 'stream';
  const isPoll = !isPush && !isStream;

  const browserCap = caps.browser || (s.browser_provider ? 'required' : 'none');
  const showAuthSection = s.allow_anonymous === false || s.auth_mode !== 'anonymous' || Boolean(s.auth_site_key);
  const showBrowserRow = !isPush && browserCap !== 'none';
  const showProxyRow = !isPush;

  // Query cross-module ingest.source_settings & universal platform.object_settings extension blocks in parallel
  let extSettingContribs = [];
  if (window.omni && typeof window.omni.extensionBlocks === 'function') {
    const srcName = String(s.name || s.source_id || 'source').trim();
    const [domainExtRes, universalExtRes] = await Promise.all([
      window.omni.extensionBlocks('ingest.source_settings', {
        sourceId: s.source_id,
        source: { source_id: s.source_id, name: s.name, type: s.type, enabled: s.enabled, delivery_mode: s.delivery_mode, consecutive_failures: s.consecutive_failures, last_error: s.last_error || '' },
      }).catch(() => ({ items: [] })),
      window.omni.extensionBlocks('platform.object_settings', {
        consumerKey: 'ingest:' + s.source_id,
        assistant: {
          id: 'ingest_tune_source',
          sectionTitle: t('aiTuneSectionTitle'),
          slot: 'assistant',
          order: 80,
          label: t('aiTuneLabel'),
          description: t('aiTuneDesc'),
          buttonLabel: t('aiTuneBtn'),
          prompt:
            'First read skill ingest/source-authoring and call ingest.sources_get for source "' +
            srcName +
            '" (sourceId=' +
            s.source_id +
            '), then help me safely adjust its URL, scope, or parsing rules and verify in sandbox.',
        },
      }).catch(() => ({ items: [] })),
    ]);
    const listA = Array.isArray(domainExtRes && domainExtRes.items) ? domainExtRes.items : (Array.isArray(domainExtRes) ? domainExtRes : []);
    const listB = Array.isArray(universalExtRes && universalExtRes.items) ? universalExtRes.items : (Array.isArray(universalExtRes) ? universalExtRes : []);
    extSettingContribs = listA.concat(listB);
  }

  const patchSource = async (patch, setStatus, opts) => {
    setStatus(t('ui_191'), 'muted', false);
    try {
      await window.omni.action('ingest.sources_save', Object.assign({ sourceId: s.source_id }, patch));
      Object.assign(s, opts && opts.localSync ? opts.localSync : {});
      setStatus(t('ui_193'), 'ok', true);
      if (opts && opts.refreshShell) {
        const fresh = await window.omni.action('ingest.sources_get', { sourceId: s.source_id }).catch(() => null);
        if (fresh && fresh.output) {
          setSelectedSource(fresh.output);
          s = getSelectedSource();
          renderRightShell();
        }
        loadSources().catch(() => {});
        loadSummaryAndGroups().catch(() => {});
      }
    } catch (e) {
      setStatus('❌ ' + (e && e.message ? e.message : String(e)), 'err', false);
      throw e;
    }
  };

  const reloadCurrentSource = async () => {
    await selectSource(s.source_id);
    await Promise.all([loadSources(), loadSummaryAndGroups()]);
  };

  const slottedSections = [];
  const pushSlotted = (slot, order, el) => {
    if (!el) return;
    const slotIdx = SETTINGS_SLOT_ORDER.indexOf(slot);
    slottedSections.push({ slotRank: slotIdx >= 0 ? slotIdx : 99, order: Number(order ?? 50), el });
  };

  // ---- Slot 1: general (基本信息) ----
  {
    const el = document.createElement('div');
    el.innerHTML =
      t('ui_199') +
      '<div class="set-group">' +
        t('ui_200') +
          '<div class="set-ctrl"><input type="text" id="c-name" value="' + esc(s.name) + '" /></div></div>' +
        t('ui_201') +
          t('ui_202') + esc(s.description || '') + '" /></div></div>' +
        '<div class="set-readonly-foot">' +
          t('ui_203') + esc(deliveryLabelZh(s)) + '</strong></span>' +
          (s.url ? t('ui_204') + esc(s.url) + '" target="_blank" rel="noopener noreferrer">' + esc(s.url) + ' ↗</a></span>' : '') +
        '</div>' +
      '</div>';
    const setSt = createSectionStatusHelper(el.querySelector('[data-st]'));
    const nameInp = el.querySelector('#c-name');
    const descInp = el.querySelector('#c-desc');
    let savedName = s.name || '';
    let savedDesc = s.description || '';
    const commitName = async () => {
      const next = nameInp.value.trim();
      if (!next) { nameInp.value = savedName; return; }
      if (next === savedName) return;
      const prev = savedName;
      savedName = next;
      try { await patchSource({ name: next }, setSt, { refreshShell: true }); }
      catch { savedName = prev; nameInp.value = prev; }
    };
    const commitDesc = async () => {
      const next = descInp.value.trim();
      if (next === savedDesc) return;
      const prev = savedDesc;
      savedDesc = next;
      try { await patchSource({ description: next }, setSt, { localSync: { description: next } }); }
      catch { savedDesc = prev; descInp.value = prev; }
    };
    nameInp.addEventListener('blur', commitName);
    nameInp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); nameInp.blur(); } });
    descInp.addEventListener('blur', commitDesc);
    descInp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); descInp.blur(); } });
    pushSlotted('general', 10, el);
  }

  // ---- Slot 2: schedule (更新频率 / 推送接入) ----
  if (isPoll) {
    const isAdaptive = s.adaptive_interval !== false;
    const fixedParts = splitSecondsToUnit(s.interval_seconds || 3600);
    const curMinSec = Number(cfgObj.minIntervalSeconds || 0);
    const curMaxSec = Number(cfgObj.maxIntervalSeconds || 0);
    const hasCustomBounds = curMinSec > 0 || curMaxSec > 0;
    const fixedPresets = [
      [300, t('ui_205')], [900, t('ui_206')], [1800, t('ui_207')],
      [3600, t('ui_208')], [10800, t('ui_209')], [21600, t('ui_210')], [43200, t('ui_211')], [86400, t('ui_212')],
    ];
    const minOpts = [[0, t('ui_213')], [60, t('ui_214')], [300, t('ui_205')], [900, t('ui_206')], [1800, t('ui_207')], [3600, t('ui_208')], [7200, t('ui_215')]];
    const maxOpts = [[0, t('ui_213')], [1800, t('ui_207')], [3600, t('ui_208')], [10800, t('ui_209')], [21600, t('ui_210')], [43200, t('ui_211')], [86400, t('ui_212')], [259200, t('ui_216')]];
    if (curMinSec > 0 && !minOpts.some((x) => x[0] === curMinSec)) minOpts.push([curMinSec, fmtDurZh(curMinSec)]);
    if (curMaxSec > 0 && !maxOpts.some((x) => x[0] === curMaxSec)) maxOpts.push([curMaxSec, fmtDurZh(curMaxSec)]);

    const el = document.createElement('div');
    el.innerHTML =
      t('ui_217') +
      '<div class="set-group">' +
        '<div class="set-row">' +
          t('ui_218') +
          '<div class="set-ctrl"><div class="seg-pill" id="freq-mode-seg">' +
            '<button type="button" data-adaptive="true" class="' + (isAdaptive ? 'active' : '') + t('ui_219') +
            '<button type="button" data-adaptive="false" class="' + (!isAdaptive ? 'active' : '') + t('ui_220') +
          '</div></div>' +
        '</div>' +
        '<div class="set-sub" id="panel-adaptive" style="display:' + (isAdaptive ? 'block' : 'none') + ';">' +
          t('ui_221') + esc(fmtDurZh(s.interval_seconds || 3600)) + t('ui_222') +
          '<details class="adv-disclosure"' + (hasCustomBounds ? ' open' : '') + '>' +
            t('ui_223') +
            '<div class="adv-disclosure-grid">' +
              t('ui_224') + minOpts.map(([v, l]) => '<option value="' + v + '" ' + (curMinSec === v ? 'selected' : '') + '>' + esc(l) + '</option>').join('') + '</select></div>' +
              t('ui_225') + maxOpts.map(([v, l]) => '<option value="' + v + '" ' + (curMaxSec === v ? 'selected' : '') + '>' + esc(l) + '</option>').join('') + '</select></div>' +
            '</div>' +
          '</details>' +
        '</div>' +
        '<div class="set-sub" id="panel-fixed" style="display:' + (!isAdaptive ? 'block' : 'none') + ';">' +
          '<div class="preset-chips" id="fixed-presets">' +
            fixedPresets.map(([sec, lbl]) => '<button type="button" class="preset-chip ' + (Number(s.interval_seconds) === sec ? 'active' : '') + '" data-sec="' + sec + '">' + esc(lbl) + '</button>').join('') +
          '</div>' +
          t('ui_226') +
            '<input type="number" id="c-fixed-val" min="1" max="365" value="' + esc(fixedParts.val) + '" />' +
            '<select id="c-fixed-unit">' +
              '<option value="min" ' + (fixedParts.unit === 'min' ? 'selected' : '') + t('ui_227') +
              '<option value="hour" ' + (fixedParts.unit === 'hour' ? 'selected' : '') + t('ui_228') +
              '<option value="day" ' + (fixedParts.unit === 'day' ? 'selected' : '') + t('ui_229') +
            '</select>' +
            t('ui_230') +
        '</div>' +
      '</div>';

    const setSt = createSectionStatusHelper(el.querySelector('[data-st]'));
    let stateAdaptive = isAdaptive;
    el.querySelector('#lnk-global-sched').onclick = (ev) => {
      ev.preventDefault();
      if (window.omni && typeof window.omni.navigate === 'function') window.omni.navigate('settings', { tab: 'ingest' });
    };
    const freqBtns = el.querySelectorAll('#freq-mode-seg button');
    const syncAdaptiveUI = (val) => {
      freqBtns.forEach((b) => b.classList.toggle('active', (b.dataset.adaptive === 'true') === val));
      el.querySelector('#panel-adaptive').style.display = val ? 'block' : 'none';
      el.querySelector('#panel-fixed').style.display = val ? 'none' : 'block';
    };
    freqBtns.forEach((btn) => {
      btn.onclick = async () => {
        const next = btn.dataset.adaptive === 'true';
        if (next === stateAdaptive) return;
        const prev = stateAdaptive;
        stateAdaptive = next;
        syncAdaptiveUI(next);
        try { await patchSource({ adaptiveInterval: next }, setSt, { refreshShell: true }); }
        catch { stateAdaptive = prev; syncAdaptiveUI(prev); }
      };
    });
    const minSel = el.querySelector('#c-min-iv');
    const maxSel = el.querySelector('#c-max-iv');
    let prevMin = curMinSec, prevMax = curMaxSec;
    minSel.onchange = async () => {
      const next = Number(minSel.value || 0);
      try { await patchSource({ adaptiveMinSeconds: next > 0 ? next : null }, setSt, { refreshShell: true }); prevMin = next; }
      catch { minSel.value = String(prevMin); }
    };
    maxSel.onchange = async () => {
      const next = Number(maxSel.value || 0);
      try { await patchSource({ adaptiveMaxSeconds: next > 0 ? next : null }, setSt, { refreshShell: true }); prevMax = next; }
      catch { maxSel.value = String(prevMax); }
    };
    const fixedValEl = el.querySelector('#c-fixed-val');
    const fixedUnitEl = el.querySelector('#c-fixed-unit');
    let savedFixedSec = Number(s.interval_seconds || 3600);
    const syncPresetHighlight = (sec) => {
      el.querySelectorAll('#fixed-presets .preset-chip').forEach((ch) => ch.classList.toggle('active', Number(ch.dataset.sec) === sec));
    };
    const commitFixedSec = async (sec) => {
      const clamped = Math.max(60, Math.round(sec));
      if (clamped === savedFixedSec && !stateAdaptive) return;
      const prev = savedFixedSec;
      savedFixedSec = clamped;
      syncPresetHighlight(clamped);
      try { await patchSource({ adaptiveInterval: false, intervalSeconds: clamped }, setSt, { refreshShell: true }); }
      catch { savedFixedSec = prev; const p = splitSecondsToUnit(prev); fixedValEl.value = String(p.val); fixedUnitEl.value = p.unit; syncPresetHighlight(prev); }
    };
    el.querySelectorAll('#fixed-presets .preset-chip').forEach((ch) => {
      ch.onclick = () => {
        const sec = Number(ch.dataset.sec);
        const parts = splitSecondsToUnit(sec);
        fixedValEl.value = String(parts.val);
        fixedUnitEl.value = parts.unit;
        void commitFixedSec(sec);
      };
    });
    fixedValEl.addEventListener('blur', () => { void commitFixedSec(unitToSeconds(fixedValEl.value, fixedUnitEl.value)); });
    fixedValEl.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); fixedValEl.blur(); } });
    fixedUnitEl.addEventListener('change', () => { void commitFixedSec(unitToSeconds(fixedValEl.value, fixedUnitEl.value)); });
    pushSlotted('schedule', 10, el);
  } else if (isPush) {
    const endpoint = location.origin + '/hooks/ingest/push?source=' + encodeURIComponent(s.source_id);
    const el = document.createElement('div');
    el.innerHTML =
      t('ui_231') +
      '<div class="set-group">' +
        '<div class="set-sub" style="background:var(--surface);">' +
          t('ui_232') +
          '<div class="code-copy-row"><code id="push-ep-text">' + esc(endpoint) + t('ui_233') +
          '<div style="margin-top:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">' +
            t('ui_234') +
            t('ui_235') +
          '</div>' +
          '<div id="push-tok-box" style="display:none;margin-top:8px;"></div>' +
        '</div>' +
      '</div>';
    el.querySelector('#btn-copy-ep').onclick = async () => {
      try { await navigator.clipboard.writeText(endpoint); el.querySelector('#btn-copy-ep').textContent = t('ui_236'); setTimeout(() => { if (el.querySelector('#btn-copy-ep')) el.querySelector('#btn-copy-ep').textContent = t('ui_237'); }, 1500); } catch {}
    };
    el.querySelector('#btn-push-tok').onclick = async () => {
      const r = await window.omni.action('ingest.push_token_info', { sourceId: s.source_id, rotate: true });
      const o = r.output || {};
      const tok = o.token || o.tokenPreview || '';
      const box = el.querySelector('#push-tok-box');
      box.style.display = 'block';
      box.innerHTML = '<div class="code-copy-row"><code>' + esc(tok) + t('ui_238') +
        t('ui_239');
      box.querySelector('#btn-copy-tok').onclick = async () => {
        try { await navigator.clipboard.writeText(tok); box.querySelector('#btn-copy-tok').textContent = t('ui_236'); setTimeout(() => { if (box.querySelector('#btn-copy-tok')) box.querySelector('#btn-copy-tok').textContent = t('ui_237'); }, 1500); } catch {}
      };
    };
    pushSlotted('schedule', 10, el);
  }

  // ---- Slot 3: preferences (适配器声明式偏好 — 100% Schema-Driven + Server SSOT settingsPatch!) ----
  if (schemaFields.length > 0) {
    const schemaRows = schemaFields.map((f) => {
      const hasVal = Object.prototype.hasOwnProperty.call(cfgObj, f.key);
      const scale = f.kind === 'number' ? Number(f.scale || 1) : 1;
      const curVal = hasVal
        ? cfgObj[f.key]
        : (f.defaultValue !== undefined ? (f.kind === 'number' ? Number(f.defaultValue) * scale : f.defaultValue) : undefined);
      return Object.assign({}, f, { id: f.key, value: curVal });
    });
    const prefEl = buildDeclarativeSectionDOM(
      { sectionTitle: t('ui_240'), rows: schemaRows },
      {
        onSave: async (row, nextVal) => {
          const patch = {};
          patch[row.id] = nextVal;
          await window.omni.action('ingest.sources_save', { sourceId: s.source_id, settingsPatch: patch });
          cfgObj[row.id] = nextVal;
        },
        onReloadSource: reloadCurrentSource,
      },
    );
    pushSlotted('preferences', 10, prefEl);
  }

  // ---- Slot 4: auth (登录账号) ----
  if (showAuthSection) {
    const allowAnon = s.allow_anonymous !== false;
    const curAuthMode = s.auth_mode || (allowAnon ? 'anonymous' : 'pool');
    const siteLabel = s.auth_site_name || s.auth_site_key || t('ui_241');
    const validCount = Number(s.pool_valid_count || 0);
    const totalCount = Number(s.pool_total_count || 0);
    const curConnId = String(s.auth_connection_id || '');
    let connOpts = t('ui_242') + siteConnections.map((c) => {
      const lbl = (c.identity_label || c.remark || c.connection_id.slice(0, 8)) + (c.status === 'valid' ? t('ui_243') : t('ui_244'));
      return '<option value="' + esc(c.connection_id) + '" ' + (c.connection_id === curConnId ? 'selected' : '') + '>' + esc(lbl) + '</option>';
    }).join('');
    if (curConnId && !siteConnections.some((c) => c.connection_id === curConnId)) {
      connOpts += '<option value="' + esc(curConnId) + '" selected>' + esc(curConnId) + t('ui_245');
    }

    const el = document.createElement('div');
    el.innerHTML =
      t('ui_246') + esc(siteLabel) + t('ui_247') +
      '<div class="set-group">' +
        '<div class="set-row">' +
          t('ui_248') + (allowAnon ? t('ui_249') : t('ui_250') + validCount + '/' + totalCount + t('ui_251')) + '</div></div>' +
          '<div class="set-ctrl"><div class="seg-pill" id="auth-mode-seg">' +
            (allowAnon ? '<button type="button" data-amode="anonymous" class="' + (curAuthMode === 'anonymous' ? 'active' : '') + t('ui_252') : '') +
            '<button type="button" data-amode="pool" class="' + (curAuthMode === 'pool' ? 'active' : '') + t('ui_253') +
            '<button type="button" data-amode="pinned" class="' + (curAuthMode === 'pinned' ? 'active' : '') + t('ui_254') +
          '</div></div>' +
        '</div>' +
        '<div class="set-sub" id="auth-pool-panel" style="display:' + (curAuthMode === 'pool' && validCount === 0 ? 'flex' : 'none') + ';align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">' +
          t('ui_255') + esc(siteLabel) + t('ui_256') +
          t('ui_257') +
        '</div>' +
        '<div class="set-sub" id="auth-pinned-panel" style="display:' + (curAuthMode === 'pinned' ? 'block' : 'none') + ';">' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">' +
            '<select id="c-auth-conn" style="flex:1;min-width:200px;padding:7.5px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;background:var(--surface);color:var(--text);">' + connOpts + '</select>' +
            t('ui_258') +
          '</div>' +
        '</div>' +
      '</div>';

    const setSt = createSectionStatusHelper(el.querySelector('[data-st]'));
    let stateAuthMode = curAuthMode;
    el.querySelector('#lnk-accounts-mgr').onclick = (ev) => { ev.preventDefault(); goAccounts(s.auth_site_key || ''); };
    el.querySelectorAll('.btn-inline-login').forEach((btn) => { btn.onclick = () => { void openUnifiedLoginModal(s); }; });
    const authBtns = el.querySelectorAll('#auth-mode-seg button');
    const connSel = el.querySelector('#c-auth-conn');
    const syncAuthUI = (mode) => {
      authBtns.forEach((b) => b.classList.toggle('active', b.dataset.amode === mode));
      el.querySelector('#auth-pool-panel').style.display = (mode === 'pool' && validCount === 0) ? 'flex' : 'none';
      el.querySelector('#auth-pinned-panel').style.display = mode === 'pinned' ? 'block' : 'none';
    };
    authBtns.forEach((btn) => {
      btn.onclick = async () => {
        const nextMode = btn.dataset.amode;
        if (nextMode === stateAuthMode) return;
        const prevMode = stateAuthMode;
        stateAuthMode = nextMode;
        syncAuthUI(nextMode);
        if (nextMode === 'pinned') {
          const cid = connSel.value.trim();
          if (!cid) { setSt(t('ui_259'), 'muted', false); return; }
          try { await patchSource({ authMode: 'pinned', authConnectionId: cid }, setSt, { refreshShell: true }); }
          catch { stateAuthMode = prevMode; syncAuthUI(prevMode); }
        } else if (nextMode === 'pool') {
          try { await patchSource({ authMode: 'pool', authSiteKey: s.auth_site_key || null, authConnectionId: null }, setSt, { refreshShell: true }); }
          catch { stateAuthMode = prevMode; syncAuthUI(prevMode); }
        } else {
          try { await patchSource({ authMode: 'anonymous', authConnectionId: null }, setSt, { refreshShell: true }); }
          catch { stateAuthMode = prevMode; syncAuthUI(prevMode); }
        }
      };
    });
    let prevConn = curConnId;
    connSel.onchange = async () => {
      const cid = connSel.value.trim();
      if (!cid) return;
      try { await patchSource({ authMode: 'pinned', authConnectionId: cid }, setSt, { refreshShell: true }); prevConn = cid; }
      catch { connSel.value = prevConn; }
    };
    pushSlotted('auth', 10, el);
  }

  // ---- Slot 5: network (网络、动态浏览器引擎与数据保留) ----
  {
    const retMode = s.retention_days === null || s.retention_days === undefined ? 'default' : (Number(s.retention_days) === 0 ? 'forever' : 'days');
    const retDaysVal = retMode === 'days' ? Number(s.retention_days) : 30;
    const retPresets = [7, 30, 90, 365];

    // Dynamic browser engine options from browser.list_providers() (ZERO hardcoded engine list)
    const dynamicBrowserOpts =
      (browserCap === 'optional' ? '<option value="" ' + (!s.browser_provider ? 'selected' : '') + t('ui_260') : '') +
      browserProviders.map((p) => {
        const suffix = p.available ? (p.description ? '（' + p.description.split('，')[0] + '）' : '') : t('ui_261');
        return '<option value="' + esc(p.id) + '" ' + (s.browser_provider === p.id ? 'selected' : '') + '>' + esc(p.label + suffix) + '</option>';
      }).join('') +
      (s.browser_provider && !browserProviders.some((p) => p.id === s.browser_provider)
        ? '<option value="' + esc(s.browser_provider) + '" selected>' + esc(s.browser_provider) + '</option>'
        : '');

    const el = document.createElement('div');
    el.innerHTML =
      '<div class="set-sec-head"><div class="set-sec-head-left"><h3 class="set-sec-title">' + (showProxyRow ? t('ui_262') : t('ui_263')) + '</h3><span class="set-sec-status" data-st></span></div>' +
        (showBrowserRow && s.browser_settings_link && s.browser_settings_link.route ? '<a href="#" class="set-sec-link" id="lnk-browser-bench">' + esc(s.browser_settings_link.label || t('ui_264')) + '</a>' : '') +
      '</div>' +
      '<div class="set-group">' +
        (showProxyRow
          ? t('ui_265') +
              '<div class="set-ctrl"><label class="switch"><input type="checkbox" id="c-proxy" ' + (s.use_proxy ? 'checked' : '') + ' /><span class="switch-slider"></span></label></div></div>'
          : '') +
        (showBrowserRow
          ? t('ui_266') +
              (browserCap === 'required' ? t('ui_267') : t('ui_268')) +
            '</div></div>' +
              '<div class="set-ctrl"><select id="c-browser">' + dynamicBrowserOpts + '</select></div></div>'
          : '') +
        '<div class="set-row">' +
          t('ui_269') +
          '<div class="set-ctrl"><div class="seg-pill" id="ret-mode-seg">' +
            '<button type="button" data-rmode="default" class="' + (retMode === 'default' ? 'active' : '') + t('ui_270') +
            '<button type="button" data-rmode="forever" class="' + (retMode === 'forever' ? 'active' : '') + t('ui_271') +
            '<button type="button" data-rmode="days" class="' + (retMode === 'days' ? 'active' : '') + t('ui_272') +
          '</div></div>' +
        '</div>' +
        '<div class="set-sub" id="ret-days-panel" style="display:' + (retMode === 'days' ? 'block' : 'none') + ';">' +
          '<div class="preset-chips" id="ret-presets">' +
            retPresets.map((d) => '<button type="button" class="preset-chip ' + (retDaysVal === d ? 'active' : '') + '" data-days="' + d + '">' + d + t('ui_273')).join('') +
          '</div>' +
          t('ui_274') +
            '<input type="number" id="c-ret-days" min="1" max="3650" value="' + esc(retDaysVal) + '" />' +
            t('ui_275') +
        '</div>' +
      '</div>';

    const setSt = createSectionStatusHelper(el.querySelector('[data-st]'));
    if (showProxyRow) {
      const px = el.querySelector('#c-proxy');
      px.onchange = async () => {
        const next = Boolean(px.checked);
        try { await patchSource({ useProxy: next }, setSt, { localSync: { use_proxy: next } }); }
        catch { px.checked = !next; }
      };
    }
    if (showBrowserRow) {
      const brSel = el.querySelector('#c-browser');
      let prevBr = s.browser_provider || '';
      brSel.onchange = async () => {
        const next = brSel.value || '';
        try { await patchSource({ browserProvider: next }, setSt, { localSync: { browser_provider: next || null } }); prevBr = next; }
        catch { brSel.value = prevBr; }
      };
      const benchLnk = el.querySelector('#lnk-browser-bench');
      if (benchLnk && s.browser_settings_link && s.browser_settings_link.route) {
        benchLnk.onclick = (ev) => {
          ev.preventDefault();
          if (window.omni && typeof window.omni.navigate === 'function') window.omni.navigate(s.browser_settings_link.route, s.browser_settings_link.params || {});
        };
      }
    }
    let stateRetMode = retMode;
    let savedRetDays = retDaysVal;
    const retBtns = el.querySelectorAll('#ret-mode-seg button');
    const retDaysPanel = el.querySelector('#ret-days-panel');
    const retDaysInp = el.querySelector('#c-ret-days');
    const syncRetUI = (mode, days) => {
      retBtns.forEach((b) => b.classList.toggle('active', b.dataset.rmode === mode));
      retDaysPanel.style.display = mode === 'days' ? 'block' : 'none';
      el.querySelectorAll('#ret-presets .preset-chip').forEach((ch) => ch.classList.toggle('active', Number(ch.dataset.days) === days));
    };
    retBtns.forEach((btn) => {
      btn.onclick = async () => {
        const nextMode = btn.dataset.rmode;
        if (nextMode === stateRetMode) return;
        const prevMode = stateRetMode;
        stateRetMode = nextMode;
        syncRetUI(nextMode, savedRetDays);
        const val = nextMode === 'default' ? null : (nextMode === 'forever' ? 0 : Math.max(1, Math.min(3650, Math.round(Number(retDaysInp.value) || 30))));
        try { await patchSource({ retentionDays: val }, setSt, { localSync: { retention_days: val } }); }
        catch { stateRetMode = prevMode; syncRetUI(prevMode, savedRetDays); }
      };
    });
    const commitRetDays = async (days) => {
      const clamped = Math.max(1, Math.min(3650, Math.round(Number(days) || 30)));
      retDaysInp.value = String(clamped);
      if (clamped === savedRetDays && stateRetMode === 'days') return;
      const prev = savedRetDays;
      savedRetDays = clamped;
      syncRetUI('days', clamped);
      try { await patchSource({ retentionDays: clamped }, setSt, { localSync: { retention_days: clamped } }); }
      catch { savedRetDays = prev; retDaysInp.value = String(prev); syncRetUI('days', prev); }
    };
    el.querySelectorAll('#ret-presets .preset-chip').forEach((ch) => {
      ch.onclick = () => { void commitRetDays(Number(ch.dataset.days)); };
    });
    retDaysInp.addEventListener('blur', () => { void commitRetDays(retDaysInp.value); });
    retDaysInp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); retDaysInp.blur(); } });
    pushSlotted('network', 10, el);
  }

  // ---- Cross-Module Extension Sections (ingest.source_settings, placed by semantic slot + order) ----
  for (const c of extSettingContribs) {
    const blk = c && c.blocks && typeof c.blocks === 'object' ? c.blocks : null;
    if (!blk) continue;
    const list = Array.isArray(blk.sections) ? blk.sections : (Array.isArray(blk.rows) && blk.rows.length ? [blk] : []);
    for (const secSpec of list) {
      if (!secSpec || !Array.isArray(secSpec.rows) || !secSpec.rows.length) continue;
      const secDom = buildDeclarativeSectionDOM(secSpec, { onReloadSource: reloadCurrentSource });
      pushSlotted(secSpec.slot || 'reliability', secSpec.order ?? 50, secDom);
    }
  }

  slottedSections.sort((a, b) => a.slotRank - b.slotRank || a.order - b.order);
  const wrap = document.createElement('div');
  wrap.className = 'set-wrap';
  slottedSections.forEach((item) => wrap.appendChild(item.el));

  // ---- Danger Zone ----
  const footer = document.createElement('div');
  footer.innerHTML =
    t('ui_276') +
    '<div class="set-group danger-group">' +
      t('ui_277') +
        t('ui_278') +
    '</div>';
  footer.querySelector('#btn-delete-source-cfg').onclick = () => { void openDeleteSourceModal(s); };
  wrap.appendChild(footer);

  const outer = document.createElement('div');
  outer.className = 'detail-stream-inner';
  outer.appendChild(wrap);
  body.replaceChildren(outer);
}

  return {
    buildDeclarativeSectionDOM,
    renderSettingsTab,
  };
}
