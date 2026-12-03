import type { AuthSiteSetupView } from '@omniweaver/collector-sdk/contracts';
import { t } from './i18n';
type Api = <T>(path: string, method?: string, data?: unknown) => Promise<T>;

export async function openAuthSetup(
  api: Api,
  key: string,
  name: string,
  reload: () => Promise<void>,
  escape: (v: unknown) => string,
  continueLogin: (templateConnectionId?: string) => void,
) {
  const path = `/auth/sites/${encodeURIComponent(key)}/setup`;
  const dialog = document.createElement('dialog');
  dialog.className = 'auth-setup-dialog';
  dialog.setAttribute('aria-label', t('auth.applicationSetup'));
  const trigger = document.activeElement as HTMLElement | null;
  let busy = false;
  dialog.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
  });
  dialog.addEventListener(
    'close',
    () => {
      dialog.querySelector('form')?.reset();
      dialog.remove();
      if (trigger?.isConnected) trigger.focus();
    },
    { once: true },
  );
  document.body.append(dialog);
  dialog.showModal();
  async function load() {
    dialog.innerHTML = `<div class="login-panel"><div class="modal-heading"><h2>${t('auth.applicationSetup')}</h2><button type="button" class="button secondary" data-cancel>${t('cancel')}</button></div><p role="status">${t('auth.loadingApplication')}</p></div>`;
    dialog
      .querySelector('[data-cancel]')!
      .addEventListener('click', () => dialog.close());
    dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.focus();
    try {
      const setup = await api<AuthSiteSetupView>(path);
      if (dialog.open) render(setup);
    } catch (failure) {
      if (!dialog.open) return;
      const note = dialog.querySelector<HTMLElement>('[role=status]')!;
      note.setAttribute('role', 'alert');
      note.textContent =
        failure instanceof Error ? failure.message : t('auth.setupFailed');
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'button secondary';
      retry.textContent = t('auth.retry');
      retry.addEventListener('click', () => void load());
      note.after(retry);
      retry.focus();
    }
  }
  function render(setup: AuthSiteSetupView) {
    const applications = setup.applications ?? [];
    const reuse = applications.length > 0;
    dialog.innerHTML = `<form class="login-panel proxy-form">
    <div class="modal-heading"><div><span class="modal-eyebrow">${escape(name)}</span><h2>${t('auth.applicationSetup')}</h2></div><button type="button" class="button secondary" data-cancel>${t('cancel')}</button></div>
    <p class="settings-hint">${t('auth.applicationSetupHint')}</p>
    <ol class="auth-login-steps"><li aria-current="step">1 · ${t('auth.chooseApplication')}</li><li>2 · ${t('auth.authorizeAccount')}</li></ol>
    ${reuse ? `<label>${t('auth.chooseApplication')}<select name="application" aria-label="${t('auth.chooseApplication')}">${applications.map((app, index) => `<option value="${index}">${escape(app.label)} · ${escape(app.profiles.map((p) => p.clientId).join(' / '))}</option>`).join('')}<option value="new">${t('auth.newApplication')}</option></select></label><p class="settings-hint" data-reuse-hint>${t('auth.reuseApplicationHint')}</p>` : ''}
    <div data-application-fields ${reuse ? 'hidden' : ''}>
    ${setup.instructions ? `<p class="auth-setup-instructions">${escape(setup.instructions)}</p>` : ''}
    ${setup.helpUrl ? `<a href="${escape(setup.helpUrl)}" target="_blank" rel="noopener noreferrer">${t('auth.openAppConsole')}</a>` : ''}
    ${setup.profiles
      .map(
        (
          profile,
          index,
        ) => `<fieldset data-profile="${index}"><legend>${setup.profiles.length > 1 ? escape(profile.id) : t('auth.applicationCredentials')}</legend>
      <label>App ID / Client ID<input name="client-${index}" required maxlength="512" autocomplete="off" value="${escape(profile.clientId)}"></label>
      ${profile.needsSecret ? `<label>App Secret<input type="password" name="secret-${index}" maxlength="65536" autocomplete="new-password" ${profile.secretConfigured ? '' : 'required'} placeholder="${profile.secretConfigured ? t('auth.secretRetained') : t('auth.enterAppSecret')}"></label>` : ''}
    </fieldset>`,
      )
      .join('')}
    <p class="settings-hint">${t('auth.applicationSecretHint')}</p></div>
    <p class="settings-error" role="alert" data-error></p>
    <button type="submit" class="button primary">${t(reuse ? 'auth.continue' : 'auth.saveAndLogin')}</button>
  </form>`;
    const form = dialog.querySelector<HTMLFormElement>('form')!;
    const input = (name: string) =>
      form.elements.namedItem(name) as HTMLInputElement;
    const fields = form.querySelector<HTMLElement>(
      '[data-application-fields]',
    )!;
    let newApplicationStarted = false;
    function syncChoice() {
      const useExisting = reuse && input('application').value !== 'new';
      fields.hidden = useExisting;
      fields
        .querySelectorAll<HTMLInputElement>('input')
        .forEach((el) => (el.disabled = useExisting));
      const hint = form.querySelector<HTMLElement>('[data-reuse-hint]');
      if (hint) hint.hidden = !useExisting;
      form.querySelector('[type=submit]')!.textContent = t(
        useExisting ? 'auth.continue' : 'auth.saveAndLogin',
      );
    }
    form.querySelector('[name=application]')?.addEventListener('change', () => {
      if (input('application').value === 'new' && !newApplicationStarted) {
        newApplicationStarted = true;
        setup.profiles.forEach((profile, index) => {
          input(`client-${index}`).value = '';
          if (profile.needsSecret) {
            input(`secret-${index}`).value = '';
            input(`secret-${index}`).required = true;
            input(`secret-${index}`).placeholder = t('auth.enterAppSecret');
          }
        });
      }
      syncChoice();
    });
    syncChoice();
    setup.profiles.forEach((profile, index) => {
      if (!profile.needsSecret) return;
      input(`client-${index}`).addEventListener('input', () => {
        input(`secret-${index}`).required =
          (reuse && input('application').value === 'new') ||
          !profile.secretConfigured ||
          input(`client-${index}`).value.trim() !== profile.clientId;
      });
    });
    dialog
      .querySelector('[data-cancel]')!
      .addEventListener('click', () => dialog.close());
    let saved = false;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy) return;
      const button = form.querySelector<HTMLButtonElement>('[type=submit]')!;
      const controls = [
        ...form.querySelectorAll<
          HTMLInputElement | HTMLButtonElement | HTMLSelectElement
        >('input,button,select'),
      ];
      const disabled = controls.map((control) => control.disabled);
      busy = true;
      controls.forEach((control) => (control.disabled = true));
      const label = button.textContent;
      button.textContent = t('auth.saving');
      const error = dialog.querySelector<HTMLElement>('[data-error]')!;
      error.textContent = '';
      try {
        if (reuse && input('application').value !== 'new') {
          const application = applications[Number(input('application').value)];
          dialog.close();
          continueLogin(application.connectionId);
          return;
        }
        if (!saved) {
          const profiles = setup.profiles.map((profile, index) => {
            const secret = profile.needsSecret
              ? input(`secret-${index}`).value
              : '';
            return {
              id: profile.id,
              clientId: input(`client-${index}`).value.trim(),
              ...(secret ? { clientSecret: secret } : {}),
            };
          });
          await api(path, 'PUT', { driverHash: setup.driverHash, profiles });
          saved = true;
          form
            .querySelectorAll<HTMLInputElement>('input[type=password]')
            .forEach((field) => (field.value = ''));
        }
        if (!dialog.open) return;
        await reload();
        if (!dialog.open) return;
        dialog.close();
        continueLogin();
      } catch (failure) {
        if (dialog.open)
          error.textContent = saved
            ? t('auth.setupSavedRefreshFailed')
            : failure instanceof Error
              ? failure.message
              : t('auth.setupFailed');
      } finally {
        busy = false;
        controls.forEach(
          (control, index) =>
            (control.disabled =
              (saved && control.tagName !== 'BUTTON') || disabled[index]),
        );
        button.textContent = saved ? t('auth.continue') : label;
        if (dialog.open) button.focus();
      }
    });
    (
      form.querySelector<HTMLElement>(
        'select:not(:disabled),input:not(:disabled)',
      ) ?? form.querySelector<HTMLElement>('[data-cancel]')
    )?.focus();
  }
  await load();
}
