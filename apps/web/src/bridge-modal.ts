import { getLocaleState, t } from './locale';
import type {
  ApiClient,
  ConfirmDeleteRecordResult,
  ModalOpenSpec,
  ShellRouteSnapshot,
} from './bridge';

type MountCanvasFn = (
  container: HTMLElement,
  appId: string,
  entry: string,
  api: ApiClient,
  options?: {
    isModal?: boolean;
    navParams?: Record<string, unknown>;
    slot?: 'sidebar' | 'settings' | 'modal' | 'section';
    getShellState?: () => ShellRouteSnapshot;
    onCloseModal?: (result: unknown) => void;
    onNavigate?: (route: string, params: Record<string, unknown>) => void;
  },
) => Promise<() => void>;

let registeredMountCanvas: MountCanvasFn | null = null;

export function registerModalMountCanvas(fn: MountCanvasFn): void {
  registeredMountCanvas = fn;
}

type ActiveModalState = {
  overlay: HTMLElement;
  unmount: () => void;
  resolve: (result: unknown) => void;
  closed: boolean;
};

let activeModalState: ActiveModalState | null = null;

export function closeActiveHostModal(result: unknown = null): void {
  const cur = activeModalState;
  if (!cur || cur.closed) return;
  cur.closed = true;
  activeModalState = null;
  try {
    cur.unmount();
  } catch {
    // ignore unmount errors
  }
  cur.overlay.remove();
  cur.resolve(result);
}

export async function openHostModal(
  spec: ModalOpenSpec,
  api: ApiClient,
  context?: {
    onNavigate?: (route: string, params: Record<string, unknown>) => void;
    getShellState?: () => ShellRouteSnapshot;
  },
): Promise<unknown> {
  const targetAppId = String(spec?.appId ?? '').trim();
  const targetEntry = String(spec?.entry ?? '').trim();
  if (!targetAppId || !targetEntry) {
    throw new Error('openModal requires { appId, entry }');
  }
  if (activeModalState) {
    closeActiveHostModal({ replaced: true });
  }

  return new Promise<unknown>((resolve, reject) => {
    const overlay = document.createElement('div');
    overlay.className = 'omni-modal-overlay';
    document.body.appendChild(overlay);

    const state: ActiveModalState = {
      overlay,
      unmount: () => {},
      resolve,
      closed: false,
    };
    activeModalState = state;

    if (!registeredMountCanvas) {
      reject(new Error('Bridge canvas mounter is not initialized.'));
      return;
    }
    registeredMountCanvas(overlay, targetAppId, targetEntry, api, {
      isModal: true,
      navParams: spec.params ?? {},
      getShellState: context?.getShellState,
      onCloseModal: (res) => {
        if (activeModalState === state) {
          closeActiveHostModal(res);
        }
      },
      onNavigate: (route, params) => {
        if (activeModalState === state) {
          closeActiveHostModal({ navigated: true, route });
        }
        context?.onNavigate?.(route, params);
      },
    })
      .then((unmount) => {
        if (state.closed) {
          unmount();
          overlay.remove();
          return;
        }
        state.unmount = unmount;
      })
      .catch((err) => {
        if (activeModalState === state) {
          activeModalState = null;
        }
        state.closed = true;
        overlay.remove();
        reject(err);
      });
  });
}

type RecordPreviewRefItem = {
  fromKind: 'app' | 'record';
  fromId: string;
  appId: string;
  appTitle: string;
  recordType?: string;
  recordTypeTitle?: string;
  recordKey?: string;
  title: string;
  via: string;
  reasonKind:
    | 'subscription_multi'
    | 'subscription_exclusive'
    | 'ref_multi'
    | 'ref_nullable'
    | 'ref_cascade'
    | 'ref_required'
    | 'code_import'
    | 'app_trigger';
  resolution: 'detach' | 'set_null' | 'cascade' | 'restrict';
  defaultChecked: boolean;
  totalTargetsCount?: number;
  field?: string;
  lockedDownstreamCount?: number;
  inspectNavigate: { route: string; params: Record<string, unknown> } | null;
};

