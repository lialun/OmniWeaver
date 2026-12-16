// Static server permissions. Never accepted from an application release.
export const permissions = {
  limits: {
    prepare: {
      auth_connections_rename: { containers: [], fields: { label: 200 } },
    },
  },
  groups: {
    auth: [
      'auth_drivers_list',
      'auth_drivers_get',
      'auth_drivers_save',
      'auth_drivers_delete',
      'auth_connections_save',
      'auth_connections_delete',
      'auth_login_new',
      'auth_application_secrets_list',
      'auth_site_setup_get',
      'auth_site_setup_save',
      'auth_application_secrets_set',
      'auth_application_secrets_delete',
      'auth_sites_list',
      'auth_sites_login',
      'auth_connections_rename',
      'auth_connections_list',
      'auth_connections_get',
      'auth_credentials_set',
      'auth_credentials_clear',
      'auth_verify',
      'auth_refresh',
      'auth_login_start',
      'auth_login_get',
      'auth_login_submit',
      'auth_login_cancel',
    ],
  },
};

export const errors = [
  {
    code: 'AUTH_CREDENTIAL_MANAGED',
    message:
      'This credential belongs to the linked account. Re-login there to update all linked sources; do not create a source-local copy.',
    recoverable: true,
  },
  {
    code: 'AUTH_NOT_FOUND',
    message: 'Authorization connection does not exist.',
    recoverable: true,
  },
  {
    code: 'AUTH_BUSY',
    message:
      'This authorization connection already has an active login session.',
    recoverable: true,
  },
  {
    code: 'AUTH_DRIVER_OUTPUT_INVALID',
    message:
      'Dynamic driver returned an invalid interaction/output. Fix the DB code.',
    recoverable: true,
  },
  {
    code: 'AUTH_SDK_UNSUPPORTED',
    message: 'A required host capability is unavailable.',
    recoverable: false,
  },
  {
    code: 'LOGIN_SESSION_UNAVAILABLE',
    message:
      'Session was cleaned up or lost after restart; read auth_connections_get.',
    recoverable: true,
  },
  {
    code: 'INTERACTION_STALE',
    message: 'The interaction step was already consumed; use the latest view.',
    recoverable: true,
  },
  {
    code: 'INPUT_CONFLICT',
    message: 'The same submissionId was reused with different values.',
    recoverable: true,
  },
  {
    code: 'AUTH_CONNECTION_REQUIRED',
    message:
      'Select a login connection before enabling or running this source.',
    recoverable: true,
  },
  {
    code: 'AUTH_DRIVER_MISMATCH',
    message:
      'The selected connection does not match the source login requirement.',
    recoverable: true,
  },
  {
    code: 'AUTH_CONNECTION_IN_USE',
    message: 'Unbind sources before deleting their login connection.',
    recoverable: true,
  },
  {
    code: 'AUTH_DRIVER_IN_USE',
    message: 'Delete or replace connections before deleting their driver.',
    recoverable: true,
  },
  {
    code: 'AUTH_ACCOUNT_MISMATCH',
    message:
      'The verified account differs from the existing connection; old credentials were kept.',
    recoverable: true,
  },
  {
    code: 'AUTH_ACCOUNT_EXISTS',
    message: 'Use the existing connection for this verified account.',
    recoverable: true,
  },
  {
    code: 'AUTH_IDENTITY_UNVERIFIED',
    message: 'Account deduplication requires verified identity evidence.',
    recoverable: true,
  },
  {
    code: 'AUTH_IDENTITY_INVALID',
    message: 'The verified response has no usable stable account identifier.',
    recoverable: true,
  },
  {
    code: 'AUTH_CONFIGURATION_CHANGED',
    message: 'Connection authorization changed; start a new login.',
    recoverable: true,
  },
];
