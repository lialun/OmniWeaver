import { openHostModal, type ApiClient, type ModalOpenSpec } from './bridge';
import { t } from './locale';

export type SettingCondition = {
  field: string;
  equals?: unknown;
  notEquals?: unknown;
  in?: unknown[];
};

export type SettingOption = {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
};

export type SettingPreset = {
  value: number | string;
  label: string;
};

export type SettingEquivalents = {
  zeroLabel?: string;
  prefix?: string;
  items: Array<{ label: string; rate: number; unit?: string }>;
};

export type DeclarativeSettingRow = {
  id: string;
  kind: 'toggle' | 'segmented' | 'select' | 'number' | 'duration' | 'text' | 'secret' | 'info' | 'action';
  label: string;
  description?: string;
  detailsTitle?: string;
  details?: string;
  value?: unknown;
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number;
  scale?: number;
  unit?: string;
  units?: Array<'sec' | 'min' | 'hour' | 'day'>;
  presets?: SettingPreset[];
  equivalents?: SettingEquivalents;
  options?: SettingOption[];
  badge?: string;
  tone?: 'default' | 'ok' | 'warn' | 'danger' | 'primary';
  buttonLabel?: string;
  pendingLabel?: string;
  confirmAction?: string;
  confirmLabel?: string;
  action?: string;
  modal?: ModalOpenSpec;
  navigate?: { route: string; params?: Record<string, unknown> };
  input?: Record<string, unknown>;
  valueParam?: string;
  reloadSection?: boolean;
  visibleWhen?: SettingCondition | SettingCondition[];
  disabledWhen?: SettingCondition | SettingCondition[];
  advanced?: boolean;
};

export type DeclarativeSettingTable = {
  title?: string;
  description?: string;
  columns: Array<{ key: string; label: string }>;
  rows: Array<{
    cells: Record<
      string,
      string | number | { badge: string; tone?: 'default' | 'ok' | 'warn' | 'danger'; title?: string }
    >;
    rowAction?: { label: string; action: string; input: Record<string, unknown> };
  }>;
  emptyText?: string;
};

export type DeclarativeSettingsSection = {
  id?: string;
  sectionTitle: string;
  sectionDescription?: string;
  sectionLink?: { label: string; route: string; params?: Record<string, unknown> };
  order?: number;
  saveAction?: string;
  saveInput?: Record<string, unknown>;
  saveMode?: 'patch' | 'full';
  refreshable?: boolean;
  rows: DeclarativeSettingRow[];
  kpis?: Array<{ label: string; value: string | number; tone?: 'default' | 'ok' | 'warn' | 'danger' }>;
  tables?: DeclarativeSettingTable[];
  footerNote?: string;
};

function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatEquivalents(eq: SettingEquivalents | undefined, rawVal: unknown): string {
  if (!eq) return '';
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n <= 0) {
    return eq.zeroLabel ? String(eq.zeroLabel) : '';
  }
  const items = Array.isArray(eq.items) ? eq.items : [];
  const parts = items
    .filter((it) => it && typeof it.rate === 'number' && it.rate > 0)
    .map((it) => `${it.label} ~${Math.round(n * it.rate)} ${it.unit || ''}`.trim());
  if (!parts.length) return '';
  return (eq.prefix ? String(eq.prefix) : '') + parts.join(' · ');
}

function evalSingleCondition(cond: SettingCondition, values: Record<string, unknown>): boolean {
  const cur = values[cond.field];
  if ('equals' in cond && cond.equals !== undefined) {
    if (cur !== cond.equals && String(cur) !== String(cond.equals)) return false;
  }
  if ('notEquals' in cond && cond.notEquals !== undefined) {
    if (cur === cond.notEquals || String(cur) === String(cond.notEquals)) return false;
  }
  if (Array.isArray(cond.in)) {
    if (!cond.in.some((v) => v === cur || String(v) === String(cur))) return false;
  }
  return true;
}

export function evalConditions(
  cond: SettingCondition | SettingCondition[] | undefined,
  values: Record<string, unknown>,
): boolean {
  if (!cond) return true;
  const list = Array.isArray(cond) ? cond : [cond];
  return list.every((c) => evalSingleCondition(c, values));
}