type RecordDeletePreviewPayload = {
  canDelete: boolean;
  record: {
    id: string;
    hostApp: string;
    hostAppTitle?: string;
    recordType: string;
    recordTypeTitle?: string;
    recordKey: string;
    title: string;
  };
  containedInApps?: Array<{ appId: string; title: string }>;
  references?: RecordPreviewRefItem[];
  blockers?: Array<{ fromKind: string; fromId: string; via: string }>;
  warningMessage?: string;
  confirmToken: string | null;
};

function escHtml(v: unknown): string {
  return String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

function describeRefReason(ref: RecordPreviewRefItem): string {
  const total = Number(ref.totalTargetsCount ?? 0);
  const rest = Math.max(0, total - 1);
  const field = ref.field || ref.via;
  switch (ref.reasonKind) {
    case 'subscription_multi':
      return t('rdel.reason.subscription_multi', { total, rest });
    case 'subscription_exclusive':
      return ref.resolution === 'cascade'
        ? t('rdel.reason.subscription_exclusive_cascade')
        : t('rdel.reason.subscription_exclusive_locked', {
            downstream: Number(ref.lockedDownstreamCount ?? 1),
          });
    case 'ref_multi':
      return t('rdel.reason.ref_multi', { field, total, rest });
    case 'ref_nullable':
      return t('rdel.reason.ref_nullable', { field });
    case 'ref_cascade':
      return t('rdel.reason.ref_cascade', { field });
    case 'ref_required':
      return t('rdel.reason.ref_required', { field });
    case 'app_trigger':
      return t('rdel.reason.app_trigger', { field });
    case 'code_import':
    default:
      return t('rdel.reason.code_import', { field });
  }
}

function describeRefActionTag(ref: RecordPreviewRefItem): { text: string; cls: string } {
  if (ref.resolution === 'restrict') {
    return { text: t('rdel.tag.restrict'), cls: 'rdel-act-tag danger' };
  }
  if (ref.resolution === 'cascade') {
    return { text: t('rdel.tag.cascade'), cls: 'rdel-act-tag warn' };
  }
  if (ref.resolution === 'set_null') {
    return { text: t('rdel.tag.setNull'), cls: 'rdel-act-tag' };
  }
  return {
    text: ref.reasonKind === 'subscription_multi' ? t('rdel.tag.detachSub') : t('rdel.tag.detachRef'),
    cls: 'rdel-act-tag',
  };
}

export async function openRecordDeleteModal(
  recordId: string,
  api: ApiClient,
  options?: {
    subtitle?: string;
    metrics?: Array<{ value: string; label: string }>;
    notes?: string[];
    impactPromise?: Promise<{
      subtitle?: string;
      metrics?: Array<{ value: string; label: string }>;
      notes?: string[];
    } | null>;
    onNavigate?: (route: string, params: Record<string, unknown>) => void;
  },
): Promise<ConfirmDeleteRecordResult> {
  return new Promise<ConfirmDeleteRecordResult>((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'rdel-backdrop';
    const card = document.createElement('div');
    card.className = 'rdel-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    backdrop.appendChild(card);

    let busy = false;
    let finished = false;
    const finish = (result: ConfirmDeleteRecordResult) => {
      if (finished) return;
      finished = true;
      window.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
      resolve(result);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) finish({ deleted: false });
    };
    window.addEventListener('keydown', onKeyDown);
    backdrop.onclick = (e) => {
      if (e.target === backdrop && !busy) finish({ deleted: false });
    };

    card.innerHTML = `
      <div class="rdel-head">
        <div class="rdel-head-main"><div class="rdel-title">${escHtml(t('rdel.titleFallback'))}</div></div>
        <button type="button" class="icon-close-btn" data-rdel-close="1">✕</button>
      </div>
      <div class="rdel-body"><div style="color:var(--muted);">${escHtml(t('rdel.loading'))}</div></div>
    `;
    card.querySelector<HTMLButtonElement>('[data-rdel-close]')!.onclick = () => {
      if (!busy) finish({ deleted: false });
    };
    document.body.appendChild(backdrop);

    const loadAndRender = async (noticeMessage?: string) => {
      try {
        const locale = getLocaleState().locale;
        const [preview, extraImpact] = await Promise.all([
          api<RecordDeletePreviewPayload>('/records/delete-preview', 'POST', { recordId, locale }),
          options?.impactPromise ? options.impactPromise.catch(() => null) : Promise.resolve(null),
        ]);
        if (finished) return;

        const refs = Array.isArray(preview.references) ? preview.references : [];
        const contained = Array.isArray(preview.containedInApps) ? preview.containedInApps : [];
        const checkedMap = new Map<string, boolean>();
        for (const r of refs) {
          if (r.resolution !== 'restrict') {
            checkedMap.set(r.fromId, Boolean(r.defaultChecked));
          }
        }

        const subtitle = extraImpact?.subtitle ?? options?.subtitle ?? '';
        const metrics = extraImpact?.metrics ?? options?.metrics ?? [];
        const notes = extraImpact?.notes ?? options?.notes ?? [];
        const typeLabel = preview.record.recordTypeTitle || preview.record.recordType;
        const recTitle = preview.record.title || preview.record.recordKey;

        card.innerHTML = `
          <div class="rdel-head">
            <div class="rdel-head-main">
              <div class="rdel-title">${escHtml(t('rdel.title', { type: typeLabel, name: recTitle }))}</div>
              ${
                contained.length > 0
                  ? `<div class="rdel-contain-pill">${escHtml(
                      t('rdel.containedIn', { apps: contained.map((a) => a.title).join('、') }),
                    )}</div>`
                  : ''
              }
            </div>
            <button type="button" class="icon-close-btn" id="rdel-close-x">✕</button>
          </div>
          <div class="rdel-body">
            <div class="rdel-target">
              <div class="rdel-target-top">
                <span class="rdel-target-name">${escHtml(recTitle)}</span>
                <span class="rdel-target-key">${escHtml(preview.record.recordKey)}</span>
              </div>
              ${subtitle ? `<div class="rdel-target-sub">${escHtml(subtitle)}</div>` : ''}
            </div>
            ${
              metrics.length > 0
                ? `<div class="rdel-metrics">${metrics
                    .map(
                      (m) =>
                        `<div class="rdel-metric-cell"><b>${escHtml(m.value)}</b><span>${escHtml(m.label)}</span></div>`,
                    )
                    .join('')}</div>`
                : ''
            }
            ${
              notes.length > 0
                ? `<ul class="rdel-notes">${notes.map((n) => `<li>${escHtml(n)}</li>`).join('')}</ul>`
                : ''
            }
            ${
              refs.length > 0
                ? `<div class="rdel-sec-title">${escHtml(t('rdel.refsTitle', { n: refs.length }))}</div>
                   <div class="rdel-ref-list" id="rdel-ref-list"></div>`
                : `<div style="font-size:12.5px;color:var(--muted);">${escHtml(t('rdel.noRefsNotice'))}</div>`
            }
            <div class="rdel-err" id="rdel-err" ${noticeMessage ? '' : 'hidden'}>${
              noticeMessage ? escHtml(noticeMessage) : ''
            }</div>
          </div>
          <div class="rdel-foot">
            <div class="rdel-status" id="rdel-status"></div>
            <div class="rdel-foot-btns">
              <button type="button" class="btn" id="rdel-cancel">${escHtml(t('common.cancel'))}</button>
              <button type="button" class="btn danger" id="rdel-confirm"></button>
            </div>
          </div>
        `;

        const closeX = card.querySelector<HTMLButtonElement>('#rdel-close-x')!;
        const cancelBtn = card.querySelector<HTMLButtonElement>('#rdel-cancel')!;
        const confirmBtn = card.querySelector<HTMLButtonElement>('#rdel-confirm')!;
        const statusEl = card.querySelector<HTMLElement>('#rdel-status')!;
        const errEl = card.querySelector<HTMLElement>('#rdel-err')!;
        const listEl = card.querySelector<HTMLElement>('#rdel-ref-list');

        closeX.onclick = () => {
          if (!busy) finish({ deleted: false });
        };
        cancelBtn.onclick = () => {
          if (!busy) finish({ deleted: false });
        };

        const renderRefsAndFooter = () => {
          if (listEl) {
            listEl.innerHTML = refs
              .map((r, idx) => {
                const isRestrict = r.resolution === 'restrict';
                const isCascade = r.resolution === 'cascade';
                const isChecked = !isRestrict && Boolean(checkedMap.get(r.fromId));
                const badgeText = r.recordTypeTitle || r.appTitle || r.appId;
                const techKey = r.recordKey || r.fromId;
                const tag = describeRefActionTag(r);
                const navLabel = isRestrict ? t('rdel.goEdit') : t('rdel.inspect');
                return `
                  <div class="rdel-ref-item ${isCascade ? 'is-cascade' : ''} ${isRestrict ? 'is-restrict' : ''}">
                    <label class="rdel-ref-label">
                      ${
                        isRestrict
                          ? `<span class="rdel-ref-lock" aria-hidden="true">🔒</span>`
                          : `<input type="checkbox" class="rdel-ref-check" data-ref-id="${escHtml(r.fromId)}" ${
                              isChecked ? 'checked' : ''
                            } ${busy ? 'disabled' : ''} />`
                      }
                      <span class="rdel-ref-info">
                        <span class="rdel-ref-head">
                          <span class="rdel-type-badge">${escHtml(badgeText)}</span>
                          <span class="rdel-ref-title">${escHtml(r.title)}</span>
                          <span class="rdel-ref-id">${escHtml(techKey)}</span>
                        </span>
                        <span class="rdel-ref-reason">${escHtml(describeRefReason(r))}</span>
                      </span>
                    </label>
                    <div class="rdel-ref-actions">
                      <span class="${tag.cls}">${escHtml(tag.text)}</span>
                      ${
                        r.inspectNavigate && options?.onNavigate
                          ? `<button type="button" class="rdel-link-btn" data-ref-nav="${idx}">${escHtml(navLabel)}</button>`
                          : ''
                      }
                    </div>
                  </div>
                `;
              })
              .join('');

            listEl.querySelectorAll<HTMLInputElement>('[data-ref-id]').forEach((cb) => {
              cb.onchange = () => {
                checkedMap.set(cb.dataset.refId!, cb.checked);
                renderRefsAndFooter();
              };
            });
            listEl.querySelectorAll<HTMLButtonElement>('[data-ref-nav]').forEach((btn) => {
              btn.onclick = (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                if (busy) return;
                const ref = refs[Number(btn.dataset.refNav)];
                if (ref?.inspectNavigate && options?.onNavigate) {
                  const nav = ref.inspectNavigate;
                  finish({ deleted: false, navigated: true });
                  options.onNavigate(nav.route, nav.params || {});
                }
              };
            });
          }

          const hardCount = refs.filter((r) => r.resolution === 'restrict').length;
          const uncheckedCount = refs.filter(
            (r) => r.resolution !== 'restrict' && !checkedMap.get(r.fromId),
          ).length;
          const detachCount = refs.filter(
            (r) => (r.resolution === 'detach' || r.resolution === 'set_null') && checkedMap.get(r.fromId),
          ).length;
          const cascadeCount = refs.filter(
            (r) => r.resolution === 'cascade' && checkedMap.get(r.fromId),
          ).length;

          if (hardCount > 0 || !preview.canDelete || !preview.confirmToken) {
            statusEl.textContent = t('rdel.status.hardBlocked', { n: Math.max(1, hardCount) });
            confirmBtn.disabled = true;
            confirmBtn.textContent = t('rdel.btn.hardBlocked');
            return;
          }
          if (uncheckedCount > 0) {
            statusEl.textContent = t('rdel.status.unchecked', { n: uncheckedCount });
            confirmBtn.disabled = true;
            confirmBtn.textContent = t('rdel.btn.unchecked');
            return;
          }

          confirmBtn.disabled = busy;
          if (detachCount > 0 && cascadeCount > 0) {
            statusEl.textContent = t('rdel.status.readyDetachAndCascade', {
              detach: detachCount,
              cascade: cascadeCount,
            });
            confirmBtn.textContent = t('rdel.btn.confirmBoth');
          } else if (cascadeCount > 0) {
            statusEl.textContent = t('rdel.status.readyCascade', { cascade: cascadeCount });
            confirmBtn.textContent = t('rdel.btn.confirmCascade');
          } else if (detachCount > 0) {
            statusEl.textContent = t('rdel.status.readyDetach', { detach: detachCount });
            confirmBtn.textContent = t('rdel.btn.confirmDetach');
          } else {
            statusEl.textContent = '';
            confirmBtn.textContent = t('rdel.btn.confirmClean');
          }
        };

        renderRefsAndFooter();

        confirmBtn.onclick = async () => {
          if (busy || confirmBtn.disabled || !preview.confirmToken) return;
          busy = true;
          confirmBtn.disabled = true;
          cancelBtn.disabled = true;
          closeX.disabled = true;
          confirmBtn.textContent = t('rdel.btn.deleting');
          errEl.hidden = true;
          errEl.textContent = '';

          const detachRecordIds = refs
            .filter((r) => (r.resolution === 'detach' || r.resolution === 'set_null') && checkedMap.get(r.fromId))
            .map((r) => r.fromId);
          const cascadeDeleteRecordIds = refs
            .filter((r) => r.resolution === 'cascade' && checkedMap.get(r.fromId))
            .map((r) => r.fromId);

          try {
            const delOut = await api<{
              deleted: boolean;
              recordId: string;
              detachedRecordIds: string[];
              cascadedRecordIds: string[];
            }>('/records/delete', 'POST', {
              recordId,
              confirmToken: preview.confirmToken,
              detachRecordIds,
              cascadeDeleteRecordIds,
            });
            busy = false;
            finish({
              deleted: true,
              recordId: delOut.recordId,
              detachedRecordIds: delOut.detachedRecordIds,
              cascadedRecordIds: delOut.cascadedRecordIds,
            });
          } catch (err) {
            busy = false;
            const msg = err instanceof Error ? err.message : String(err);
            await loadAndRender(msg);
          }
        };
      } catch (err) {
        if (finished) return;
        card.innerHTML = `
          <div class="rdel-head">
            <div class="rdel-head-main"><div class="rdel-title">${escHtml(t('rdel.titleFallback'))}</div></div>
            <button type="button" class="icon-close-btn" id="rdel-err-close">✕</button>
          </div>
          <div class="rdel-body"><div class="rdel-err">${escHtml(err instanceof Error ? err.message : String(err))}</div></div>
          <div class="rdel-foot">
            <div class="rdel-foot-btns"><button type="button" class="btn" id="rdel-err-ok">${escHtml(t('common.ok'))}</button></div>
          </div>
        `;
        card.querySelector<HTMLButtonElement>('#rdel-err-close')!.onclick = () => finish({ deleted: false });
        card.querySelector<HTMLButtonElement>('#rdel-err-ok')!.onclick = () => finish({ deleted: false });
      }
    };

    void loadAndRender();
  });
}
