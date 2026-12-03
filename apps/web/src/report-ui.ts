import { t, activeLanguage } from './i18n';
import type {
  Source,
  SourceSummary,
} from '@omniweaver/collector-engine/contracts';
import {
  openEndpointEditor,
  reportAddress,
  reportIcon,
  ingressIcon,
  copyReportAddress,
  confirmReportAction,
  tokenMarkup,
} from './report-editor';
import type {
  ReportApi,
  Escape,
  ReportEndpoint,
  EndpointCatalog,
} from './report-editor';

const plus = () => reportIcon('<path d="M12 5v14M5 12h14"/>');
const back = () => reportIcon('<path d="m10 6-6 6 6 6M4 12h16"/>');
const copy = () =>
  reportIcon(
    '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V3H3v13h5"/>',
  );
const status = (enabled: boolean) =>
  `<span class="report-badge ${enabled ? 'is-active' : ''}"><i></i>${t(enabled ? 'reports.active' : 'reports.paused')}</span>`;
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : t('reports.loadFailed');
interface Receipt {
  id: string;
  status: string;
  attempts: number;
  error: string | null;
  retry_scheduled: boolean;
  next_attempt_at: string;
  received_at: string;
  delivered: number | string;
  parsed_count: number | null;
  reprocessed_from: string | null;
  deliveries:
    | {
        sourceId: string;
        sourceName: string;
        status: string;
        itemCount: number | null;
        error: string | null;
      }[]
    | null;
}

function receiptRow(receipt: Receipt, e: Escape) {
  const formatTime = (time: string) =>
    new Date(time).toLocaleString(
      activeLanguage() === 'en' ? 'en-US' : 'zh-CN',
    );
  const deliveries = (receipt.deliveries ?? [])
    .map((delivery) => {
      const detail =
        delivery.status === 'skipped'
          ? t('reports.deliveryRebound')
          : delivery.error
            ? delivery.error
            : delivery.itemCount == null
              ? t('reports.countUnknown')
              : t('reports.writtenCount', { count: delivery.itemCount });
      return `<small>${e(delivery.sourceName)}：${e(detail)}</small>`;
    })
    .join('');
  return `<tr>
    <td><time>${e(formatTime(receipt.received_at))}</time><small>${e(receipt.id.slice(0, 8))}</small>
      ${receipt.reprocessed_from ? `<small>${e(t('reports.reprocessedFrom', { id: receipt.reprocessed_from.slice(0, 8) }))}</small>` : ''}</td>
    <td><span class="report-receipt-status is-${e(receipt.status)}">${t('reports.status.' + receipt.status)}</span>
      <small>${e(receipt.parsed_count == null ? t('reports.countUnknown') : t('reports.parsedCount', { count: receipt.parsed_count }))}</small>
      ${receipt.error ? `<small>${e(receipt.error)}</small>` : ''}
      ${receipt.retry_scheduled ? `<small>${e(t('reports.nextRetry', { time: formatTime(receipt.next_attempt_at) }))}</small>` : ''}</td>
    <td>${e(receipt.delivered)} ${t('reports.sourcesUnit')}${deliveries}</td>
    <td>${receipt.status === 'failed' ? `<button class="button secondary" data-retry="${e(receipt.id)}">${t('report.retry')}</button>` : ''}
      ${['failed', 'succeeded'].includes(receipt.status) ? `<button class="button secondary" data-reprocess="${e(receipt.id)}" title="${t('reports.reprocessHint')}">${t('reports.reprocess')}</button>` : ''}</td>
    </tr>`;
}

export class ReportWorkspace {
  private catalog: EndpointCatalog = { items: [] };
  private sources: SourceSummary[] = [];
  private selected?: string;
  private tab: 'overview' | 'receipts' | 'test' = 'overview';
  private loaded = false;
  private generation = 0;
  private samples = new Map<
    string,
    {
      revision: number;
      intro: Element;
      form: HTMLFormElement;
    }
  >();
  constructor(
    private root: HTMLElement,
    private api: ReportApi,
    private reload: () => Promise<unknown>,
    private escape: Escape,
  ) {}