type DurationUnit = 'sec' | 'min' | 'hour' | 'day';
const UNIT_SECONDS: Record<DurationUnit, number> = { sec: 1, min: 60, hour: 3600, day: 86400 };
const getUnitLabel = (u: DurationUnit) => t(`unit.${u}`);

function splitSeconds(sec: number, allowed: DurationUnit[]): { val: number; unit: DurationUnit } {
  const s = Math.max(1, Math.round(sec || 60));
  const ordered: DurationUnit[] = (['day', 'hour', 'min', 'sec'] as DurationUnit[]).filter((u) => allowed.includes(u));
  for (const u of ordered) {
    const mult = UNIT_SECONDS[u];
    if (s >= mult && s % mult === 0) return { val: s / mult, unit: u };
  }
  for (const u of ordered) {
    const mult = UNIT_SECONDS[u];
    if (s >= mult) return { val: Math.max(1, Math.round((s / mult) * 10) / 10), unit: u };
  }
  const fallback = ordered[ordered.length - 1] || 'sec';
  return { val: Math.max(1, Math.round(s / UNIT_SECONDS[fallback])), unit: fallback };
}

async function callAppAction(
  api: ApiClient,
  actionRef: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const dot = actionRef.indexOf('.');
  if (dot <= 0) throw new Error(t('bridge.invalidActionId', { id: actionRef }));
  const appId = actionRef.slice(0, dot);
  const actName = actionRef.slice(dot + 1);
  const res = await api<{ output?: Record<string, unknown> }>(
    `/actions/${encodeURIComponent(appId)}/${encodeURIComponent(actName)}`,
    'POST',
    { input },
  );
  return (res.output ?? res ?? {}) as Record<string, unknown>;
}

export async function fetchDeclarativeSettingsSections(
  api: ApiClient,
  actionRef: string,
): Promise<DeclarativeSettingsSection[]> {
  const out = await callAppAction(api, actionRef, {});
  if (Array.isArray(out.sections)) return out.sections as DeclarativeSettingsSection[];
  if (typeof out.sectionTitle === 'string' && Array.isArray(out.rows)) {
    return [out as unknown as DeclarativeSettingsSection];
  }
  return [];
}

