import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import {
  connectionInputSchema,
  driverInputSchema,
} from '../../auth/validation.ts';
import type { AuthService } from '../../auth/service.ts';

import { noInput, uuid } from './common.ts';
import type { PlatformServices, ToolAdder, ToolAttachment } from './index.ts';
export function registerAuthTools(options: PlatformServices, add: ToolAdder) {
  async function authContent(
    view:
      | Awaited<ReturnType<AuthService['start']>>
      | Awaited<ReturnType<AuthService['getSession']>>,
  ) {
    if (!view) return view;
    const content: ToolAttachment[] = [];
    if (view.status === 'waiting_user' && view.interaction) {
      for (const block of view.interaction.blocks) {
        if (block.type !== 'image') continue;
        const found = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
          block.image.assetId,
        )
          ? await options.temporaryAssets.get(block.image.assetId)
          : await options.assets.get(block.image.assetId);
        if (found)
          content.push({
            type: 'image',
            assetId: block.image.assetId,
            data: found.body.toString('base64'),
            mimeType: found.asset.contentType,
          });
      }
    }
    return { value: view, content: content };
  }

  const read = {
    readOnlyHint: true,
    openWorldHint: false,
    idempotentHint: true,
  };
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  };
  const guidance = { skills: ['omniweaver-source-auth'] };
  add(
    'auth_drivers_list',
    'List login drivers',
    'List installed dynamic login drivers.',
    noInput,
    read,
    'read',
    guidance,
    async () => ({ items: await options.auth.drivers() }),
    z.object({
      items: z.array(
        z.object({
          key: z.string(),
          name: z.string(),
          description: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
  );
  add(
    'auth_drivers_get',
    'Get login driver',
    'Read login code and definition; no credentials.',
    z.object({ key: z.string() }).strict(),
    read,
    'read',
    guidance,
    async ({ key }) => {
      const driver = await options.auth.driver(key);
      if (!driver) throw new CollectionError('AUTH_NOT_FOUND');
      return driver;
    },
    z.object({}).passthrough(),
  );
  add(
    'auth_drivers_save',
    'Save login driver',
    'Validate and compile a dynamic login driver. Saving the driver alone does not configure a site for Add sign-in. For a new site, start a validated auth_login_new or complete application setup and check auth_sites_list. Existing sessions retain their snapshots.',
    driverInputSchema,
    { ...write, openWorldHint: false },
    'write',
    guidance,
    async (input) => options.auth.saveDriver(input),
    z.object({}).passthrough(),
  );
  add(
    'auth_drivers_delete',
    'Delete login driver',
    'Delete a driver only when no connection references it.',
    z.object({ key: z.string() }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ key }) => {
      await options.auth.deleteDriver(key);
      return { deleted: true };
    },
    z.object({ deleted: z.boolean() }),
  );
  add(
    'auth_connections_save',
    'Save authorization connection',
    'Create or replace non-secret installation configuration. Authorization changes clear old credentials, except read-only checks at permitted credential origins and Cookie origins already approved by both browser and cookie policy. Omit id to create.',
    connectionInputSchema,
    write,
    'write',
    guidance,
    async (input) => options.auth.saveConnection(input),
    z.object({}).passthrough(),
  );
  add(
    'auth_connections_delete',
    'Delete authorization connection',
    'Delete an unused connection and its encrypted credentials. Referenced connections cannot be deleted.',
    z.object({ connectionId: z.string() }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ connectionId }) => {
      await options.auth.deleteConnection(connectionId);
      return { deleted: true };
    },
    z.object({ deleted: z.boolean() }),
  );
  add(
    'auth_login_new',
    'Login with a new connection',
    'Start an in-memory login draft with an owner-supplied installation policy. The first valid launch saves the site default for Add sign-in even if the account login is cancelled or fails. Existing defaults are retained. Successful login creates a connection or replaces credentials of the same verified account and authorization context.',
    z
      .object({
        connection: connectionInputSchema.omit({ id: true }),
        method: z.string().optional(),
      })
      .strict(),
    { ...write, openWorldHint: true, idempotentHint: false },
    'write',
    guidance,
    async ({ connection, method }, ctx) =>
      authContent(
        await options.auth.startNew(
          connection,
          method,
          ctx?.authInfo?.clientId ?? 'owner',
        ),
      ),
    z.object({}).passthrough(),
  );
  // Auth drivers and bindings --------------------------------------------
  add(
    'auth_application_secrets_set',
    'Set application secret',
    'Encrypt a named OAuth application secret for a driver. Connections reference its name; the value is never returned.',
    z
      .object({ driverKey: z.string(), name: z.string(), value: z.string() })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { skills: ['omniweaver-source-auth'] },
    async ({ driverKey, name, value }) => ({
      names: await options.auth.setApplicationSecret(driverKey, name, value),
    }),
    z.object({ names: z.array(z.string()) }),
  );
  add(
    'auth_application_secrets_delete',
    'Delete application secret',
    'Delete a named OAuth application secret from a driver.',
    z.object({ driverKey: z.string(), name: z.string() }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { skills: ['omniweaver-source-auth'] },
    async ({ driverKey, name }) => ({
      names: await options.auth.deleteApplicationSecret(driverKey, name),
    }),
    z.object({ names: z.array(z.string()) }),
  );
  add(
    'auth_sites_list',
    'List site accounts',
    'Group every saved account by website, with usernames, masked credentials and login methods. Site configuration survives deleting the last account.',
    noInput,
    read,
    'read',
    guidance,
    async () => ({ items: await options.auth.sites() }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'auth_sites_login',
    'Add a site account',
    'Start a new account login using the saved website installation policy. No account is persisted until login succeeds.',
    z
      .object({
        driverKey: z.string(),
        method: z.string().optional(),
        templateConnectionId: z.string().optional(),
        label: z.string().trim().min(1).max(200).optional(),
      })
      .strict(),
    { ...write, openWorldHint: true, idempotentHint: false },
    'write',
    guidance,
    async ({ driverKey, method, label, templateConnectionId }, ctx) =>
      authContent(
        await options.auth.siteLogin(
          driverKey,
          method,
          label,
          ctx?.authInfo?.clientId ?? 'owner',
          templateConnectionId,
        ),
      ),
    z.object({}).passthrough(),
  );
  add(
    'auth_connections_rename',
    'Rename an account',
    'Change the account remark without modifying its username, authorization policy, credentials or source bindings.',
    z
      .object({
        connectionId: z.string(),
        label: z.string().trim().min(1).max(200),
      })
      .strict(),
    write,
    'write',
    guidance,
    async ({ connectionId, label }) =>
      options.auth.renameConnection(connectionId, label),
    z.object({}).passthrough(),
  );
  add(
    'auth_connections_list',
    'List authorization connections',
    'List authorization connections with their methods and verification state.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-auth'] },
    async () => ({ items: await options.auth.connections() }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'auth_connections_get',
    'Get authorization connection',
    'Read one authorization connection. Does not check the network or start a login.',
    z.object({ connectionId: z.string() }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-auth'] },
    async ({ connectionId }) => {
      const value = await options.auth.connection(connectionId);
      if (!value) throw new CollectionError('AUTH_NOT_FOUND', '认证不存在');
      return value;
    },
    z.object({}).passthrough(),
  );
  add(
    'auth_credentials_set',
    'Import auth credentials',
    'Advanced owner import of credential values for a connection. A browser cookie target accepts a Cookie header or a Playwright cookie array. Replacing an identified account requires explicit confirmIdentityReset and clears its identity/name. Values are encrypted and not returned.',
    z
      .object({
        connectionId: z.string(),
        values: z.record(z.string(), z.string()),
        confirmIdentityReset: z.boolean().optional(),
      })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { skills: ['omniweaver-source-auth'] },
    async ({ connectionId, values, confirmIdentityReset }) => ({
      connection: await options.auth.credentialsSet(
        connectionId,
        values,
        confirmIdentityReset,
      ),
    }),
    z.object({ connection: z.any() }),
  );
  add(
    'auth_credentials_clear',
    'Clear auth credentials',
    'Delete local credentials for a connection without logging out of the third-party site.',
    z.object({ connectionId: z.string() }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { skills: ['omniweaver-source-auth'] },
    async ({ connectionId }) => ({
      connection: await options.auth.credentialsClear(connectionId),
    }),
    z.object({ connection: z.any() }),
  );
  add(
    'auth_verify',
    'Verify authorization connection',
    'Ask the dynamic driver to verify the current stored credentials without showing an interaction. Returns the session result; does not replace secret values.',
    z
      .object({ connectionId: z.string(), method: z.string().optional() })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    { skills: ['omniweaver-source-auth'] },
    async ({ connectionId, method }) =>
      options.auth.verify(connectionId, method),
    z.object({}).passthrough(),
  );
  add(
    'auth_refresh',
    'Refresh authorization connection',
    'Run the refresh event for a connection using its current stored credentials and optional non-secret data. Updates credentials only when the driver completes.',
    z
      .object({
        connectionId: z.string(),
        method: z.string().optional(),
        data: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    { skills: ['omniweaver-source-auth'] },
    async ({ connectionId, method, data }) =>
      options.auth.refresh(
        connectionId,
        method,
        data as import('@omniweaver/collector-sdk/auth').AuthJson,
      ),
    z.object({}).passthrough(),
  );
  add(
    'auth_login_start',
    'Start auth login',
    'Start or resume a dynamic login session. An existing active session for the connection is returned so the owner can continue it or cancel it before starting again. Use the returned interaction; QR images and links are display data, while sensitive fields are submitted back.',
    z
      .object({ connectionId: z.string(), method: z.string().optional() })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    { skills: ['omniweaver-source-auth'] },
    async ({ connectionId, method }, ctx) =>
      authContent(
        await options.auth.start(
          connectionId,
          method,
          ctx?.authInfo?.clientId ?? 'owner',
        ),
      ),
    z.object({}).passthrough(),
  );
  add(
    'auth_login_get',
    'Get auth login',
    'Read login state. This does not advance OAuth, device polling or timers.',
    z.object({ sessionId: uuid }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-auth'] },
    async ({ sessionId }) => {
      const value = options.auth.getSession(sessionId);
      if (!value)
        throw new CollectionError(
          'LOGIN_SESSION_UNAVAILABLE',
          '登录会话不可用',
        );
      return authContent(value);
    },
    z.object({}).passthrough(),
  );
  add(
    'auth_login_submit',
    'Submit auth interaction',
    'Submit one dynamic interaction action. Use a new UUID submissionId per action; retry the same id only with the same values.',
    z
      .object({
        sessionId: uuid,
        interactionId: uuid,
        actionId: z.string(),
        submissionId: uuid,
        values: z.record(z.string(), z.union([z.string(), z.boolean()])),
      })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
    'write',
    { skills: ['omniweaver-source-auth'] },
    async ({ sessionId, interactionId, actionId, submissionId, values }) =>
      authContent(
        await options.auth.submit(sessionId, {
          interactionId,
          actionId,
          submissionId,
          values,
        }),
      ),
    z.object({}).passthrough(),
  );
  add(
    'auth_login_cancel',
    'Cancel auth login',
    'Cancel a login session. Idempotent; a committed session returns succeeded.',
    z.object({ sessionId: uuid }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { skills: ['omniweaver-source-auth'] },
    async ({ sessionId }) => authContent(await options.auth.cancel(sessionId)),
    z.object({}).passthrough(),
  );
}
