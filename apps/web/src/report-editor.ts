import { t } from './i18n';
import { copyText } from './copy-text';
import { reportHref } from './report-location';

export type ReportApi = <T>(path: string, options?: RequestInit) => Promise<T>;
export type Escape = (value: unknown) => string;
export interface ReportEndpoint {
  id: string;
  name: string;
  description: string;
  code: string;
  authMode: 'none' | 'bearer' | 'hmac-sha1';
  enabled: boolean;
  mode: 'async' | 'dynamic';
  revision: number;
  parserHeaders: string[];
}
export interface EndpointCatalog {
  items: ReportEndpoint[];
}
export type EndpointSave = { endpoint: ReportEndpoint; token?: string };

export const reportSaveRecovery = (reviewHref = '#settings/reports') =>
  `<a class="report-save-review" data-save-review href="${reviewHref}" target="_blank" rel="noopener" hidden>${t('reports.reviewSaved')}</a><details class="report-advanced report-save-details" data-save-details hidden><summary>${t('repair.technical')}</summary><pre></pre></details>`;

export function clearReportSaveError(form: HTMLFormElement) {
  form.querySelector<HTMLElement>('[data-error]')!.textContent = '';
  form.querySelector<HTMLElement>('[data-save-review]')!.hidden = true;
  const details = form.querySelector<HTMLDetailsElement>(
    '[data-save-details]',
  )!;
  details.hidden = true;
  details.open = false;
  details.querySelector('pre')!.textContent = '';
}

export function showReportSaveError(form: HTMLFormElement, failure: unknown) {
  const error = form.querySelector<HTMLElement>('[data-error]')!;
  const message = failure instanceof Error ? failure.message : '';
  const code =
    failure instanceof Error &&
    'code' in failure &&
    typeof failure.code === 'string'
      ? failure.code
      : message === 'INPUT_CONFLICT'
        ? message
        : '';
  error.textContent = t(
    code === 'INPUT_CONFLICT'
      ? 'reports.revisionConflict'
      : 'reports.saveFailed',
  );
  form.querySelector<HTMLElement>('[data-save-review]')!.hidden = false;
  const detail =
    code && !message.includes(code)
      ? [code, message].filter(Boolean).join('\n')
      : message;
  const details = form.querySelector<HTMLDetailsElement>(
    '[data-save-details]',
  )!;
  details.hidden = !detail || detail === error.textContent;
  details.querySelector('pre')!.textContent = detail;
  error.tabIndex = -1;
  error.scrollIntoView({ block: 'nearest' });
  error.focus({ preventScroll: true });
}

export function reportAddress(id: string) {
  return `${import.meta.env.REPORT_INGRESS_ORIGIN || location.origin}/report/${id}`;
}
export function reportIcon(path: string) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}
export const ingressIcon = () =>
  reportIcon('<path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/>');

export function confirmReportAction(
  title: string,
  body: string,
  label: string,
  escape: Escape,
  destructive = false,
) {
  return new Promise<boolean>((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'report-modal report-confirm';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `<form method="dialog"><div class="report-modal-body"><h2>${escape(title)}</h2><p>${escape(body)}</p></div><footer class="report-modal-footer"><button class="button secondary" value="cancel" autofocus>${t('cancel')}</button><button class="button ${destructive ? 'destructive' : 'primary'}" value="confirm">${escape(label)}</button></footer></form>`;
    dialog.addEventListener(
      'close',
      () => {
        const confirmed = dialog.returnValue === 'confirm';
        dialog.remove();
        resolve(confirmed);
      },
      { once: true },
    );
    document.body.append(dialog);
    dialog.showModal();
  });
}

