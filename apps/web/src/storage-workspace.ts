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

export class StorageWorkspace {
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
  private draftDays: number | null | undefined;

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
      if (
        !(event.target instanceof HTMLInputElement) ||
        event.target.id !== 'storage-search'
      )
        return;
      this.query = event.target.value;
      this.filterSources();
    });
    root.addEventListener('change', (event) => {
      const target = event.target;
      if (
        target instanceof HTMLSelectElement &&
        target.dataset.storageRetention
      ) {
        void this.saveSourceRetention(target);
        return;
      }
      if ((event.target as HTMLElement).id === 'retention-mode') {
        const select = event.target as HTMLSelectElement;
        const days = root.querySelector<HTMLInputElement>('#retention-days')!;
        days.hidden = select.value !== 'days';
        days.required = select.value === 'days';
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
        this.preview = undefined;
        this.draftDays = undefined;
        this.render();
        return;
      }
      if (button.id === 'retention-confirm') {
        void this.applyPolicy();
        return;
      }
      const sourceId = button.dataset.storageSource;
      if (sourceId) {
        this.sourceId = sourceId;
        this.detail = undefined;
        this.policy = undefined;
        this.policyError = '';
        this.preview = undefined;
        this.draftDays = undefined;
        void this.refresh(true);
        this.root.querySelector<HTMLButtonElement>('#storage-back')?.focus();
      } else if (button.id === 'storage-back') {
        const previous = this.sourceId;
        this.sourceId = '';
        this.detail = undefined;
        this.policy = undefined;
        this.policyError = '';
        this.preview = undefined;
        this.draftDays = undefined;
        void this.refresh(true);
        this.root
          .querySelector<HTMLButtonElement>(
            `[data-storage-source="${CSS.escape(previous)}"]`,
          )
          ?.focus();
      } else if (button.id === 'storage-refresh') {
        void this.refresh(true);
      } else if (button.dataset.storageItem) {
        void this.openItem(button.dataset.storageItem, button);
      }
    });
  }

  async refresh(force = false) {
    if (
      this.saving ||
      (!force &&
        (this.preview ||
          this.loading ||
          this.root.contains(document.activeElement)))
    )
      return;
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
        this.api<RetentionSettings>('/storage/retention'),
      ]);
      if (request !== this.request) return;
      this.overview = overview;
      this.detail = detail;
      this.policy = Number.isInteger(policy.defaultDays) ? policy : undefined;
      if (sourceId && !overview.sources.some(({ id }) => id === sourceId))
        this.sourceId = '';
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
        <button type="button" id="storage-refresh" class="button secondary">${t('storage.refresh')}</button>
      </div>
      <div class="storage-body">
        ${this.failed ? `<p class="settings-error" role="alert">${t('storage.failed')}</p>` : ''}
        ${this.renderPolicy()}
        ${this.sourceId ? this.renderSource() : this.renderOverview()}
      </div>`;
    this.filterSources();
    if (focused?.id)
      this.root
        .querySelector<HTMLElement>(`#${CSS.escape(focused.id)}`)
        ?.focus({ preventScroll: true });
    else if (focused?.dataset.storageItem)
      this.root
        .querySelector<HTMLElement>(
          `[data-storage-item="${CSS.escape(focused.dataset.storageItem)}"]`,
        )
        ?.focus({ preventScroll: true });
  }

  private renderPolicy() {
    if (!this.policy || this.sourceId) return '';
    const value =
      this.draftDays === undefined ? this.policy.days : this.draftDays;
    const label = value === null ? 'inherit' : value === 0 ? 'forever' : 'days';
    return `<section class="storage-policy">
      <h3>${t('retention.default')}</h3>
      <form data-retention-form class="storage-policy-controls">
        <select id="retention-mode" aria-label="${t('retention.period')}" ${this.saving || this.preview ? 'disabled' : ''}>
          <option value="forever" ${label === 'forever' ? 'selected' : ''}>${t('retention.forever')}</option>
          <option value="days" ${label === 'days' ? 'selected' : ''}>${t('retention.custom')}</option>
        </select>
        <input id="retention-days" aria-label="${t('retention.dayCount')}" type="number" min="1" max="36500" step="1" value="${value && value > 0 ? value : 30}" ${label === 'days' ? 'required' : 'hidden'} ${this.saving || this.preview ? 'disabled' : ''}>
        <button class="button secondary" type="submit" ${this.saving || this.preview ? 'disabled' : ''}>${t('retention.preview')}</button>
      </form>
      ${this.policyError ? `<p class="settings-error" role="alert">${this.escape(this.policyError)}</p>` : ''}
      ${
        this.preview
          ? `<div class="storage-policy-confirm" role="status">
        <p>${t('retention.impact', { sources: this.preview.sourceCount, count: this.preview.itemCount, protected: this.preview.protectedCount })}</p>
        <p>${t((this.draftDays ?? this.policy.defaultDays) === 0 ? 'retention.keep' : 'retention.irreversible')}</p>
        <div><button type="button" class="button secondary" id="retention-cancel" ${this.saving ? 'disabled' : ''}>${t('cancel')}</button>
        <button type="button" class="button destructive" id="retention-confirm" ${this.saving ? 'disabled' : ''}>${t('retention.confirm')}</button></div>
      </div>`
          : ''
      }
      ${this.policy.lastRunAt ? `<p class="subtle">${t('retention.lastRun', { time: new Date(this.policy.lastRunAt).toLocaleString(activeLanguage()), count: this.policy.lastDeleted })}</p>` : ''}
      ${this.policy.pendingMediaCount > 0 ? `<p class="subtle">${t('retention.pendingMedia', { count: this.policy.pendingMediaCount })}</p>` : ''}
    </section>`;
  }

  private async previewPolicy() {
    if (this.saving) return;
    const mode =
      this.root.querySelector<HTMLSelectElement>('#retention-mode')!.value;
    const value = Number(
      this.root.querySelector<HTMLInputElement>('#retention-days')!.value,
    );
    const days = mode === 'inherit' ? null : mode === 'forever' ? 0 : value;
    this.draftDays = days;
    this.preview = undefined;
    this.saving = true;
    this.policyError = '';
    this.render();
    try {
      this.preview = await this.api('/storage/retention/preview', 'POST', {
        days,
      });
    } catch (error) {
      this.policyError =
        error instanceof Error ? error.message : t('storage.failed');
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private async applyPolicy() {
    if (this.saving || !this.preview) return;
    this.saving = true;
    this.policyError = '';
    const token = this.preview.token;
    this.render();
    try {
      this.policy = await this.api('/storage/retention', 'PUT', { token });
      this.preview = undefined;
      this.draftDays = undefined;
    } catch (error) {
      this.policyError =
        error instanceof Error ? error.message : t('storage.failed');
      this.preview = undefined;
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private renderSourceRetention(row: StorageOverview['sources'][number]) {
    const days = row.retentionDays ?? null;
    const inherited =
      this.policy!.defaultDays === 0
        ? t('retention.forever')
        : t('retention.days', { days: this.policy!.defaultDays });
    const choices = [
      ...new Set([0, 30, 90, 180, 365, ...(days === null ? [] : [days])]),
    ].sort((a, b) => a - b);
    return `<select data-storage-retention="${this.escape(row.id)}" aria-label="${this.escape(t('retention.edit', { name: row.name }))}" ${this.saving || this.preview ? 'disabled' : ''}>
      <option value="inherit" ${days === null ? 'selected' : ''}>${t('retention.inherit', { value: inherited })}</option>
      ${choices.map((value) => `<option value="${value}" ${days === value ? 'selected' : ''}>${value === 0 ? t('retention.forever') : t('retention.days', { days: value })}</option>`).join('')}
    </select>`;
  }

  private async saveSourceRetention(select: HTMLSelectElement) {
    const sourceId = select.dataset.storageRetention!;
    const source = this.overview?.sources.find((row) => row.id === sourceId);
    if (!source || !this.policy) return;
    const previous = source.retentionDays ?? null;
    const days = select.value === 'inherit' ? null : Number(select.value);
    if (this.saving) {
      select.value = previous === null ? 'inherit' : String(previous);
      return;
    }
    this.saving = true;
    this.policyError = '';
    select.disabled = true;
    try {
      const preview = await this.api<RetentionPreview>(
        '/storage/retention/preview',
        'POST',
        { sourceId, days },
      );
      const effective = days ?? this.policy.defaultDays;
      if (
        effective > 0 &&
        !window.confirm(
          [
            source.name,
            t('retention.days', { days: effective }),
            t('retention.impact', {
              sources: preview.sourceCount,
              count: preview.itemCount,
              protected: preview.protectedCount,
            }),
            t('retention.irreversible'),
          ].join('\n'),
        )
      )
        return;
      await this.api('/storage/retention', 'PUT', { token: preview.token });
      source.retentionDays = days;
    } catch (error) {
      this.policyError =
        error instanceof Error ? error.message : t('storage.failed');
    } finally {
      this.saving = false;
      this.render();
      this.root
        .querySelector<HTMLSelectElement>(
          `[data-storage-retention="${CSS.escape(sourceId)}"]`,
        )
        ?.focus();
    }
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
          <h3>${t('source.heading')}</h3>
          <label class="search storage-search"><input id="storage-search" type="search" value="${this.escape(this.query)}" aria-label="${t('source.searchPlaceholder')}" placeholder="${t('source.searchPlaceholder')}" /></label>
          <select id="storage-sort" aria-label="${t('storage.sort')}">
            <option value="size" ${this.sort === 'size' ? 'selected' : ''}>${t('storage.sortSize')}</option>
            <option value="count" ${this.sort === 'count' ? 'selected' : ''}>${t('storage.sortCount')}</option>
          </select>
        </div>
        ${
          sorted.length
            ? `
        <div class="storage-table-wrap"><table class="storage-table">
          <thead><tr><th scope="col">${t('storage.name')}</th><th scope="col">${t('storage.count')}</th>
          <th scope="col">${t('storage.size')}</th>${this.policy ? `<th scope="col">${t('retention.period')}</th>` : ''}</tr></thead>
          <tbody>${sorted
            .map(
              (row) => `
            <tr data-storage-row="${this.escape(row.name)}"><th scope="row"><button type="button" class="text-button" data-storage-source="${this.escape(row.id)}">${this.escape(row.name)}</button></th>
            <td>${row.itemCount.toLocaleString(activeLanguage())}</td>
            <td>${row.storage ? storageSize(size(row)) : `<span class="subtle">${t('storage.measuring')}</span>`}</td>
            ${
              this.policy ? `<td>${this.renderSourceRetention(row)}</td>` : ''
            }</tr>
          `,
            )
            .join('')}</tbody>
        </table></div>`
            : `<p class="subtle">${t('empty.noSources')}</p>`
        }
        <p data-storage-no-match class="subtle" role="status" hidden>${t('empty.noMatch')}</p>
      </section>`;
  }

  private renderSource() {
    const source = this.overview?.sources.find(
      ({ id }) => id === this.sourceId,
    );
    const data = this.detail?.storage ?? source?.storage;
    return `
      <button type="button" class="text-button" id="storage-back">← ${t('storage.back')}</button>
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