  async show() {
    if (this.loaded) return;
    this.root.innerHTML = `<p class="report-empty" role="status">${t('data.loading')}</p>`;
    try {
      const [catalog, sources] = await Promise.all([
        this.api<EndpointCatalog>('/report-endpoints'),
        this.api<SourceSummary[]>('/sources'),
      ]);
      if (!Array.isArray(catalog.items) || !Array.isArray(sources))
        throw new Error(t('reports.loadFailed'));
      this.catalog = catalog;
      for (const id of this.samples.keys())
        if (!catalog.items.some((item) => item.id === id))
          this.samples.delete(id);
      this.sources = sources;
      this.loaded = true;
      this.list();
    } catch (failure) {
      this.loaded = false;
      this.root.innerHTML = `<div class="report-empty"><p role="alert">${this.escape(errorText(failure))}</p><button class="button secondary" data-reload>${t('reports.refresh')}</button></div>`;
      this.root
        .querySelector('[data-reload]')!
        .addEventListener('click', () => void this.show());
    }
  }
  private bound(id: string) {
    return this.sources.filter((s) => s.report?.endpointId === id);
  }
  private notice(message = '') {
    const node = this.root.querySelector<HTMLElement>('[data-notice]');
    if (node) node.textContent = message;
  }
  private async action(button: HTMLButtonElement, run: () => Promise<void>) {
    if (button.disabled) return;
    button.disabled = true;
    this.notice();
    try {
      await run();
    } catch (failure) {
      this.notice(errorText(failure));
    } finally {
      button.disabled = false;
    }
  }
  private list() {
    this.selected = undefined;
    this.generation++;
    const e = this.escape;
    this.root.innerHTML = `<header class="report-page-head"><div><h2>${t('report.endpoints')}</h2><p>${t('reports.pageHint')}</p></div><div class="report-header-actions"><button class="report-icon-button" data-reload-list aria-label="${t('reports.refresh')}" title="${t('reports.refresh')}">${reportIcon('<path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 14 5M4 13a8 8 0 0 0 14 5"/>')}</button>${this.catalog.items.length ? `<button class="button primary" data-create>${plus()}${t('reports.create')}</button>` : ''}</div></header>
      <p class="report-error" role="alert" data-notice></p>
      ${this.catalog.items.length ? `<div class="report-list">${this.catalog.items.map((item) => `<article class="report-list-row"><div class="report-list-icon">${ingressIcon()}</div><div class="report-list-main"><button class="report-name" data-open="${item.id}">${e(item.name)}</button><p>${e(item.description || t('reports.noDescription'))}</p><span class="report-muted">${t('reports.boundCount', { count: this.bound(item.id).length })} <span aria-hidden="true">·</span> ${e(this.authLabel(item))}</span><div class="report-list-url"><span>${item.mode === 'dynamic' ? 'HTTP' : 'POST'}</span><code>${e(reportAddress(item.id))}</code></div></div>${status(item.enabled)}<button class="button secondary" data-list-copy="${item.id}">${copy()}${t('reports.copyAddress')}</button><button class="report-icon-button" data-open="${item.id}" aria-label="${e(t('reports.openNamed', { name: item.name }))}">${reportIcon('<path d="m9 5 7 7-7 7"/>')}</button></article>`).join('')}</div>` : `<div class="report-empty"><div class="report-empty-icon">${ingressIcon()}</div><h3>${t('reports.emptyTitle')}</h3><p>${t('reports.emptyHint')}</p><button class="button primary" data-create>${plus()}${t('reports.create')}</button></div>`}
      <div class="report-flow"><span><b>1</b>${t('reports.flowCreate')}</span><span>→</span><span><b>2</b>${t('reports.flowConnect')}</span><span>→</span><span><b>3</b>${t('reports.flowSource')}</span></div>`;
    this.root
      .querySelector('[data-reload-list]')!
      .addEventListener('click', () => {
        this.loaded = false;
        void this.show();
      });
    this.root
      .querySelectorAll<HTMLButtonElement>('[data-create]')
      .forEach((button) =>
        button.addEventListener(
          'click',
          () =>
            void this.action(button, async () => {
              const saved = await openEndpointEditor(
                this.api,
                e,
                this.catalog.items,
              );
              if (!saved) return;
              this.catalog.items.push(saved.endpoint);
              this.detail(saved.endpoint.id, saved.token, true);
            }),
        ),
      );
    this.root
      .querySelectorAll<HTMLButtonElement>('[data-list-copy]')
      .forEach((button) =>
        button.addEventListener(
          'click',
          () =>
            void this.action(button, () =>
              copyReportAddress(button, button.dataset.listCopy!),
            ),
        ),
      );
    this.root
      .querySelectorAll<HTMLButtonElement>('[data-open]')
      .forEach((button) =>
        button.addEventListener('click', () =>
          this.detail(button.dataset.open!),
        ),
      );
  }
  private authLabel(item: ReportEndpoint) {
    return item.authMode === 'none'
      ? t('reports.noToken')
      : item.authMode === 'hmac-sha1'
        ? 'HMAC-SHA1'
        : 'Bearer Token';
  }
  private detail(id: string, token?: string, created = false) {
    const item = this.catalog.items.find((item) => item.id === id)!;
    this.selected = id;
    this.tab = 'overview';
    this.generation++;
    const e = this.escape;
    this.root.innerHTML = `<button class="report-back" data-back>${back()}${t('reports.allEndpoints')}</button>
      <header class="report-page-head"><div><div class="report-title-line"><h2>${e(item.name)}</h2>${status(item.enabled)}</div><p>${e(item.description || t('reports.noDescription'))}</p></div><div class="report-header-actions"><button class="button secondary" data-edit>${t('reports.edit')}</button><button class="report-icon-button" data-toggle aria-label="${t(item.enabled ? 'reports.pause' : 'reports.resume')}" title="${t(item.enabled ? 'reports.pause' : 'reports.resume')}">${item.enabled ? reportIcon('<path d="M8 5v14M16 5v14"/>') : reportIcon('<path d="m8 5 11 7-11 7Z"/>')}</button></div></header>
      ${created ? `<p class="report-success" role="status">${t('reports.createdHint')}</p>` : ''}
      ${tokenMarkup(token, e)}
      <p class="report-error" role="alert" data-notice></p>
      <nav class="report-tabs" role="tablist" aria-label="${t('reports.endpointSections')}">${(['overview', 'receipts', 'test'] as const).map((tab) => `<button role="tab" id="report-tab-${tab}" aria-controls="report-content" aria-selected="${tab === 'overview'}" tabindex="${tab === 'overview' ? 0 : -1}" data-tab="${tab}">${t('reports.tab.' + tab)}</button>`).join('')}</nav><section id="report-content" role="tabpanel" aria-labelledby="report-tab-overview"></section>`;
    this.root
      .querySelector('[data-back]')!
      .addEventListener('click', () => this.list());
    this.root.querySelector<HTMLButtonElement>('[data-edit]')!.addEventListener(
      'click',
      (event) =>
        void this.action(event.currentTarget as HTMLButtonElement, async () => {
          const saved = await openEndpointEditor(
            this.api,
            e,
            this.catalog.items,
            item,
          );
          if (saved) {
            Object.assign(item, saved.endpoint);
            this.samples.delete(id);
            this.detail(id, saved.token);
          }
        }),
    );
    this.root
      .querySelector<HTMLButtonElement>('[data-toggle]')!
      .addEventListener(
        'click',
        (event) =>
          void this.action(
            event.currentTarget as HTMLButtonElement,
            async () => {
              const { endpoint } = await this.api<{ endpoint: ReportEndpoint }>(
                `/report-endpoints/${id}`,
                {
                  method: 'PATCH',
                  body: JSON.stringify({ enabled: !item.enabled }),
                },
              );
              Object.assign(item, endpoint);
              this.detail(id);
            },
          ),
      );
    const tabs = [
      ...this.root.querySelectorAll<HTMLButtonElement>('[data-tab]'),
    ];
    const selectTab = (button: HTMLButtonElement) => {
      this.tab = button.dataset.tab as typeof this.tab;
      tabs.forEach((tab) => {
        tab.setAttribute('aria-selected', String(tab === button));
        tab.tabIndex = tab === button ? 0 : -1;
      });
      this.root
        .querySelector('#report-content')!
        .setAttribute('aria-labelledby', button.id);
      this.content(item);
    };
    tabs.forEach((button, index) => {
      button.addEventListener('click', () => selectTab(button));
      button.addEventListener('keydown', (event) => {
        const next =
          event.key === 'ArrowRight'
            ? (index + 1) % tabs.length
            : event.key === 'ArrowLeft'
              ? (index + tabs.length - 1) % tabs.length
              : event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? tabs.length - 1
                  : -1;
        if (next < 0) return;
        event.preventDefault();
        tabs[next].focus();
        selectTab(tabs[next]);
      });
    });
    this.content(item);
  }
  private content(item: ReportEndpoint) {
    const generation = ++this.generation;
    const area = this.root.querySelector<HTMLElement>('#report-content')!;
    const e = this.escape;
    if (this.tab === 'overview') {
      const sources = this.bound(item.id);
      area.innerHTML = `<div class="report-address-card"><div class="report-section-title"><div><span class="report-eyebrow">${t('reports.senderSetup')}</span><h3>${t('reports.reportAddress')}</h3></div><button class="button primary" data-copy>${copy()}${t('reports.copyAddress')}</button></div><div class="report-url"><span>${item.mode === 'dynamic' ? 'HTTP' : 'POST'}</span><code>${e(reportAddress(item.id))}</code></div><p class="report-muted">${t(item.mode === 'dynamic' ? 'reports.modeDynamic' : 'reports.modeAsync')}</p><p class="report-muted">${t(item.authMode === 'none' ? 'reports.senderHint' : item.authMode === 'hmac-sha1' ? 'reports.senderHmac' : 'reports.senderBearer')}</p></div>
        <section class="report-source-section"><div class="report-section-title"><div><h3>${t('reports.linkedSources')} <span class="report-count">${sources.length}</span></h3><p>${t('reports.sourcesHint')}</p></div><button class="button secondary" data-add-source>${plus()}${t('reports.addSource')}</button></div>
        ${sources.length ? `<div class="report-linked-list">${sources.map((source) => `<div><span>${e(source.name)}</span><span class="report-muted">${t(source.enabled ? 'reports.deliveryOn' : 'reports.deliveryOff')}</span></div>`).join('')}</div>` : `<div class="report-source-empty"><strong>${t('reports.noSources')}</strong><p>${t('reports.noSourcesHint')}</p></div>`}</section>
        <details class="report-danger"><summary>${t('reports.moreActions')}</summary><div><p>${t('reports.deleteHint')}</p><button class="button danger-outline" data-delete>${t('report.deleteEndpoint')}</button>${item.authMode !== 'none' ? `<button class="button secondary" data-rotate>${t('report.rotateToken')}</button>` : ''}</div></details>`;
      const copyButton = area.querySelector<HTMLButtonElement>('[data-copy]')!;
      copyButton.addEventListener(
        'click',
        () =>
          void this.action(copyButton, () =>
            copyReportAddress(copyButton, item.id),
          ),
      );
      const add = area.querySelector<HTMLButtonElement>('[data-add-source]')!;
      add.addEventListener(
        'click',
        () => void this.action(add, () => this.addSource(item)),
      );
      area.querySelector<HTMLButtonElement>('[data-delete]')!.addEventListener(
        'click',
        (event) =>
          void this.action(
            event.currentTarget as HTMLButtonElement,
            async () => {
              if (
                !(await confirmReportAction(
                  t('report.deleteEndpoint'),
                  t('reports.deleteConfirm', { name: item.name }),
                  t('report.deleteEndpoint'),
                  e,
                  true,
                ))
              )
                return;
              await this.api(`/report-endpoints/${item.id}`, {
                method: 'DELETE',
              });
              this.catalog.items = this.catalog.items.filter(
                (endpoint) => endpoint.id !== item.id,
              );
              this.samples.delete(item.id);
              this.list();
            },
          ),
      );
      area.querySelector<HTMLButtonElement>('[data-rotate]')?.addEventListener(
        'click',
        (event) =>
          void this.action(
            event.currentTarget as HTMLButtonElement,
            async () => {
              if (
                !(await confirmReportAction(
                  t('report.rotateToken'),
                  t('reports.rotateConfirm'),
                  t('report.rotateToken'),
                  e,
                ))
              )
                return;
              const saved = await this.api<{ token: string }>(
                `/report-endpoints/${item.id}/token`,
                { method: 'POST' },
              );
              this.detail(item.id, saved.token);
            },
          ),
      );
    } else if (this.tab === 'receipts') {
      area.innerHTML = `<div class="report-section-title report-receipt-head"><div><h3>${t('reports.tab.receipts')}</h3><p>${t('reports.receiptsHint')}</p></div><button class="button secondary" data-refresh>${t('reports.refresh')}</button></div><div data-receipts aria-live="polite">${t('data.loading')}</div>`;
      const load = async () => {
        const receipts = await this.api<{ items: Receipt[] }>(
          `/report-endpoints/${item.id}/receipts`,
        );
        if (generation !== this.generation) return;
        const target = area.querySelector<HTMLElement>('[data-receipts]')!;
        target.innerHTML = receipts.items.length
          ? `<div class="report-table-scroll"><table class="report-receipt-table"><thead><tr><th>${t('reports.receivedAt')}</th><th>${t('reports.processStatus')}</th><th>${t('reports.deliveryCount')}</th><th></th></tr></thead><tbody>${receipts.items.map((receipt) => receiptRow(receipt, e)).join('')}</tbody></table></div>`
          : `<div class="report-empty report-empty-compact"><h3>${t('reports.waitingTitle')}</h3><p>${t('reports.waitingHint')}</p></div>`;
        target
          .querySelectorAll<HTMLButtonElement>('[data-retry]')
          .forEach((button) =>
            button.addEventListener(
              'click',
              () =>
                void this.action(button, async () => {
                  await this.api(
                    `/report-receipts/${button.dataset.retry}/retry`,
                    { method: 'POST' },
                  );
                  await load();
                }),
            ),
          );
        target
          .querySelectorAll<HTMLButtonElement>('[data-reprocess]')
          .forEach((button) =>
            button.addEventListener(
              'click',
              () =>
                void this.action(button, async () => {
                  await this.api(
                    `/report-receipts/${button.dataset.reprocess}/reprocess`,
                    { method: 'POST' },
                  );
                  await load();
                }),
            ),
          );
      };
      area
        .querySelector<HTMLButtonElement>('[data-refresh]')!
        .addEventListener(
          'click',
          (event) =>
            void this.action(event.currentTarget as HTMLButtonElement, load),
        );
      void load().catch((error) => {
        if (generation === this.generation) this.notice(errorText(error));
      });
    } else {
      const cached = this.samples.get(item.id);
      if (cached?.revision === item.revision) {
        area.replaceChildren(cached.intro, cached.form);
        return;
      }
      area.innerHTML = `<div class="report-test-intro"><h3>${t('reports.tab.test')}</h3><p>${t('reports.testHint')}</p></div><form class="report-test-form report-form">
        ${item.mode === 'dynamic' ? `<label>${t('reports.method')}<input name="method" value="POST" maxlength="24" spellcheck="false"></label><label>${t('reports.query')}<input name="queryString" maxlength="8192" spellcheck="false"></label><label>Content-Encoding<input name="contentEncoding" maxlength="256" spellcheck="false"></label><label class="report-check"><input type="checkbox" name="binary">${t('reports.sampleBase64')}</label>` : ''}
        <label>Content-Type<input name="contentType" value="application/json" maxlength="256" spellcheck="false"></label>
        ${item.parserHeaders.map((name) => `<label>${e(name)}<input data-sample-header="${e(name)}" maxlength="1024" spellcheck="false"></label>`).join('')}
        <label>${t('report.sample')}<textarea class="report-code" name="sample" rows="9" spellcheck="false" placeholder="${e('{"id":"event-1","message":"Build complete"}')}"></textarea></label>
        <div><button class="button primary" type="submit">${t('reports.runTest')}</button></div><p role="alert" class="report-error" data-test-error></p><pre class="report-test-result" aria-live="polite" hidden></pre></form>`;
      const form = area.querySelector<HTMLFormElement>('form')!;
      this.samples.set(item.id, {
        revision: item.revision,
        intro: area.firstElementChild!,
        form,
      });
      form.addEventListener('input', () => {
        form.querySelector<HTMLElement>('pre')!.hidden = true;
        form.querySelector('[data-test-error]')!.textContent = '';
      });
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const button = form.querySelector<HTMLButtonElement>('[type=submit]')!;
        void this.action(button, async () => {
          const error = form.querySelector<HTMLElement>('[data-test-error]')!;
          const output = form.querySelector<HTMLElement>('pre')!;
          error.textContent = '';
          output.hidden = true;
          const controls = [
            ...form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
              'input,textarea',
            ),
          ];
          const disabled = controls.map((control) => control.disabled);
          const label = button.textContent;
          try {
            const fields = new FormData(form);
            const headers = Object.fromEntries(
              [
                ...form.querySelectorAll<HTMLInputElement>(
                  '[data-sample-header]',
                ),
              ]
                .filter((input) => input.value !== '')
                .map((input) => [input.dataset.sampleHeader!, input.value]),
            );
            controls.forEach((control) => (control.disabled = true));
            form.setAttribute('aria-busy', 'true');
            button.textContent = t('reports.testing');
            const parsed = await this.api(
              `/report-endpoints/${item.id}/sample?input=request`,
              {
                method: 'POST',
                body: JSON.stringify({
                  ...(fields.has('binary')
                    ? { bodyBase64: fields.get('sample') }
                    : { rawText: fields.get('sample') }),
                  contentType: fields.get('contentType'),
                  headers,
                  ...(item.mode === 'dynamic'
                    ? {
                        method: String(fields.get('method'))
                          .trim()
                          .toUpperCase(),
                        queryString: String(fields.get('queryString')).replace(
                          /^\?/,
                          '',
                        ),
                        contentEncoding: fields.get('contentEncoding'),
                      }
                    : {}),
                }),
              },
            );
            output.textContent = JSON.stringify(parsed, null, 2);
            output.hidden = false;
          } catch (failure) {
            error.textContent =
              errorText(failure) === 'INVALID_JSON'
                ? t('reports.invalidJson')
                : errorText(failure);
          } finally {
            controls.forEach(
              (control, index) => (control.disabled = disabled[index]),
            );
            form.removeAttribute('aria-busy');
            button.textContent = label;
          }
        });
      });
    }
  }
  private async addSource(item: ReportEndpoint) {
    try {
      const saved = await openReportDialog(
        this.api,
        this.reload,
        this.escape,
        undefined,
        item.id,
      );
      if (!saved) return;
      this.sources = await this.api<SourceSummary[]>('/sources');
      if (this.selected === item.id) this.detail(item.id);
    } catch (failure) {
      this.notice(errorText(failure));
    }
  }
}

