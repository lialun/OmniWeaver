import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import { authSiteSetupInputSchema } from '@omniweaver/collector-sdk/auth';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import {
  connectionInputSchema,
  driverInputSchema,
  authLoginRequestFields,
} from '../../../src/auth/validation.ts';
import type { AuthService } from '../../../src/auth/service.ts';

import { noInput, uuid } from '../../../src/ai/tools/common.ts';
import type {
  PlatformServices,
  ToolAttachment,
} from '../../../src/ai/tools/index.ts';
export function registerAuthTools(
  options: PlatformServices,
  add: BindingAdder,
) {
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
    driverInputSchema.extend({
      expectedUpdatedAt: z.iso.datetime().nullable().optional(),
    }),
    { ...write, openWorldHint: false },
    'write',
    guidance,
    async ({ expectedUpdatedAt, ...input }) =>
      options.auth.saveDriver(input, expectedUpdatedAt ?? null),
    z.object({}).passthrough(),
  );
  add(
    'auth_drivers_delete',
    z.object({ key: z.string(), expectedUpdatedAt: z.iso.datetime() }).strict(),
    { ...write, destructiveHint: true },
    'write',
    guidance,
    async ({ key, expectedUpdatedAt }) => {
      await options.auth.deleteDriver(key, expectedUpdatedAt);
      return { deleted: true };
    },
    z.object({ deleted: z.boolean() }),
  );
  add(
    'auth_connections_save',
    connectionInputSchema,
    write,
    'write',
    guidance,
    async (input) => options.auth.saveConnection(input),
    z.object({}).passthrough(),
  );
  add(
    'auth_connections_delete',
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
    z
      .object({
        connection: connectionInputSchema.omit({ id: true }),
        method: z.string().optional(),
        ...authLoginRequestFields,
      })
      .strict(),
    { ...write, openWorldHint: true, idempotentHint: false },
    'write',
    guidance,
    async ({ connection, method, requestId, retry }, ctx) =>
      authContent(
        await options.auth.startNew(connection, {
          method: method,
          clientId: ctx?.authInfo?.clientId ?? 'owner',
          requestId,
          retry,
        }),
      ),
    z.object({}).passthrough(),
  );
  // Auth drivers and bindings --------------------------------------------
  const driverKey = z.string().min(1).max(128);
  add(
    'auth_application_secrets_list',
    z.strictObject({ driverKey }),
    read,
    'read',
    guidance,
    async ({ driverKey }) => ({
      names: await options.auth.applicationSecrets(driverKey),
    }),
    z.object({ names: z.array(z.string()) }),
  );
  add(
    'auth_site_setup_get',
    z.strictObject({ driverKey }),
    read,
    'read',
    guidance,
    ({ driverKey }) => options.auth.siteSetup(driverKey),
    z.object({}).passthrough(),
  );
  add(
    'auth_site_setup_save',
    authSiteSetupInputSchema.extend({
      driverKey,
      profiles: authSiteSetupInputSchema.shape.profiles.element
        .omit({ clientSecret: true })
        .array()
        .min(1)
        .max(10),
    }),
    write,
    'write',
    guidance,
    ({ driverKey, ...input }) => options.auth.saveSiteSetup(driverKey, input),
    z.object({}).passthrough(),
  );
  add(
    'auth_application_secrets_set',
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
    noInput,
    read,
    'read',
    guidance,
    async () => ({ items: await options.auth.sites() }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'auth_sites_login',
    z
      .object({
        driverKey: z.string(),
        method: z.string().optional(),
        templateConnectionId: z.string().optional(),
        label: z.string().trim().min(1).max(200).optional(),
        ...authLoginRequestFields,
      })
      .strict(),
    { ...write, openWorldHint: true, idempotentHint: false },
    'write',
    guidance,
    async (
      { driverKey, method, label, templateConnectionId, requestId, retry },
      ctx,
    ) =>
      authContent(
        await options.auth.siteLogin(driverKey, {
          method: method,
          label: label,
          clientId: ctx?.authInfo?.clientId ?? 'owner',
          templateConnectionId: templateConnectionId,
          requestId,
          retry,
        }),
      ),
    z.object({}).passthrough(),
  );
  add(
    'auth_connections_rename',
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
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { skills: ['omniweaver-source-auth'] },
    async () => ({ items: await options.auth.connections() }),
    z.object({ items: z.array(z.any()) }),
  );
  add(
    'auth_connections_get',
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
    z
      .object({
        connectionId: z.string(),
        method: z.string().optional(),
        ...authLoginRequestFields,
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
    async ({ connectionId, method, requestId, retry }, ctx) =>
      authContent(
        await options.auth.start(connectionId, {
          method: method,
          clientId: ctx?.authInfo?.clientId ?? 'owner',
          requestId,
          retry,
        }),
      ),
    z.object({}).passthrough(),
  );
  add(
    'auth_login_get',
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