// Creation and editing save the endpoint and its parser together.
export function openEndpointEditor(
  api: ReportApi,
  escape: Escape,
  parsers: ReportEndpoint[],
  existing?: ReportEndpoint,
) {
  return new Promise<EndpointSave | undefined>((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'report-modal report-endpoint-editor';
    dialog.setAttribute('aria-labelledby', 'report-editor-heading');
    const reusable = parsers.filter((parser) => parser.id !== existing?.id);
    dialog.innerHTML = `<form class="report-form">
      <header class="report-modal-header"><div><span class="report-eyebrow">${t('report.endpoints')}</span><h2 id="report-editor-heading">${t(existing ? 'reports.edit' : 'reports.create')}</h2></div><button type="button" class="report-icon-button" data-close aria-label="${t('report.close')}">×</button></header>
      <div class="report-modal-body">
        <label>${t('report.endpointName')}<input name="name" required maxlength="200" placeholder="${t('reports.namePlaceholder')}" value="${escape(existing?.name)}" autofocus></label>
        <label>${t('report.description')}<textarea aria-label="${t('report.description')}" name="description" maxlength="4000" rows="2" placeholder="${t('reports.descriptionPlaceholder')}">${escape(existing?.description)}</textarea></label>
        ${reusable.length ? `<label>${t('reports.reuseParser')}<select aria-label="${t('reports.reuseParser')}" name="parser"><option value="">${t('reports.chooseParser')}</option>${reusable.map((parser) => `<option value="${escape(parser.id)}">${escape(parser.name)}</option>`).join('')}</select></label>` : ''}
        <details class="report-advanced" ${existing ? '' : 'open'}><summary>${t('reports.advanced')}</summary><div>
          <label>${t('reports.mode')}<select name="mode" aria-label="${t('reports.mode')}"><option value="dynamic">${t('reports.modeDynamic')}</option><option value="async">${t('reports.modeAsync')}</option></select></label>
          <label>${t('report.authMode')}<select aria-label="${t('report.authMode')}" name="authMode"><option value="none">${t('report.noAuth')}</option><option value="hmac-sha1">HMAC-SHA1</option><option value="bearer">Bearer Token</option></select></label>
          <label>${t('reports.parserCode')}<textarea aria-label="${t('reports.parserCode')}" class="report-code" name="code" required rows="8" spellcheck="false">${escape(existing?.code)}</textarea></label>
          <p class="report-muted">${t('reports.parserHint')}</p>
          <label>${t('reports.parserHeaders')}<input name="parserHeaders" aria-label="${t('reports.parserHeaders')}" value="${escape(existing?.parserHeaders.join(', '))}" spellcheck="false"></label>
          <p class="report-muted">${t('reports.parserHeadersHint')}</p>
        </div></details>
        <p class="report-error" role="alert" data-error></p>${reportSaveRecovery(reportHref(existing?.id))}
      </div><footer class="report-modal-footer">${existing ? '' : `<span class="report-muted">${t('reports.createHint')}</span>`}<button type="button" class="button secondary" data-close>${t('cancel')}</button><button type="submit" class="button primary">${t(existing ? 'report.saveEndpoint' : 'reports.create')}</button></footer>
    </form>`;
    const form = dialog.querySelector<HTMLFormElement>('form')!;
    form.addEventListener(
      'invalid',
      (event) => {
        if (!(event.target instanceof HTMLElement)) return;
        for (
          let details = event.target.closest('details');
          details;
          details = details.parentElement?.closest('details') ?? null
        )
          details.open = true;
      },
      true,
    );
    const field = (name: string) =>
      form.elements.namedItem(name) as HTMLInputElement;
    field('authMode').value = existing?.authMode ?? 'none';
    field('mode').value = existing?.mode ?? 'dynamic';
    const baseline = JSON.stringify([...new FormData(form)]);
    let busy = false;
    let result: EndpointSave | undefined;
    const close = async () => {
      if (busy) return;
      if (
        JSON.stringify([...new FormData(form)]) !== baseline &&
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
    dialog
      .querySelectorAll('[data-close]')
      .forEach((button) =>
        button.addEventListener('click', () => void close()),
      );
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      void close();
    });
    const parserSelect = form.querySelector<HTMLSelectElement>('[name=parser]');
    parserSelect?.addEventListener('change', () => {
      const parser = reusable.find(({ id }) => id === parserSelect.value);
      if (parser) {
        field('code').value = parser.code;
        field('parserHeaders').value = parser.parserHeaders.join(', ');
        dialog.querySelector<HTMLDetailsElement>('details')!.open = true;
      }
      parserSelect.value = '';
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy) return;
      busy = true;
      const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
      const originalLabel = submit.textContent;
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
      submit.textContent = t('reports.saving');
      clearReportSaveError(form);
      try {
        result = await api<EndpointSave>(
          `/report-endpoints${existing ? '/' + existing.id : ''}`,
          {
            method: existing ? 'PATCH' : 'POST',
            body: JSON.stringify({
              name: field('name').value,
              description: field('description').value,
              code: field('code').value,
              authMode: field('authMode').value,
              mode: field('mode').value,
              parserHeaders: field('parserHeaders')
                .value.split(',')
                .map((header) => header.trim())
                .filter(Boolean),
              expectedRevision: existing?.revision,
            }),
          },
        );
        dialog.close();
      } catch (failure) {
        showReportSaveError(form, failure);
      } finally {
        busy = false;
        controls.forEach(({ control, disabled }) => {
          control.disabled = disabled;
        });
        submit.textContent = originalLabel;
      }
    });
    dialog.addEventListener(
      'close',
      () => {
        form.reset();
        dialog.remove();
        resolve(result);
      },
      { once: true },
    );
    document.body.append(dialog);
    dialog.showModal();
  });
}

export function tokenMarkup(token: string | undefined, escape: Escape) {
  return token
    ? `<aside class="report-token"><strong>${t('reports.secretTitle')}</strong><p>${t('report.tokenHint')}</p><input aria-label="Endpoint token" readonly value="${escape(token)}" autocomplete="off"></aside>`
    : '';
}

const copyFeedback = new WeakMap<
  HTMLButtonElement,
  { markup: string; timer: ReturnType<typeof setTimeout> }
>();

export async function copyReportAddress(button: HTMLButtonElement, id: string) {
  const value = reportAddress(id);
  const copied = await copyText(value, button);
  if (!copied) {
    const dialog = document.createElement('dialog');
    dialog.className = 'report-modal report-copy-dialog';
    dialog.setAttribute('aria-label', t('reports.copyAddress'));
    dialog.innerHTML = `<form method="dialog"><div class="report-modal-body"><h2>${t('reports.copyAddress')}</h2><p class="report-muted">${t('reports.copyManually')}</p><input aria-label="${t('reports.reportAddress')}" readonly autofocus></div><footer class="report-modal-footer"><button class="button secondary">${t('report.close')}</button></footer></form>`;
    const input = dialog.querySelector('input')!;
    input.value = value;
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    input.select();
    return;
  }
  const previous = copyFeedback.get(button);
  if (previous) clearTimeout(previous.timer);
  const original = previous?.markup ?? button.innerHTML;
  button.textContent = t('chat.copied');
  button.setAttribute('aria-live', 'polite');
  const timer = setTimeout(() => {
    copyFeedback.delete(button);
    if (button.isConnected) button.innerHTML = original;
  }, 1800);
  copyFeedback.set(button, { markup: original, timer });
}
