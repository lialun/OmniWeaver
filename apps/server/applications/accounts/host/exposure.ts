import type { Exposure } from '../../../src/ai/tools/exposure.ts';
import type { AuthService } from '../../../src/auth/service.ts';
export const auth = {
  applicationSecrets: { tools: ['auth_application_secrets_list'] },
  setApplicationSecret: { tools: ['auth_application_secrets_set'] },
  deleteApplicationSecret: { tools: ['auth_application_secrets_delete'] },
  connections: { tools: ['auth_connections_list'] },
  sites: { tools: ['auth_sites_list'] },
  siteSetup: { tools: ['auth_site_setup_get'] },
  saveSiteSetup: { tools: ['auth_site_setup_save'] },
  siteLogin: { tools: ['auth_sites_login'] },
  renameConnection: { tools: ['auth_connections_rename'] },
  connection: { tools: ['auth_connections_get'] },
  drivers: { tools: ['auth_drivers_list'] },
  driver: { tools: ['auth_drivers_get'] },
  saveDriver: { tools: ['auth_drivers_save'] },
  deleteDriver: { tools: ['auth_drivers_delete'] },
  saveConnection: { tools: ['auth_connections_save'] },
  deleteConnection: { tools: ['auth_connections_delete'] },
  startNew: { tools: ['auth_login_new'] },
  credentialsSet: { tools: ['auth_credentials_set'] },
  credentialsClear: { tools: ['auth_credentials_clear'] },
  start: { tools: ['auth_login_start'] },
  getSession: { tools: ['auth_login_get'] },
  submit: { tools: ['auth_login_submit'] },
  cancel: { tools: ['auth_login_cancel'] },
  verify: { tools: ['auth_verify'] },
  refresh: { tools: ['auth_refresh'] },
  handleOAuthCallback: {
    hostOnly:
      'Third-party redirect callback is processed by the host with state and PKCE validation.',
  },
  handleCustomCallback: {
    hostOnly: 'Protocol callback is accepted only on its validated HTTP path.',
  },
  resolveCredential: {
    hostOnly: 'Plaintext credentials must never be an AI tool result.',
  },
  suspend: {
    hostOnly:
      'Cancel active login sessions when the external accounts application stops.',
  },
  cancelClient: {
    hostOnly: 'Client resource cleanup is invoked by revoke and shutdown.',
  },
  close: { hostOnly: 'Host shutdown lifecycle.' },
} satisfies Record<keyof AuthService, Exposure>;
