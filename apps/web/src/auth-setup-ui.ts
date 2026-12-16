import type { AuthSiteSetupView } from '@omniweaver/collector-sdk/contracts';
import { t } from './i18n';
type Api = <T>(path: string, method?: string, data?: unknown) => Promise<T>;

const errorDetails = () =>
  `<details class="auth-setup-error-details" data-error-details hidden><summary>${t('auth.viewErrorCode')}</summary><pre></pre></details>`;

function setErrorCode(host: HTMLElement, failure?: unknown) {
  const candidate =
    failure instanceof Error &&
    'code' in failure &&
    typeof failure.code === 'string'
      ? failure.code
      : '';
  // Credential forms never echo an arbitrary error message that may contain input.
  const code = /^[A-Z][A-Z0-9_]*$/.test(candidate) ? candidate : '';
  const details = host.querySelector<HTMLDetailsElement>(
    '[data-error-details]',
  )!;
  details.hidden = !code;
  details.open = false;
  details.querySelector('pre')!.textContent = code;
  return code;
}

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
  dialog.className = 'compact-dialog auth-setup-dialog';
  dialog.setAttribute('aria-label', t('auth.chooseApplication'));
  const trigger = document.activeElement as HTMLElement | null;
  let busy = false;
  let saved = false;
  dialog.addEventListener('cancel', (event) => {
    if (busy && !saved) event.preventDefault();
  });
  dialog.addEventListener(
    'close',
    () => {
      dialog.querySelector('form')?.reset();
      const ownsFocus =
        document.activeElement === document.body ||
        dialog.contains(document.activeElement);
      dialog.remove();
      if (ownsFocus && trigger?.isConnected) trigger.focus();
    },
    { once: true },
  );
  document.body.append(dialog);
  dialog.showModal();
  async function load() {
    dialog.innerHTML = `<div class="login-panel"><div class="modal-heading"><h2>${t('auth.chooseApplication')}</h2><button type="button" class="button secondary" data-cancel>${t('cancel')}</button></div><p role="status">${t('auth.loadingApplication')}</p>${errorDetails()}</div>`;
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
      note.textContent = t('auth.setupReadFailed');
      setErrorCode(dialog, failure);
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
    const heading = t(
      reuse ? 'auth.chooseApplication' : 'auth.configureApplication',
    );
    dialog.setAttribute('aria-label', heading);
    dialog.innerHTML = `<form class="login-panel proxy-form">
    <div class="modal-heading"><div><span class="modal-eyebrow">${escape(name)}</span><h2>${heading}</h2></div><button type="button" class="button secondary" data-cancel>${t('cancel')}</button></div>
    <p class="settings-hint">${t(reuse ? 'auth.applicationSetupHint' : 'auth.configureApplicationHint')}</p>
    <ol class="auth-login-steps"><li aria-current="step">1 · ${reuse ? t('auth.chooseApplication') : heading}</li><li>2 · ${t('auth.authorizeAccount')}</li></ol>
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
    <p class="settings-hint" role="status" data-progress hidden></p>
    <p class="settings-error" role="alert" data-error></p>${errorDetails()}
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
      const useExisting = reuse && input('application').value !== 'new';
      button.textContent = t(
        saved
          ? 'auth.refreshingAccounts'
          : useExisting
            ? 'auth.continue'
            : 'auth.saving',
      );
      const error = dialog.querySelector<HTMLElement>('[data-error]')!;
      error.textContent = '';
      setErrorCode(form);
      const progress = form.querySelector<HTMLElement>('[data-progress]')!;
      progress.hidden = useExisting;
      progress.textContent = t(
        saved ? 'auth.setupSavedRefreshing' : 'auth.saving',
      );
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
        progress.textContent = t('auth.setupSavedRefreshing');
        button.textContent = t('auth.refreshingAccounts');
        const cancel = form.querySelector<HTMLButtonElement>('[data-cancel]')!;
        cancel.disabled = false;
        cancel.textContent = t('auth.closeSetup');
        await reload();
        if (!dialog.open) return;
        dialog.close();
        continueLogin();
      } catch (failure) {
        if (dialog.open) {
          const code = setErrorCode(form, failure);
          error.textContent = saved
            ? t('auth.setupSavedRefreshFailed')
            : t(
                code === 'AUTH_SETUP_INVALID'
                  ? 'auth.setupInvalid'
                  : code === 'AUTH_CONFIGURATION_CHANGED'
                    ? 'auth.setupChanged'
                    : code === 'AUTH_APP_SECRET_REQUIRED'
                      ? 'auth.setupSecretRequired'
                      : code === 'AUTH_CREDENTIAL_MASKED'
                        ? 'auth.setupMaskedSecret'
                        : 'auth.setupSaveUnconfirmed',
              );
        }
      } finally {
        busy = false;
        controls.forEach(
          (control, index) =>
            (control.disabled =
              (saved && control.tagName !== 'BUTTON') || disabled[index]),
        );
        progress.hidden = true;
        progress.textContent = '';
        button.textContent = saved ? t('auth.retryAndContinue') : label;
        if (
          dialog.open &&
          (document.activeElement === document.body ||
            dialog.contains(document.activeElement))
        ) {
          if (error.textContent) {
            error.tabIndex = -1;
            error.focus();
          } else button.focus();
        }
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