// Source creation handles source identity and filtering; endpoint editing has its own compact dialog.
export function openReportDialog(
  api: ReportApi,
  reload: () => Promise<unknown>,
  escape: Escape,
  sourceId?: string,
  endpointId?: string,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'report-modal report-source-editor';
    dialog.setAttribute('aria-labelledby', 'report-source-heading');
    const trigger = document.activeElement as HTMLElement | null;
    const reads = new AbortController();
    let saved = false;
    let closeDialog = async () => dialog.close();
    dialog.addEventListener('click', (event) => {
      if ((event.target as Element).closest('[data-close]')) void closeDialog();
    });
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      void closeDialog();
    });
    dialog.addEventListener(
      'close',
      () => {
        reads.abort();
        dialog.querySelector('form')?.reset();
        dialog.remove();
        if (trigger?.isConnected) trigger.focus();
        if (saved) void reload();
        resolve(saved);
      },
      { once: true },
    );
    function render(source?: Source, initialCatalog?: EndpointCatalog) {
      const catalog: EndpointCatalog = initialCatalog ?? { items: [] };
      dialog.innerHTML = `<form class="report-form"><header class="report-modal-header"><div><span class="report-eyebrow">${t('report.type')}</span><h2 id="report-source-heading">${t(source ? 'reports.editSource' : 'reports.addSource')}</h2></div><button type="button" class="report-icon-button" data-close aria-label="${t('report.close')}">×</button></header><div class="report-modal-body">
      <label>${t('report.sourceName')}<input name="name" required maxlength="200" value="${escape(source?.name)}" placeholder="${t('reports.sourceNamePlaceholder')}" autofocus></label>
      <label>${t('report.description')}<textarea aria-label="${t('report.description')}" name="description" rows="2" maxlength="4000">${escape(source?.description)}</textarea></label>
      <label>${t('content.defaultKind')}<select name="contentKind">${(['document', 'message', 'record'] as const).map((kind) => `<option value="${kind}" ${kind === (source?.contentKind ?? 'document') ? 'selected' : ''}>${t(`content.${kind}`)}</option>`).join('')}</select></label>
      <div class="report-endpoint-choice"><label>${t('report.endpoint')}<select name="endpointId" aria-label="${t('report.endpoint')}" required disabled><option value="${escape(source?.report?.endpointId ?? endpointId ?? '')}">${t('data.loading')}</option></select></label><button class="button secondary" type="button" data-new-endpoint disabled>${plus()}${t('reports.create')}</button></div>
      <div data-catalog-feedback><p class="report-muted" role="status" data-catalog-status></p><button type="button" class="button secondary" data-catalog-retry hidden>${t('report.retry')}</button><details class="report-advanced" data-catalog-details hidden><summary>${t('repair.technical')}</summary><pre data-catalog-error></pre></details></div>
      <div data-endpoint-summary class="report-muted"></div>
      <div class="report-source-address" data-source-address hidden><div class="report-section-title"><strong>${t('reports.reportAddress')}</strong><button class="button secondary" type="button" data-copy-source>${copy()}${t('reports.copyAddress')}</button></div><code data-source-url></code></div><div data-token></div>
      <details class="report-advanced" ${source?.report?.filterCode ? 'open' : ''}><summary>${t('reports.sourceFilter')}</summary><div><p class="report-muted">${t('reports.sourceFilterHint')}</p><label>${t('reports.filterCode')}<textarea aria-label="${t('reports.filterCode')}" class="report-code" name="filterCode" rows="5" spellcheck="false" placeholder="export default (item: any) => item.extra?.environment === 'production';">${escape(source?.report?.filterCode)}</textarea></label></div></details>
      <label class="report-check"><input name="enabled" type="checkbox" ${source?.enabled === false ? '' : 'checked'}>${t('report.enabled')}</label><p class="report-error" role="alert" data-error></p>
      ${!source ? `<details class="report-advanced"><summary>${t('retention.period')}</summary><select name="retention" aria-label="${t('retention.period')}"><option value="inherit">${t('retention.inheritDefault')}</option><option value="0">${t('retention.forever')}</option><option value="30">${t('retention.days', { days: 30 })}</option><option value="90">${t('retention.days', { days: 90 })}</option><option value="180">${t('retention.days', { days: 180 })}</option><option value="365">${t('retention.days', { days: 365 })}</option></select></details>` : ''}
      </div><footer class="report-modal-footer"><button type="button" class="button secondary" data-close>${t('cancel')}</button><button class="button primary" type="submit">${t('report.saveSource')}</button></footer></form>`;
      const form = dialog.querySelector<HTMLFormElement>('form')!;
      const field = (name: string) =>
        form.elements.namedItem(name) as HTMLInputElement;
      const select = field('endpointId') as unknown as HTMLSelectElement;
      const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
      const create = form.querySelector<HTMLButtonElement>(
        '[data-new-endpoint]',
      )!;
      const retry = form.querySelector<HTMLButtonElement>(
        '[data-catalog-retry]',
      )!;
      const catalogStatus = form.querySelector<HTMLElement>(
        '[data-catalog-status]',
      )!;
      let catalogLoaded = false,
        catalogLoading = false,
        busy = false;
      const snapshot = () => ({
        name: field('name').value,
        description: field('description').value,
        contentKind: field('contentKind').value,
        endpointId: select.value,
        filterCode: field('filterCode').value,
        enabled: field('enabled').checked,
        retention: source ? undefined : field('retention').value,
      });
      let baseline = snapshot();
      const summary = () => {
        const item = catalog.items.find((item) => item.id === select.value);
        dialog.querySelector<HTMLElement>(
          '[data-endpoint-summary]',
        )!.textContent = item
          ? item.description || t('reports.reuseHint')
          : catalogLoaded && !select.value
            ? t('reports.createFirstHint')
            : '';
        dialog.querySelector<HTMLElement>('[data-source-address]')!.hidden =
          !item;
        dialog.querySelector<HTMLElement>('[data-source-url]')!.textContent =
          item ? reportAddress(item.id) : '';
      };
      const syncControls = () => {
        const valid =
          catalogLoaded &&
          catalog.items.some((item) => item.id === select.value);
        select.disabled = busy || !catalogLoaded;
        create.disabled = busy || !catalogLoaded;
        submit.disabled = busy || !valid;
        copyButton.disabled = busy || !valid;
        retry.disabled = busy || catalogLoading;
        form.querySelector<HTMLElement>('[data-catalog-feedback]')!.hidden =
          !catalogStatus.textContent && retry.hidden;
      };
      select.addEventListener('change', () => {
        select.setCustomValidity('');
        catalogStatus.textContent = '';
        catalogStatus.setAttribute('role', 'status');
        summary();
        syncControls();
      });
      const copyButton =
        dialog.querySelector<HTMLButtonElement>('[data-copy-source]')!;
      copyButton.addEventListener('click', async () => {
        if (copyButton.disabled || !select.value) return;
        copyButton.disabled = true;
        try {
          await copyReportAddress(copyButton, select.value);
        } finally {
          syncControls();
        }
      });
      summary();
      closeDialog = async () => {
        if (busy) return;
        if (
          JSON.stringify(snapshot()) !== JSON.stringify(baseline) &&
          !(await confirmReportAction(
            t('reports.discardTitle'),
            t('reports.discardBody'),
            t('reports.discard'),
            escape,
          ))
        )
          return;
        dialog.close();
      };
      const populateCatalog = (data: EndpointCatalog) => {
        if (!Array.isArray(data.items))
          throw new Error(t('reports.loadFailed'));
        const selected =
          select.value || catalog.items[0]?.id || data.items[0]?.id || '';
        catalog.items = data.items;
        select.replaceChildren(new Option(t('reports.chooseEndpoint'), ''));
        select.options[0].disabled = true;
        for (const item of data.items)
          select.add(
            new Option(
              item.name + (item.enabled ? '' : ' · ' + t('reports.paused')),
              item.id,
            ),
          );
        const missing = Boolean(
          selected && !data.items.some((item) => item.id === selected),
        );
        if (missing) {
          const option = new Option(t('reports.unavailableEndpoint'), selected);
          option.disabled = true;
          select.add(option);
        }
        select.value = selected;
        select.setCustomValidity(
          missing ? t('reports.savedEndpointUnavailable') : '',
        );
        catalogLoaded = true;
        baseline.endpointId = selected;
        catalogStatus.textContent = missing
          ? t('reports.savedEndpointUnavailable')
          : '';
        catalogStatus.setAttribute('role', missing ? 'alert' : 'status');
        retry.hidden = true;
        form.querySelector<HTMLElement>('[data-catalog-details]')!.hidden =
          true;
        summary();
      };
      const loadCatalog = async () => {
        if (catalogLoading || busy) return;
        const restoreFocus = document.activeElement === retry;
        catalogLoading = true;
        retry.hidden = true;
        catalogStatus.setAttribute('role', 'status');
        catalogStatus.textContent = t('reports.loadingEndpoints');
        form.querySelector<HTMLElement>('[data-catalog-details]')!.hidden =
          true;
        syncControls();
        try {
          const data = await api<EndpointCatalog>('/report-endpoints', {
            signal: reads.signal,
          });
          if (!dialog.open) return;
          populateCatalog(data);
        } catch (failure) {
          if (!dialog.open) return;
          catalogStatus.setAttribute('role', 'alert');
          catalogStatus.textContent = t('reports.loadFailed');
          form.querySelector<HTMLElement>('[data-catalog-error]')!.textContent =
            errorText(failure);
          form.querySelector<HTMLElement>('[data-catalog-details]')!.hidden =
            false;
          retry.hidden = false;
        } finally {
          catalogLoading = false;
          syncControls();
          if (restoreFocus && catalogLoaded && dialog.open) select.focus();
        }
      };
      retry.addEventListener('click', () => void loadCatalog());
      dialog
        .querySelector<HTMLButtonElement>('[data-new-endpoint]')!
        .addEventListener('click', async (event) => {
          const button = event.currentTarget as HTMLButtonElement;
          button.disabled = true;
          try {
            const result = await openEndpointEditor(api, escape, catalog.items);
            if (!result) return;
            catalog.items.push(result.endpoint);
            select.add(new Option(result.endpoint.name, result.endpoint.id));
            select.value = result.endpoint.id;
            select.setCustomValidity('');
            catalogStatus.textContent = '';
            summary();
            dialog.querySelector<HTMLElement>('[data-token]')!.innerHTML =
              tokenMarkup(result.token, escape);
          } finally {
            syncControls();
          }
        });
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (busy || submit.disabled) return;
        busy = true;
        const button = form.querySelector<HTMLButtonElement>('[type=submit]')!;
        const originalLabel = button.textContent;
        const controls = [
          ...form.querySelectorAll<
            | HTMLInputElement
            | HTMLTextAreaElement
            | HTMLSelectElement
            | HTMLButtonElement
          >('input, textarea, select, button'),
        ].map((control) => ({ control, disabled: control.disabled }));
        controls.forEach(({ control }) => {
          control.disabled = true;
        });
        button.textContent = t('reports.saving');
        const error = dialog.querySelector<HTMLElement>('[data-error]')!;
        error.textContent = '';
        try {
          await api(`/sources${source ? '/' + source.id : ''}`, {
            method: source ? 'PUT' : 'POST',
            body: JSON.stringify({
              name: field('name').value,
              description: field('description').value,
              contentKind: field('contentKind').value,
              type: 'report',
              enabled: field('enabled').checked,
              ...(!source
                ? {
                    retentionDays:
                      field('retention').value === 'inherit'
                        ? null
                        : Number(field('retention').value),
                  }
                : {}),
              report: {
                endpointId: select.value,
                filterCode: field('filterCode').value,
              },
            }),
          });
          saved = true;
          baseline = snapshot();
          dialog.close();
        } catch (failure) {
          error.textContent = errorText(failure);
          error.tabIndex = -1;
          error.scrollIntoView({ block: 'nearest' });
          error.focus({ preventScroll: true });
        } finally {
          busy = false;
          controls.forEach(({ control, disabled }) => {
            control.disabled = disabled;
          });
          button.textContent = originalLabel;
          syncControls();
        }
      });
      if (initialCatalog) populateCatalog(initialCatalog);
      else void loadCatalog();
      syncControls();
      field('name').focus();
    }
    const loadSource = async () => {
      dialog.innerHTML = `<header class="report-modal-header"><h2 id="report-source-heading">${t('reports.editSource')}</h2><button type="button" class="button secondary" data-close>${t('cancel')}</button></header><div class="report-modal-body"><p role="status">${t('reports.loadingSource')}</p><button type="button" class="button secondary" data-retry hidden>${t('report.retry')}</button><details class="report-advanced" data-read-details hidden><summary>${t('repair.technical')}</summary><pre data-read-error></pre></details></div>`;
      dialog.querySelector<HTMLButtonElement>('[data-close]')!.focus();
      try {
        const [source, catalog] = await Promise.all([
          api<Source>(`/sources/${sourceId}`, { signal: reads.signal }),
          api<EndpointCatalog>('/report-endpoints', { signal: reads.signal }),
        ]);
        if (
          source.id !== sourceId ||
          source.type !== 'report' ||
          !Array.isArray(catalog.items)
        )
          throw new Error(t('reports.loadFailed'));
        if (dialog.open) render(source, catalog);
      } catch (failure) {
        if (!dialog.open) return;
        const note = dialog.querySelector<HTMLElement>('[role=status]')!;
        note.setAttribute('role', 'alert');
        note.textContent = t('reports.sourceReadFailed');
        dialog.querySelector<HTMLElement>('[data-read-error]')!.textContent =
          errorText(failure);
        dialog.querySelector<HTMLElement>('[data-read-details]')!.hidden =
          false;
        const retry = dialog.querySelector<HTMLButtonElement>('[data-retry]')!;
        retry.hidden = false;
        retry.addEventListener('click', () => void loadSource());
      }
    };
    document.body.append(dialog);
    dialog.showModal();
    if (sourceId) void loadSource();
    else render();
  });
}
