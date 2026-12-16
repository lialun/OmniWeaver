import type {
  SourceStorageDetail,
  StorageOverview,
  RetentionSettings,
  RetentionPreview,
} from '@omniweaver/collector-engine/contracts';
import { activeLanguage, t } from './i18n';
import './storage.css';

export function storageSize(bytes: number) {
  const scales = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < scales.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${Intl.NumberFormat(activeLanguage(), { maximumFractionDigits: 2 }).format(bytes)} ${scales[unit]}`;
}

function isRetentionSettings(value: unknown): value is RetentionSettings {
  if (!value || typeof value !== 'object') return false;
  const policy = value as Partial<RetentionSettings>;
  const period = (days: unknown) => typeof days === 'number' && Number.isInteger(days) && days >= 0 && days <= 36500;
  return (policy.days === null || period(policy.days)) && period(policy.defaultDays) &&
    period(policy.effectiveDays) && policy.effectiveDays === (policy.days ?? policy.defaultDays) &&
    typeof policy.revision === 'number' && Number.isInteger(policy.revision) && policy.revision >= 0;
}

type RetentionDraft = { mode: 'inherit' | 'forever' | 'days'; days: string };

export class StorageWorkspace {
  hasUnsavedChanges() {
    return this.saving || Boolean(this.unconfirmedPolicy) ||
      Boolean(this.policyDraft && (!this.policy || this.policyValue() !== this.policy.days));
  }
  private overview?: StorageOverview;
  private detail?: SourceStorageDetail;
  private sourceId = '';
  private query = '';
  private sort: 'size' | 'count' = 'size';
  private request = 0;
  private loading = false;
  private failed = false;
  private policy?: RetentionSettings;
  private preview?: RetentionPreview;
  private policyError = '';
  private saving = false;
  private previewing = false;
  private previewRequest = 0;
  private policyNotice = '';
  private policyDraft?: RetentionDraft;
  private unconfirmedPolicy?: { days: number | null; checked: boolean };
  private checkingPolicy = false;

  constructor(
    private root: HTMLElement,
    private api: <T>(
      path: string,
      method?: string,
      data?: unknown,
    ) => Promise<T>,
    private escape: (value: unknown) => string,
    private openItem: (id: string, trigger: HTMLButtonElement) => Promise<void>,
  ) {
    root.addEventListener('input', (event) => {
      if (event.target instanceof HTMLElement && event.target.matches('#retention-mode, #retention-days')) {
        this.captureDraft();
        this.policyNotice = '';
        const notice = root.querySelector<HTMLElement>('#retention-notice');
        if (notice) notice.hidden = true;
        return;
      }
      if (
        !(event.target instanceof HTMLInputElement) ||
        event.target.id !== 'storage-search'
      )
        return;
      this.query = event.target.value;
      this.filterSources();
    });
    root.addEventListener('change', (event) => {
      if ((event.target as HTMLElement).id === 'retention-mode') {
        const select = event.target as HTMLSelectElement;
        const days = root.querySelector<HTMLInputElement>('#retention-days')!;
        days.hidden = select.value !== 'days';
        days.required = select.value === 'days';
        days.disabled = select.value !== 'days';
        this.captureDraft();
        return;
      }
      if (
        !(event.target instanceof HTMLSelectElement) ||
        event.target.id !== 'storage-sort'
      )
        return;
      this.sort = event.target.value === 'count' ? 'count' : 'size';
      this.render();
      this.root.querySelector<HTMLSelectElement>('#storage-sort')?.focus();
    });
    root.addEventListener('submit', (event) => {
      if (!(event.target as HTMLElement).matches('[data-retention-form]'))
        return;
      event.preventDefault();
      void this.previewPolicy();
    });
    root.addEventListener('click', (event) => {
      const button = (event.target as Element).closest<HTMLButtonElement>(
        'button',
      );
      if (!button || this.saving) return;
      if (button.id === 'retention-cancel') {
        this.previewRequest++;
        this.previewing = false;
        this.preview = undefined;
        this.policyDraft = undefined;
        this.policyError = '';
        this.render();
        if (this.unconfirmedPolicy) void this.checkPolicy(true);
        else this.root.querySelector<HTMLSelectElement>('#retention-mode')?.focus();
        return;
      }
      if (button.id === 'retention-confirm') {
        void this.applyPolicy();
        return;
      }
      if (button.id === 'retention-check') {
        void this.checkPolicy(true);
        return;
      }
      const sourceId = button.dataset.storageSource;
      if (sourceId) {
        this.checkingPolicy = false;
        this.unconfirmedPolicy = undefined;
        this.previewRequest++;
        this.previewing = false;
        this.policyNotice = '';
        this.sourceId = sourceId;
        this.detail = undefined;
        this.policy = undefined;
        this.policyError = '';
        this.preview = undefined;
        this.policyDraft = undefined;
        void this.refresh(true);
        this.root.querySelector<HTMLButtonElement>('#storage-back')?.focus();
      } else if (button.id === 'storage-back') {
        this.checkingPolicy = false;
        this.unconfirmedPolicy = undefined;
        this.previewRequest++;
        this.previewing = false;
        this.policyNotice = '';
        const previous = this.sourceId;
        this.sourceId = '';
        this.detail = undefined;
        this.policy = undefined;
        this.policyError = '';
        this.preview = undefined;
        this.policyDraft = undefined;
        void this.refresh(true);
        this.root
          .querySelector<HTMLButtonElement>(
            `[data-storage-source="${CSS.escape(previous)}"]`,
          )
          ?.focus();
      } else if (button.id === 'storage-refresh') {
        button.focus({ preventScroll: true });
        void this.refresh(true);
      } else if (button.dataset.storageItem) {
        void this.openItem(button.dataset.storageItem, button);
      }
    });
  }

  async refresh(force = false) {
    if (
      this.saving || this.previewing || this.checkingPolicy ||
      (!force &&
        (this.preview ||
          this.loading ||
          this.root.contains(document.activeElement)))
    )
      return;
    if (Boolean(this.unconfirmedPolicy)) {
      if (force) await this.checkPolicy();
      return;
    }
    const request = ++this.request;
    const sourceId = this.sourceId;
    this.loading = true;
    this.failed = false;
    if (force || !this.overview) this.render();
    try {
      const [overview, detail, policy] = await Promise.all([
        this.api<StorageOverview>('/storage/overview'),
        sourceId
          ? this.api<SourceStorageDetail>(
              `/storage/sources/${encodeURIComponent(sourceId)}`,
            )
          : undefined,
        this.api<RetentionSettings>(`/storage/retention${sourceId ? `?sourceId=${encodeURIComponent(sourceId)}` : ''}`),
      ]);
      if (request !== this.request) return;
      this.overview = overview;
      if (!overview.sources.length) this.query = '';
      this.detail = detail;
      this.policy = Number.isInteger(policy.defaultDays) ? policy : undefined;
      if (sourceId && !overview.sources.some(({ id }) => id === sourceId)) {
        this.sourceId = '';
        this.detail = undefined;
        this.policy = undefined;
        await this.refresh(true);
        if (this.root.checkVisibility() && document.activeElement === document.body)
          (this.root.querySelector<HTMLElement>('#storage-search') ?? this.root.querySelector<HTMLElement>('#storage-refresh'))?.focus();
      }
    } catch {
      if (request !== this.request) return;
      this.failed = true;
    } finally {
      if (request === this.request) {
        this.loading = false;
        this.render();
      }
    }
  }

  private render() {
    const focused = this.root.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : undefined;
    this.root.innerHTML = `
      <div class="panel-title storage-heading">
        <h2>${t('storage.title')}</h2>
        <button type="button" id="storage-refresh" class="button secondary" ${this.saving || this.previewing || this.checkingPolicy ? 'disabled' : ''}>${t('storage.refresh')}</button>
      </div>
      <div class="storage-body">
        ${this.failed ? `<p class="settings-error" role="alert">${t('storage.failed')}</p>` : ''}
        ${this.sourceId ? '' : this.renderPolicy()}
        ${this.sourceId ? this.renderSource() : this.renderOverview()}
      </div>`;
    this.filterSources();
    if (focused?.id) {
      const replacement = this.root.querySelector<HTMLElement>(`#${CSS.escape(focused.id)}`);
      const fallback = ['retention-confirm', 'retention-cancel', 'retention-check'].includes(focused.id)
        ? this.root.querySelector<HTMLElement>('#retention-preview, #retention-check')
        : ['storage-search', 'storage-sort'].includes(focused.id)
          ? this.root.querySelector<HTMLElement>('#storage-refresh') : undefined;
      if (this.root.checkVisibility()) (replacement ?? fallback)?.focus({ preventScroll: true });
    }
    else if (focused?.dataset.storageItem)
      this.root
        .querySelector<HTMLElement>(
          `[data-storage-item="${CSS.escape(focused.dataset.storageItem)}"]`,
        )
        ?.focus({ preventScroll: true });
    else if (focused?.dataset.storageSource) {
      const source = this.root.querySelector<HTMLElement>(
        `[data-storage-source="${CSS.escape(focused.dataset.storageSource)}"]`,
      );
      (source?.checkVisibility() ? source : this.root.querySelector<HTMLElement>('#storage-search') ?? this.root.querySelector<HTMLElement>('#storage-refresh'))?.focus();
    }
  }

  private renderPolicy() {
    if (!this.policy) return '';
    const value = this.policyDraft ? this.policyValue() : this.policy.days;
    const label = this.policyDraft?.mode ?? (value === null ? 'inherit' : value === 0 ? 'forever' : 'days');
    const effectiveDays = this.preview?.effectiveDays ?? value ?? this.policy.defaultDays;
    const customDays = this.policyDraft?.days ?? (value && value > 0 ? String(value) : this.policy.effectiveDays > 0 ? String(this.policy.effectiveDays) : '30');
    const notice = this.saving ? t('retention.saving') : this.checkingPolicy ? t('retention.checking') : this.policyNotice;
    const locked = this.saving || this.previewing || this.checkingPolicy || Boolean(this.preview) || Boolean(this.unconfirmedPolicy && !this.unconfirmedPolicy.checked);
    return `<section class="storage-policy">
      <h3 id="retention-title" tabindex="-1">${t(this.sourceId ? 'retention.period' : 'retention.default')}</h3>
      <form data-retention-form class="storage-policy-controls" aria-labelledby="retention-title">
        <select id="retention-mode" aria-label="${t('retention.period')}" ${locked ? 'disabled' : ''}>
          ${this.sourceId ? `<option value="inherit" ${label === 'inherit' ? 'selected' : ''}>${this.retentionLabel(null)}</option>` : ''}
          <option value="forever" ${label === 'forever' ? 'selected' : ''}>${t('retention.forever')}</option>
          <option value="days" ${label === 'days' ? 'selected' : ''}>${t('retention.custom')}</option>
        </select>
        <input id="retention-days" aria-label="${t('retention.dayCount')}" type="number" min="1" max="36500" step="1" value="${this.escape(customDays)}" ${label === 'days' ? 'required' : 'hidden'} ${locked || label !== 'days' ? 'disabled' : ''}>
        ${!this.unconfirmedPolicy || this.unconfirmedPolicy.checked ? `<button id="retention-preview" class="button secondary" type="submit" ${locked ? 'disabled' : ''}>${t('retention.preview')}</button>` : ''}
        ${this.unconfirmedPolicy ? `<button id="retention-check" class="button secondary" type="button" ${this.checkingPolicy || this.previewing || this.preview ? 'disabled' : ''}>${t('retention.check')}</button>` : ''}
      </form>
      ${this.unconfirmedPolicy ? `<p id="retention-unconfirmed" class="storage-policy-note">${t('retention.pendingSubmission')}</p>` : ''}
      ${this.policyError ? `<p class="settings-error" role="alert">${this.escape(this.policyError)}</p>` : ''}
      <p id="retention-notice" class="storage-policy-note" role="status" ${notice ? '' : 'hidden'}>${this.escape(notice)}</p>
      ${
        this.previewing
          ? `<div class="storage-policy-confirm"><p role="status">${t('retention.previewing')}</p><div><button type="button" class="button secondary" id="retention-cancel">${t('cancel')}</button></div></div>`
          : this.preview
          ? `<div class="storage-policy-confirm ${effectiveDays === 0 ? 'storage-policy-keep' : ''}" role="status">
        <p><strong>${this.sourceId ? this.escape(this.overview?.sources.find(source => source.id === this.sourceId)?.name) : t('retention.default')}</strong> · ${this.retentionLabel(value ?? null, effectiveDays)}</p>
        <p>${t('retention.impact', { sources: this.preview.sourceCount, count: this.preview.itemCount, protected: this.preview.protectedCount })}</p>
        <p>${t(effectiveDays === 0 ? 'retention.keep' : 'retention.irreversible')}</p>
        <div><button type="button" class="button secondary" id="retention-cancel" ${this.saving ? 'disabled' : ''}>${t('cancel')}</button>
        <button type="button" class="button ${effectiveDays === 0 ? 'primary' : 'destructive'}" id="retention-confirm" ${this.saving ? 'disabled' : ''}>${t('retention.confirm')}</button></div>
      </div>`
          : ''
      }
      ${!this.sourceId && this.policy.lastRunAt ? `<p class="subtle">${t('retention.lastRun', { time: new Date(this.policy.lastRunAt).toLocaleString(activeLanguage()), count: this.policy.lastDeleted })}</p>` : ''}
      ${!this.sourceId && this.policy.pendingMediaCount > 0 ? `<p class="subtle">${t('retention.pendingMedia', { count: this.policy.pendingMediaCount })}</p>` : ''}
    </section>`;
  }

  private captureDraft() {
    const mode = this.root.querySelector<HTMLSelectElement>('#retention-mode');
    const days = this.root.querySelector<HTMLInputElement>('#retention-days');
    if (mode && days) this.policyDraft = { mode: mode.value === 'inherit' ? 'inherit' : mode.value === 'forever' ? 'forever' : 'days', days: days.value };
  }

  private policyValue(): number | null | undefined {
    if (!this.policyDraft) return this.policy?.days;
    if (this.policyDraft.mode === 'inherit') return null;
    if (this.policyDraft.mode === 'forever') return 0;
    const days = Number(this.policyDraft.days);
    return Boolean(this.policyDraft.days.trim()) && Number.isInteger(days) && days > 0 && days <= 36500 ? days : undefined;
  }

  private async previewPolicy() {
    if (this.saving || this.previewing || this.checkingPolicy || (this.unconfirmedPolicy && !this.unconfirmedPolicy.checked)) return;
    this.captureDraft();
    const days = this.policyValue();
    if (days === undefined) return;
    const request = ++this.previewRequest;
    const sourceId = this.sourceId;
    this.preview = undefined;
    this.previewing = true;
    this.policyError = '';
    this.policyNotice = '';
    this.render();
    if (this.root.checkVisibility())
      this.root.querySelector<HTMLButtonElement>('#retention-cancel')?.focus({ preventScroll: true });
    try {
      const preview = await this.api<RetentionPreview>('/storage/retention/preview', 'POST', {
        ...(sourceId ? { sourceId } : {}),
        days,
      });
      if (request !== this.previewRequest || sourceId !== this.sourceId) return;
      if (!Number.isInteger(preview.effectiveDays) || preview.effectiveDays < 0 || preview.effectiveDays > 36500)
        throw new Error(t('retention.previewIncomplete'));
      this.preview = preview;
    } catch (error) {
      if (request !== this.previewRequest || sourceId !== this.sourceId) return;
      this.policyError = this.retentionError(error);
    } finally {
      if (request === this.previewRequest && sourceId === this.sourceId) {
        this.previewing = false;
        this.render();
      }
    }
  }

  private async applyPolicy() {
    const submittedDays = this.policyValue();
    if (this.saving || !this.preview || submittedDays === undefined) return;
    this.saving = true;
    this.policyError = '';
    this.policyNotice = '';
    const token = this.preview.token;
    let checkResult = false;
    this.render();
    if (this.root.checkVisibility())
      this.root.querySelector<HTMLElement>('#retention-title')?.focus({ preventScroll: true });
    try {
      const policy = await this.api<RetentionSettings>('/storage/retention', 'PUT', { token });
      if (!isRetentionSettings(policy) || (!this.sourceId && policy.days !== policy.defaultDays) || policy.days !== submittedDays)
        throw new Error('UNCONFIRMED_RESPONSE');
      this.acceptPolicy(policy);
      this.unconfirmedPolicy = undefined;
      this.policyNotice = t('retention.saved');
      this.preview = undefined;
      this.policyDraft = undefined;
    } catch (error) {
      const code = this.retentionCode(error);
      if (typeof code === 'string' && ['STORAGE_PREVIEW_CHANGED', 'SOURCE_NOT_FOUND', 'INVALID_SOURCE', 'STORAGE_RETENTION_PREVIEW_REQUIRED'].includes(code)) {
        this.policyError = this.retentionError(error);
        if (this.unconfirmedPolicy) this.unconfirmedPolicy.checked = false;
      }
      else {
        checkResult = true;
        this.unconfirmedPolicy = { days: submittedDays, checked: false };
        this.policyError = t('retention.saveUnconfirmed');
      }
      this.preview = undefined;
    } finally {
      this.saving = false;
      this.render();
    }
    if (checkResult) void this.checkPolicy();
  }

  private acceptPolicy(policy: RetentionSettings) {
    this.policy = policy;
    const source = this.overview?.sources.find(source => source.id === this.sourceId);
    if (source) source.retentionDays = policy.days;
  }

  private async checkPolicy(focus = false) {
    if (!this.unconfirmedPolicy || this.checkingPolicy || this.saving || this.preview || this.previewing) return;
    const submittedDays = this.unconfirmedPolicy.days;
    const sourceId = this.sourceId;
    const request = ++this.previewRequest;
    this.checkingPolicy = true;
    this.policyError = '';
    this.policyNotice = '';
    this.render();
    if (focus && this.root.checkVisibility()) this.root.querySelector<HTMLElement>('#retention-title')?.focus({ preventScroll: true });
    try {
      const policy = await this.api<RetentionSettings>(`/storage/retention${sourceId ? `?sourceId=${encodeURIComponent(sourceId)}` : ''}`);
      if (request !== this.previewRequest || sourceId !== this.sourceId) return;
      if (!isRetentionSettings(policy) || (!sourceId && policy.days !== policy.defaultDays)) throw new Error('UNCONFIRMED_RESPONSE');
      this.acceptPolicy(policy);
      this.policyError = '';
      if (policy.days === submittedDays) {
        this.unconfirmedPolicy = undefined;
        const hasNewDraft = this.policyDraft && this.policyValue() !== submittedDays;
        if (!hasNewDraft) this.policyDraft = undefined;
        this.policyNotice = hasNewDraft
          ? t('retention.currentWithDraft', { period: this.retentionLabel(policy.days, policy.defaultDays) })
          : t('retention.currentMatches');
      } else {
        this.unconfirmedPolicy!.checked = true;
        this.policyNotice = t('retention.currentDifferent', { period: this.retentionLabel(policy.days, policy.defaultDays) });
      }
    } catch (error) {
      if (request !== this.previewRequest || sourceId !== this.sourceId) return;
      this.unconfirmedPolicy!.checked = false;
      this.policyError = this.retentionCode(error) === 'SOURCE_NOT_FOUND' ? t('retention.sourceMissing') : t('retention.checkFailed');
    } finally {
      if (request === this.previewRequest && sourceId === this.sourceId) {
        this.checkingPolicy = false;
        this.render();
      }
    }
  }

  private retentionCode(error: unknown) {
    return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  }

  private retentionError(error: unknown) {
    const code = this.retentionCode(error);
    if (code === 'STORAGE_PREVIEW_CHANGED') return t('retention.previewChanged');
    if (code === 'SOURCE_NOT_FOUND') return t('retention.sourceMissing');
    return error instanceof Error ? error.message : t('storage.failed');
  }

  private retentionLabel(days: number | null, defaultDays = this.policy!.defaultDays) {
    const period = (value: number) => value === 0
      ? t('retention.forever') : t('retention.days', { days: value });
    return days === null
      ? t('retention.inherit', { value: period(defaultDays) })
      : period(days);
  }

  private filterSources() {
    const query = this.query.trim().toLocaleLowerCase();
    let matches = 0;
    this.root
      .querySelectorAll<HTMLElement>('[data-storage-row]')
      .forEach((row) => {
        row.hidden = !(row.dataset.storageRow ?? '')
          .toLocaleLowerCase()
          .includes(query);
        if (!row.hidden) matches++;
      });
    const empty = this.root.querySelector<HTMLElement>(
      '[data-storage-no-match]',
    );
    if (empty) empty.hidden = matches > 0 || !query;
  }

  private renderOverview() {
    if (!this.overview)
      return this.failed
        ? ''
        : `<p role="status">${t('storage.measuring')}</p>`;
    const { volume, sources } = this.overview;
    const size = ({ storage }: StorageOverview['sources'][number]) =>
      storage ? storage.dataBytes + storage.mediaBytes : -1;
    const sorted = [...sources].sort(
      (a, b) =>
        (this.sort === 'count'
          ? b.itemCount - a.itemCount
          : size(b) - size(a)) || a.name.localeCompare(b.name),
    );
    const volumeMarkup = volume
      ? `
      <div class="storage-volume-metrics"><strong>${storageSize(volume.availableBytes)}</strong>
        <span>${t('storage.available', { size: storageSize(volume.totalBytes) })}</span>
      </div>
      ${
        volume.blocked && !this.failed
          ? `<div class="storage-warning" role="status"><strong>${t('storage.blocked')}</strong> ${
              volume.blockedReason === 'inodes'
                ? t('storage.freeFiles')
                : t('storage.freeMore', {
                    size: storageSize(
                      Math.max(
                        1,
                        volume.minimumFreeBytes - volume.availableBytes + 1,
                      ),
                    ),
                  })
            }</div>`
          : ''
      }`
      : `<p class="subtle">${t('storage.unknownVolume')}</p>`;
    return `
      <section class="storage-volume"><h3>${t('storage.volume')}</h3>${volumeMarkup}</section>
      <section>
        <div class="storage-section-header">
          <h3 id="storage-sources-title">${t('source.heading')}</h3>
          ${sorted.length ? `
          <label class="search storage-search"><input id="storage-search" type="search" value="${this.escape(this.query)}" aria-label="${t('storage.search')}" placeholder="${t('storage.search')}" /></label>
          <select id="storage-sort" aria-label="${t('storage.sort')}">
            <option value="size" ${this.sort === 'size' ? 'selected' : ''}>${t('storage.sortSize')}</option>
            <option value="count" ${this.sort === 'count' ? 'selected' : ''}>${t('storage.sortCount')}</option>
          </select>` : ''}
        </div>
        ${sorted.length && this.policy ? `<p class="subtle storage-source-hint">${t('storage.sourceHint')}</p>` : ''}
        ${
          sorted.length
            ? `
        <div class="storage-table-wrap" role="region" aria-labelledby="storage-sources-title" tabindex="0"><table class="storage-table">
          <thead><tr><th scope="col">${t('storage.name')}</th><th scope="col">${t('storage.count')}</th>
          <th scope="col">${t('storage.size')}</th>${this.policy ? `<th scope="col">${t('retention.period')}</th>` : ''}</tr></thead>
          <tbody>${sorted
            .map(
              (row) => `
            <tr data-storage-row="${this.escape(row.name)}"><th scope="row"><button type="button" class="text-button" data-storage-source="${this.escape(row.id)}">${this.escape(row.name)}</button></th>
            <td>${row.itemCount.toLocaleString(activeLanguage())}</td>
            <td>${row.storage ? storageSize(size(row)) : `<span class="subtle">${t('storage.measuring')}</span>`}</td>
            ${
              this.policy ? `<td>${this.retentionLabel(row.retentionDays ?? null)}</td>` : ''
            }</tr>
          `,
            )
            .join('')}</tbody>
        </table></div>`
            : `<p class="subtle">${t('empty.noSources')}</p>`
        }
        ${sorted.length ? `<p data-storage-no-match class="subtle" role="status" hidden>${t('empty.noMatch')}</p>` : ''}
      </section>`;
  }

  private renderSource() {
    const source = this.overview?.sources.find(
      ({ id }) => id === this.sourceId,
    );
    const data = this.detail?.storage ?? source?.storage;
    return `
      <button type="button" class="text-button" id="storage-back" ${this.saving ? 'disabled' : ''}>← ${t('storage.back')}</button>
      <h3>${this.escape(source?.name)}</h3>
      ${
        data
          ? `<dl class="storage-breakdown">
        <div><dt>${t('storage.count')}</dt><dd>${source?.itemCount.toLocaleString(activeLanguage()) ?? '—'}</dd></div>
        <div><dt>${t('storage.data')}</dt><dd>${storageSize(data.dataBytes)}</dd></div>
        <div><dt>${t('storage.media')}</dt><dd>${storageSize(data.mediaBytes)}</dd></div>
      </dl><time class="subtle" datetime="${this.escape(data.measuredAt)}">${t('storage.updated', { time: new Date(data.measuredAt).toLocaleString(activeLanguage()) })}</time>`
          : this.failed
            ? ''
            : `<p class="subtle" role="status">${t('storage.measuring')}</p>`
      }
      ${this.renderPolicy()}
      ${
        this.detail?.storage
          ? `<div class="storage-section-header"><h3>${t('storage.large')}</h3></div>
      ${
        this.detail.files.length
          ? `<ul class="storage-files">
        ${this.detail.files
          .map(
            (file) => `<li>
          <span>${this.escape(file.title || (file.itemId ? t('item.untitled') : t('storage.unlinked')))}</span>
          <strong>${storageSize(file.bytes)}</strong>
          ${
            file.itemId
              ? `<button type="button" class="text-button" data-storage-item="${this.escape(file.itemId)}"
            aria-label="${this.escape(t('storage.previewItem', { title: file.title || t('item.untitled') }))}">${t('storage.preview')}</button>`
              : ''
          }
        </li>`,
          )
          .join('')}
      </ul>`
          : `<p class="subtle">${t('storage.noFiles')}</p>`
      }`
          : ''
      }`;
  }
}