export function renderDeclarativeSettingsGroup(
  container: HTMLElement,
  sections: DeclarativeSettingsSection[],
  options: {
    api: ApiClient;
    onNavigate?: (route: string, params?: Record<string, unknown>) => void;
    onReloadAll?: () => Promise<void>;
    onCustomSave?: (section: DeclarativeSettingsSection, row: DeclarativeSettingRow, nextValue: unknown, values: Record<string, unknown>) => Promise<void>;
  },
): void {
  const wrap = document.createElement('div');
  wrap.className = 'oset-wrap';

  for (const section of sections) {
    const secEl = document.createElement('section');
    secEl.className = 'oset-section';

    // Track live values for condition evaluation & saveMode='full'
    const values: Record<string, unknown> = {};
    for (const r of section.rows || []) {
      if (r.kind !== 'info' && r.kind !== 'action') {
        values[r.id] = r.value;
      }
    }

    const head = document.createElement('div');
    head.className = 'oset-head';
    head.innerHTML = `
      <div class="oset-head-left">
        <h3 class="oset-title">${esc(section.sectionTitle)}</h3>
        <span class="oset-status" data-status></span>
      </div>
      <div class="oset-head-right">
        ${section.refreshable ? `<button type="button" class="oset-link-btn" data-refresh>↻ ${esc(t('common.refresh'))}</button>` : ''}
        ${section.sectionLink ? `<button type="button" class="oset-link-btn" data-sec-link>${esc(section.sectionLink.label)}</button>` : ''}
      </div>
    `;
    secEl.appendChild(head);

    if (section.sectionDescription) {
      const desc = document.createElement('p');
      desc.className = 'oset-sec-desc';
      desc.textContent = section.sectionDescription;
      secEl.appendChild(desc);
    }

    const statusEl = head.querySelector<HTMLElement>('[data-status]')!;
    let statusTimer: number | null = null;
    const setStatus = (text: string, tone: 'muted' | 'ok' | 'err' = 'muted', autoFade = false) => {
      if (statusTimer) {
        window.clearTimeout(statusTimer);
        statusTimer = null;
      }
      statusEl.textContent = text;
      statusEl.className = `oset-status ${tone}`;
      if (autoFade) {
        statusTimer = window.setTimeout(() => {
          statusEl.textContent = '';
          statusEl.className = 'oset-status';
        }, 1800);
      }
    };

    head.querySelector<HTMLButtonElement>('[data-sec-link]')?.addEventListener('click', () => {
      if (section.sectionLink && options.onNavigate) {
        options.onNavigate(section.sectionLink.route, section.sectionLink.params || {});
      }
    });
    head.querySelector<HTMLButtonElement>('[data-refresh]')?.addEventListener('click', async () => {
      if (!options.onReloadAll) return;
      setStatus(t('common.loading'), 'muted');
      try {
        await options.onReloadAll();
      } catch (e) {
        setStatus(`❌ ${e instanceof Error ? e.message : String(e)}`, 'err');
      }
    });

    const rowEls = new Map<string, { el: HTMLElement; row: DeclarativeSettingRow }>();
    const syncConditions = () => {
      for (const { el, row } of rowEls.values()) {
        const visible = evalConditions(row.visibleWhen, values);
        el.style.display = visible ? '' : 'none';
        const disabled = row.disabledWhen ? evalConditions(row.disabledWhen, values) : false;
        el.classList.toggle('is-disabled', disabled);
        el.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input, select, button').forEach((ctrl) => {
          if (!ctrl.dataset.busy) ctrl.disabled = disabled;
        });
      }
    };

    const persistField = async (row: DeclarativeSettingRow, nextValue: unknown, prevValue: unknown, rollback: () => void) => {
      values[row.id] = nextValue;
      syncConditions();
      setStatus(t('common.saving'), 'muted');
      try {
        if (options.onCustomSave && !row.action && !section.saveAction) {
          await options.onCustomSave(section, row, nextValue, values);
        } else {
          const act = row.action || section.saveAction;
          if (!act) throw new Error('saveAction not configured');
          const paramName = row.valueParam || row.id;
          let payload: Record<string, unknown>;
          if (row.action) {
            payload = { ...(row.input || {}), [paramName]: nextValue };
          } else if (section.saveMode === 'full') {
            payload = { ...(section.saveInput || {}) };
            for (const r of section.rows || []) {
              if (r.kind === 'info' || r.kind === 'action') continue;
              if (r.kind === 'secret' && !values[r.id]) continue;
              const k = r.valueParam || r.id;
              if (values[r.id] !== undefined) payload[k] = values[r.id];
            }
          } else {
            payload = { ...(section.saveInput || {}), [paramName]: nextValue };
          }
          await callAppAction(options.api, act, payload);
        }
        setStatus(`✓ ${t('common.saved')}`, 'ok', true);
        if (row.reloadSection && options.onReloadAll) {
          await options.onReloadAll();
        }
      } catch (e) {
        values[row.id] = prevValue;
        rollback();
        syncConditions();
        setStatus(`❌ ${e instanceof Error ? e.message : String(e)}`, 'err');
      }
    };

    const buildRowEl = (row: DeclarativeSettingRow): HTMLElement => {
      const rowEl = document.createElement('div');
      rowEl.className = 'oset-row';
      rowEl.dataset.rowId = row.id;

      const equivInit = row.equivalents ? formatEquivalents(row.equivalents, row.value) : '';
      const infoHtml = `<div class="oset-info"><div class="oset-label">${esc(row.label)}</div>${
        row.description ? `<div class="oset-desc">${esc(row.description)}</div>` : ''
      }${
        row.equivalents
          ? `<div class="oset-equiv" data-equiv${equivInit ? '' : ' style="display:none;"'}>${esc(equivInit)}</div>`
          : ''
      }${
        row.details
          ? `<details class="oset-details"><summary>${esc(row.detailsTitle || t('settings.viewRules'))}</summary><div>${esc(row.details)}</div></details>`
          : ''
      }</div>`;

      if (row.kind === 'toggle') {
        rowEl.innerHTML = `${infoHtml}<div class="oset-ctrl"><label class="oset-switch"><input type="checkbox" ${
          row.value ? 'checked' : ''
        } /><span class="oset-slider"></span></label></div>`;
        const inp = rowEl.querySelector<HTMLInputElement>('input')!;
        inp.onchange = () => {
          const prev = Boolean(values[row.id]);
          const next = Boolean(inp.checked);
          void persistField(row, next, prev, () => {
            inp.checked = prev;
          });
        };
      } else if (row.kind === 'segmented' && Array.isArray(row.options)) {
        rowEl.innerHTML = `${infoHtml}<div class="oset-ctrl"><div class="oset-seg">${row.options
          .map(
            (o) =>
              `<button type="button" data-val="${esc(o.value)}" class="${
                String(o.value) === String(row.value ?? '') ? 'active' : ''
              }" ${o.disabled ? 'disabled' : ''}>${esc(o.label)}</button>`,
          )
          .join('')}</div></div>`;
        const btns = rowEl.querySelectorAll<HTMLButtonElement>('.oset-seg button');
        const setActive = (v: unknown) => {
          btns.forEach((b) => b.classList.toggle('active', b.dataset.val === String(v ?? '')));
        };
        btns.forEach((btn) => {
          btn.onclick = () => {
            const prev = values[row.id];
            const rawVal = btn.dataset.val ?? '';
            const next = rawVal === 'true' ? true : rawVal === 'false' ? false : rawVal;
            if (String(prev) === String(next)) return;
            setActive(next);
            void persistField(row, next, prev, () => setActive(prev));
          };
        });
      } else if (row.kind === 'select' && Array.isArray(row.options)) {
        rowEl.innerHTML = `${infoHtml}<div class="oset-ctrl"><select class="oset-select">${row.options
          .map(
            (o) =>
              `<option value="${esc(o.value)}" ${String(o.value) === String(row.value ?? '') ? 'selected' : ''} ${
                o.disabled ? 'disabled' : ''
              }>${esc(o.label)}</option>`,
          )
          .join('')}</select></div>`;
        const sel = rowEl.querySelector<HTMLSelectElement>('select')!;
        sel.onchange = () => {
          const prev = values[row.id];
          const next = sel.value;
          void persistField(row, next, prev, () => {
            sel.value = String(prev ?? '');
          });
        };
      } else if (row.kind === 'number') {
        const scale = Number(row.scale || 1);
        const min = Number.isFinite(Number(row.min)) ? Number(row.min) : 0;
        const max = Number.isFinite(Number(row.max)) ? Number(row.max) : 1000000;
        const step = Number.isFinite(Number(row.step)) ? Number(row.step) : 1;
        const dispVal = Number.isFinite(Number(row.value)) ? Number(row.value) / scale : min;
        const presets = Array.isArray(row.presets) ? row.presets : [];
        const presetsHtml = presets.length
          ? `<div class="oset-presets">${presets
              .map(
                (p) =>
                  `<button type="button" class="oset-preset-btn ${
                    Number(p.value) === Number(dispVal) ? 'active' : ''
                  }" data-preset-val="${esc(p.value)}">${esc(p.label)}</button>`,
              )
              .join('')}</div>`
          : '';
        rowEl.innerHTML = `${infoHtml}<div class="oset-ctrl oset-num-col"><div class="oset-num-line"><input type="number" class="oset-num" min="${min}" max="${max}" step="${step}" value="${esc(dispVal)}" />${
          row.unit ? `<span class="oset-unit">${esc(row.unit)}</span>` : ''
        }</div>${presetsHtml}</div>`;
        const inp = rowEl.querySelector<HTMLInputElement>('input')!;
        const equivEl = rowEl.querySelector<HTMLElement>('[data-equiv]');
        const presetBtns = rowEl.querySelectorAll<HTMLButtonElement>('.oset-preset-btn');
        const syncLiveHints = (disp: number) => {
          presetBtns.forEach((b) => b.classList.toggle('active', Number(b.dataset.presetVal) === disp));
          if (equivEl && row.equivalents) {
            const txt = formatEquivalents(row.equivalents, disp * scale);
            equivEl.textContent = txt;
            equivEl.style.display = txt ? '' : 'none';
          }
        };
        const commitValue = (parsed: number) => {
          if (!Number.isFinite(parsed)) {
            const curDisp = Number(values[row.id] ?? 0) / scale;
            inp.value = String(curDisp);
            syncLiveHints(curDisp);
            return;
          }
          const clamped = Math.min(max, Math.max(min, parsed));
          inp.value = String(clamped);
          syncLiveHints(clamped);
          const nextRaw = Math.round(clamped * scale * 1000) / 1000;
          const prevRaw = values[row.id];
          if (Number(prevRaw) === nextRaw) return;
          void persistField(row, nextRaw, prevRaw, () => {
            const prevDisp = Number(prevRaw ?? 0) / scale;
            inp.value = String(prevDisp);
            syncLiveHints(prevDisp);
          });
        };
        inp.addEventListener('input', () => {
          const parsed = Number(inp.value);
          if (Number.isFinite(parsed)) syncLiveHints(parsed);
        });
        inp.addEventListener('blur', () => commitValue(Number(inp.value)));
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            inp.blur();
          }
        });
        presetBtns.forEach((btn) => {
          btn.onclick = () => commitValue(Number(btn.dataset.presetVal));
        });
      } else if (row.kind === 'duration') {
        const allowed: DurationUnit[] = row.units && row.units.length ? row.units : ['min', 'hour', 'day'];
        const initSec = Number(row.value) || 60;
        const initParts = splitSeconds(initSec, allowed);
        rowEl.innerHTML = `${infoHtml}<div class="oset-ctrl oset-dur-ctrl">
          <input type="number" class="oset-num" min="1" max="9999" step="any" value="${esc(initParts.val)}" />
          <select class="oset-select oset-unit-sel">${allowed
            .map((u) => `<option value="${u}" ${u === initParts.unit ? 'selected' : ''}>${esc(getUnitLabel(u))}</option>`)
            .join('')}</select>
        </div>`;
        const numEl = rowEl.querySelector<HTMLInputElement>('input')!;
        const unitEl = rowEl.querySelector<HTMLSelectElement>('select')!;
        const minSec = Number.isFinite(Number(row.min)) ? Number(row.min) : 1;
        const maxSec = Number.isFinite(Number(row.max)) ? Number(row.max) : 86400 * 30;
        const commit = () => {
          const u = (unitEl.value as DurationUnit) || 'min';
          const raw = Math.round(Math.max(0.1, Number(numEl.value) || 1) * UNIT_SECONDS[u]);
          const clamped = Math.min(maxSec, Math.max(minSec, raw));
          const prev = Number(values[row.id]);
          if (prev === clamped) return;
          const nextParts = splitSeconds(clamped, allowed);
          numEl.value = String(nextParts.val);
          unitEl.value = nextParts.unit;
          void persistField(row, clamped, prev, () => {
            const p = splitSeconds(prev, allowed);
            numEl.value = String(p.val);
            unitEl.value = p.unit;
          });
        };
        numEl.addEventListener('blur', commit);
        numEl.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            numEl.blur();
          }
        });
        unitEl.addEventListener('change', commit);
      } else if (row.kind === 'text' || row.kind === 'secret') {
        const isSecret = row.kind === 'secret';
        rowEl.innerHTML = `${infoHtml}<div class="oset-ctrl"><input type="${isSecret ? 'password' : 'text'}" class="oset-text" placeholder="${esc(
          row.placeholder || '',
        )}" value="${isSecret ? '' : esc(row.value ?? '')}" /></div>`;
        const inp = rowEl.querySelector<HTMLInputElement>('input')!;
        const commit = () => {
          const next = inp.value.trim();
          const prev = String(values[row.id] ?? '');
          if (isSecret) {
            if (!next) return;
            void persistField(row, next, '', () => {
              inp.value = '';
            }).then(() => {
              inp.value = '';
            });
            return;
          }
          if (next === prev) return;
          void persistField(row, next, prev, () => {
            inp.value = prev;
          });
        };
        inp.addEventListener('blur', commit);
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            inp.blur();
          }
        });
      } else if (row.kind === 'action' && (row.action || row.modal || row.navigate)) {
        const toneCls = row.tone === 'primary' ? 'primary' : row.tone === 'danger' ? 'danger' : '';
        rowEl.innerHTML = `${infoHtml}<div class="oset-ctrl oset-action-ctrl">
          <button type="button" class="oset-btn ${toneCls}" data-act>${esc(row.buttonLabel || row.label)}</button>
        </div>`;
        const btn = rowEl.querySelector<HTMLButtonElement>('[data-act]')!;
        const ctrlWrap = rowEl.querySelector<HTMLElement>('.oset-action-ctrl')!;
        if (row.navigate && !row.action) {
          btn.onclick = () => {
            if (options.onNavigate && row.navigate?.route) {
              options.onNavigate(row.navigate.route, row.navigate.params || {});
            }
          };
          rowEls.set(row.id, { el: rowEl, row });
          return rowEl;
        }
        if (row.modal && !row.action) {
          btn.onclick = async () => {
            await openHostModal(row.modal!, options.api, { onNavigate: options.onNavigate });
            if (row.reloadSection && options.onReloadAll) await options.onReloadAll();
          };
          rowEls.set(row.id, { el: rowEl, row });
          return rowEl;
        }
        btn.onclick = async () => {
          const orig = btn.textContent || row.buttonLabel || row.label;
          btn.disabled = true;
          btn.dataset.busy = '1';
          btn.textContent = row.pendingLabel || t('common.running');
          setStatus(t('common.running'), 'muted');
          try {
            const out = await callAppAction(options.api, row.action!, row.input || {});
            const nav = out.navigate as { route?: string; params?: Record<string, unknown> } | undefined;
            if (nav?.route && options.onNavigate) {
              options.onNavigate(nav.route, nav.params || {});
              return;
            }
            const msg = typeof out.message === 'string' && out.message ? out.message : '';
            if (row.confirmAction && typeof out.confirmToken === 'string' && out.confirmToken) {
              const token = out.confirmToken;
              const summary =
                msg ||
                (typeof out.summary === 'string' && out.summary) ||
                t('settings.confirmTitle');
              setStatus(summary, 'muted');
              ctrlWrap.querySelector('[data-confirm-btn]')?.remove();
              if (out.canConfirm !== false) {
                const cbtn = document.createElement('button');
                cbtn.type = 'button';
                cbtn.className = 'oset-btn danger';
                cbtn.dataset.confirmBtn = '1';
                cbtn.textContent = row.confirmLabel || t('common.confirm');
                cbtn.onclick = async () => {
                  cbtn.disabled = true;
                  cbtn.textContent = t('common.running');
                  try {
                    const cOut = await callAppAction(options.api, row.confirmAction!, { confirmToken: token });
                    cbtn.remove();
                    setStatus(
                      typeof cOut.message === 'string' && cOut.message ? `✓ ${cOut.message}` : `✓ ${t('settings.executed')}`,
                      'ok',
                      true,
                    );
                    if (options.onReloadAll) await options.onReloadAll();
                  } catch (ce) {
                    cbtn.disabled = false;
                    cbtn.textContent = row.confirmLabel || t('common.confirm');
                    setStatus(`❌ ${ce instanceof Error ? ce.message : String(ce)}`, 'err');
                  }
                };
                ctrlWrap.appendChild(cbtn);
              }
              btn.textContent = orig;
              btn.disabled = false;
              delete btn.dataset.busy;
              return;
            }
            setStatus(msg ? `✓ ${msg}` : `✓ ${t('settings.executed')}`, 'ok', true);
            if (row.reloadSection && options.onReloadAll) {
              await options.onReloadAll();
            } else {
              btn.textContent = `✓ ${t('common.ok')}`;
              window.setTimeout(() => {
                btn.textContent = orig;
                btn.disabled = false;
                delete btn.dataset.busy;
              }, 1200);
            }
          } catch (e) {
            btn.textContent = orig;
            btn.disabled = false;
            delete btn.dataset.busy;
            setStatus(`❌ ${e instanceof Error ? e.message : String(e)}`, 'err');
          }
        };
      } else {
        const tone = row.tone || 'default';
        rowEl.innerHTML = `${infoHtml}<div class="oset-ctrl"><span class="oset-badge tone-${esc(tone)}">${esc(
          row.badge ?? row.value ?? '—',
        )}</span></div>`;
      }

      rowEls.set(row.id, { el: rowEl, row });
      return rowEl;
    };

    const primaryRows = (section.rows || []).filter((r) => !r.advanced);
    const advancedRows = (section.rows || []).filter((r) => r.advanced);

    if (primaryRows.length || advancedRows.length) {
      const card = document.createElement('div');
      card.className = 'oset-card';
      for (const r of primaryRows) card.appendChild(buildRowEl(r));
      if (advancedRows.length) {
        const det = document.createElement('details');
        det.className = 'oset-adv';
        det.innerHTML = `<summary>${esc(t('common.advanced'))} (${advancedRows.length})</summary>`;
        const advBody = document.createElement('div');
        advBody.className = 'oset-adv-body';
        for (const r of advancedRows) advBody.appendChild(buildRowEl(r));
        det.appendChild(advBody);
        card.appendChild(det);
      }
      secEl.appendChild(card);
    }

    if (Array.isArray(section.kpis) && section.kpis.length) {
      const kpiWrap = document.createElement('div');
      kpiWrap.className = 'oset-kpis';
      kpiWrap.innerHTML = section.kpis
        .map(
          (k) =>
            `<div class="oset-kpi tone-${esc(k.tone || 'default')}"><span>${esc(k.label)}</span><b>${esc(k.value)}</b></div>`,
        )
        .join('');
      secEl.appendChild(kpiWrap);
    }

    for (const tbl of section.tables || []) {
      const card = document.createElement('div');
      card.className = 'oset-card oset-table-card';
      if (tbl.title) {
        const th = document.createElement('div');
        th.className = 'oset-sub-head';
        th.innerHTML = `<strong>${esc(tbl.title)}</strong>${tbl.description ? `<span>${esc(tbl.description)}</span>` : ''}`;
        card.appendChild(th);
      }
      const hasRowAction = tbl.rows.some((r) => Boolean(r.rowAction));
      const tblWrap = document.createElement('div');
      tblWrap.className = 'oset-tbl-wrap';
      const table = document.createElement('table');
      table.className = 'oset-tbl';
      table.innerHTML = `<thead><tr>${tbl.columns.map((c) => `<th>${esc(c.label)}</th>`).join('')}${
        hasRowAction ? `<th>${esc(t('common.action'))}</th>` : ''
      }</tr></thead><tbody></tbody>`;
      const tbody = table.querySelector('tbody')!;
      if (!tbl.rows.length) {
        tbody.innerHTML = `<tr><td colspan="${tbl.columns.length + (hasRowAction ? 1 : 0)}" class="oset-tbl-empty">${esc(
          tbl.emptyText || t('common.empty'),
        )}</td></tr>`;
      } else {
        for (const r of tbl.rows) {
          const tr = document.createElement('tr');
          for (const col of tbl.columns) {
            const td = document.createElement('td');
            const cell = r.cells[col.key];
            if (cell && typeof cell === 'object' && 'badge' in cell) {
              td.innerHTML = `<span class="oset-badge tone-${esc(cell.tone || 'default')}" title="${esc(cell.title || '')}">${esc(
                cell.badge,
              )}</span>`;
            } else {
              td.textContent = String(cell ?? '—');
            }
            tr.appendChild(td);
          }
          if (hasRowAction) {
            const td = document.createElement('td');
            if (r.rowAction) {
              const ra = r.rowAction;
              const b = document.createElement('button');
              b.type = 'button';
              b.className = 'oset-btn sm';
              b.textContent = ra.label;
              b.onclick = async () => {
                b.disabled = true;
                try {
                  await callAppAction(options.api, ra.action, ra.input || {});
                  if (options.onReloadAll) await options.onReloadAll();
                } catch (e) {
                  setStatus(`❌ ${e instanceof Error ? e.message : String(e)}`, 'err');
                  b.disabled = false;
                }
              };
              td.appendChild(b);
            } else {
              td.textContent = '—';
            }
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
      }
      tblWrap.appendChild(table);
      card.appendChild(tblWrap);
      secEl.appendChild(card);
    }

    if (section.footerNote) {
      const fn = document.createElement('p');
      fn.className = 'oset-footer-note';
      fn.textContent = section.footerNote;
      secEl.appendChild(fn);
    }

    syncConditions();
    wrap.appendChild(secEl);
  }

  container.replaceChildren(wrap);
}
