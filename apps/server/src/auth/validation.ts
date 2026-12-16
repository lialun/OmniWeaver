import { driverDefinitionSchema } from '@omniweaver/collector-sdk/auth';
import {
  authPolicySchema,
  credentialTargetSchema,
  oauthProfileSchema,
} from '@omniweaver/collector-sdk/auth';
export {
  authPolicySchema,
  credentialTargetSchema,
  oauthProfileSchema,
} from '@omniweaver/collector-sdk/auth';
import { jsonSchema } from '@omniweaver/collector-sdk/contracts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { textPrefix, compile } from '@omniweaver/runtime';
import type { PreparedCode } from '@omniweaver/runtime';
import {
  authComputationEntryCheck,
  authDeclarations,
  authEntryCheck,
} from '@omniweaver/collector-sdk/auth/host';
import type {
  AuthBindingPolicy,
  CredentialTarget,
  LoginDriverDefinition,
  OAuthProfile,
} from '@omniweaver/collector-sdk/auth';
import { CollectionError } from '@omniweaver/collector-engine';

export const authSessionLimits = {
  handles: 2048,
  sealedBytes: 16 * 1024 * 1024,
  hostCalls: 3000,
  activeLogins: 4,
  startRequests: 128,
  qrTextCharacters: 4096,
} as const;
export const authLoginRequestFields = {
  requestId: z
    .uuid()
    .toLowerCase()
    .describe(
      'Client-generated identity for one login intent; retain it when the creation acknowledgement is unknown.',
    )
    .optional(),
  retry: z
    .boolean()
    .describe(
      'Recover only this recorded request; never start another authorization when the request is unavailable. Requires requestId.',
    )
    .optional(),
};
export const authEventOutputBytes = 256 * 1024;

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const RESERVED_OAUTH_PARAMETERS = new Set([
  'state',
  'nonce',
  'redirect_uri',
  'code',
  'code_verifier',
  'code_challenge',
  'code_challenge_method',
  'grant_type',
  'client_secret',
  'client_id',
  'response_type',
  'device_code',
  'refresh_token',
]);

export const CAPABILITIES = new Set([
  'application.credentials',
  'compute',
  'crypto.digest',
  'crypto.hmac',
  'http.request',
  'values.select',
  'values.format',
  'values.test',
  'assets.image',
  'cookies.capture',
  'credentials.normalize',
  'credentials.verify',
  'credentials.identify',
  'browser.open',
  'browser.command',
  'browser.evaluate',
  'callbacks.create',
  'links.create',
  'oauth2.authorization_code',
  'oauth2.device_code',
  'protocol.status',
]);

function validateReferences(definition: LoginDriverDefinition) {
  const outputs = new Set<string>();
  for (const output of definition.outputs) {
    if (outputs.has(output.name))
      throw new CollectionError('AUTH_DRIVER_INVALID', 'duplicate output');
    outputs.add(output.name);
  }
  const methods = new Set<string>();
  for (const method of definition.methods) {
    if (methods.has(method.id))
      throw new CollectionError('AUTH_DRIVER_INVALID', 'duplicate method');
    methods.add(method.id);
    if (!method.outputs.length)
      throw new CollectionError(
        'AUTH_DRIVER_INVALID',
        'method output required',
      );
    for (const output of method.outputs)
      if (!outputs.has(output))
        throw new CollectionError(
          'AUTH_DRIVER_INVALID',
          `unknown method output: ${output}`,
        );
    if (
      !method.outputs.some(
        (name) => definition.outputs.find((o) => o.name === name)?.required,
      )
    )
      throw new CollectionError(
        'AUTH_DRIVER_INVALID',
        'method must contain a required output',
      );
    for (const capability of method.requiredCapabilities)
      if (!CAPABILITIES.has(capability))
        throw new CollectionError(
          'AUTH_DRIVER_INVALID',
          `unknown capability: ${capability}`,
        );
  }
  if (!methods.has(definition.defaultMethod))
    throw new CollectionError('AUTH_DRIVER_INVALID', 'invalid defaultMethod');
  for (const capability of definition.requiredCapabilities)
    if (!CAPABILITIES.has(capability))
      throw new CollectionError(
        'AUTH_DRIVER_INVALID',
        `unknown capability: ${capability}`,
      );
}

export function validateDriverInput(input: unknown) {
  const parsed = driverDefinitionSchema.safeParse(
    (input as { definition?: unknown } | null)?.definition,
  );
  if (!parsed.success)
    throw new CollectionError(
      'AUTH_DRIVER_INVALID',
      parsed.error.issues.map((issue) => issue.message).join('; '),
    );
  validateReferences(parsed.data);
  if (parsed.data.setup)
    validateBinding(
      {
        ...parsed.data.setup,
        key: 'setup-validation',
        driverKey: String((input as { key?: unknown }).key),
        label: 'Setup',
        oauthProfiles: parsed.data.setup.oauthProfiles.map((profile) => ({
          ...profile,
          clientId: 'validation-only',
        })),
        defaultMethod: parsed.data.defaultMethod,
      },
      parsed.data,
    );
  if (Buffer.byteLength(JSON.stringify(parsed.data), 'utf8') > 32 * 1024)
    throw new CollectionError('AUTH_DRIVER_INVALID', 'definition too large');
  const value = input as {
    key?: unknown;
    name?: unknown;
    description?: unknown;
    code?: unknown;
    computations?: unknown;
  };
  if (typeof value.key !== 'string' || !id.safeParse(value.key).success)
    throw new CollectionError('AUTH_DRIVER_INVALID', 'invalid key');
  if (
    typeof value.name !== 'string' ||
    !value.name.trim() ||
    value.name.length > 200
  )
    throw new CollectionError('AUTH_DRIVER_INVALID', 'invalid name');
  const description = value.description ?? '';
  if (typeof description !== 'string' || description.length > 4000)
    throw new CollectionError('AUTH_DRIVER_INVALID', 'invalid description');
  if (typeof value.code !== 'string' || !value.code)
    throw new CollectionError('AUTH_DRIVER_INVALID', 'code required');
  if (value.code.length > 64 * 1024)
    throw new CollectionError('AUTH_DRIVER_INVALID', 'code too large');
  const computationSchema: z.ZodType<Record<string, string>> = z.record(
    z.string().min(1).max(128),
    z.string(),
  );
  const computations:
    { success: true; data: Record<string, string> } | { success: false } =
    value.computations === undefined
      ? { success: true, data: {} }
      : computationSchema.safeParse(value.computations);
  if (!computations.success)
    throw new CollectionError('AUTH_DRIVER_INVALID', 'invalid computations');
  const entries = Object.entries(computations.data);
  if (entries.length > 16)
    throw new CollectionError('AUTH_DRIVER_INVALID', 'too many computations');
  let total = 0;
  for (const [name, source] of entries) {
    if (!id.safeParse(name).success)
      throw new CollectionError(
        'AUTH_DRIVER_INVALID',
        `invalid computation name: ${name}`,
      );
    const bytes = Buffer.byteLength(source, 'utf8');
    total += bytes;
    if (bytes > 256 * 1024)
      throw new CollectionError(
        'AUTH_DRIVER_INVALID',
        `computation too large: ${name}`,
      );
  }
  if (total > 1024 * 1024)
    throw new CollectionError('AUTH_DRIVER_INVALID', 'computations too large');
  return {
    key: value.key,
    name: value.name,
    description,
    definition: parsed.data,
    code: value.code,
    computations: computations.data,
  };
}

export async function compileDriver(input: {
  definition: LoginDriverDefinition;
  code: string;
  computations: Record<string, string>;
}) {
  let prepared: PreparedCode;
  const computations: Record<string, PreparedCode> = {};
  try {
    prepared = await compile(input.code, {
      moduleName: '@omniweaver/collector-sdk/auth',
      declarations: authDeclarations,
      entryCheck: authEntryCheck,
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('TYPE_ERROR'))
      throw new CollectionError(
        'AUTH_DRIVER_INVALID',
        textPrefix(error.message, 4000),
      );
    if (error instanceof Error && error.message === 'SOURCE_LIMIT')
      throw new CollectionError('AUTH_DRIVER_INVALID', 'code too large');
    throw error;
  }
  for (const [name, source] of Object.entries(input.computations)) {
    try {
      computations[name] = await compile(
        source,
        {
          moduleName: '@omniweaver/collector-sdk/auth',
          declarations: authDeclarations,
          entryCheck: authComputationEntryCheck,
        },
        { maxSourceBytes: 256 * 1024 },
      );
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('TYPE_ERROR'))
        throw new CollectionError(
          'AUTH_DRIVER_INVALID',
          `computation ${name}: ${textPrefix(error.message, 3000)}`,
        );
      if (error instanceof Error && error.message === 'SOURCE_LIMIT')
        throw new CollectionError(
          'AUTH_DRIVER_INVALID',
          `computation ${name} too large`,
        );
      throw error;
    }
  }
  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        definition: input.definition,
        code: input.code,
        computations: Object.keys(input.computations)
          .sort()
          .map((key) => [key, input.computations[key]]),
      }),
    )
    .digest('hex');
  return { prepared, computations, codeHash: hash };
}

export function validateBinding(input: unknown, driver: LoginDriverDefinition) {
  const value = input as Record<string, unknown>;
  if (
    typeof value.key !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(value.key)
  )
    throw new CollectionError('AUTH_CONNECTION_INVALID', 'invalid id');
  if (
    typeof value.label !== 'string' ||
    !value.label.trim() ||
    value.label.length > 200
  )
    throw new CollectionError('AUTH_BINDING_INVALID', 'invalid label');
  const policy = authPolicySchema.safeParse(value.policy);
  if (!policy.success)
    throw new CollectionError(
      'AUTH_BINDING_INVALID',
      policy.error.issues.map((issue) => issue.message).join('; '),
    );
  const targets = z
    .array(credentialTargetSchema)
    .max(20)
    .safeParse(value.credentialTargets ?? []);
  if (!targets.success)
    throw new CollectionError(
      'AUTH_BINDING_INVALID',
      'invalid credentialTargets',
    );
  const profiles = z
    .array(oauthProfileSchema)
    .max(10)
    .safeParse(value.oauthProfiles ?? []);
  if (!profiles.success)
    throw new CollectionError('AUTH_BINDING_INVALID', 'invalid oauthProfiles');
  const outputNames = new Set(driver.outputs.map((output) => output.name));
  const targetNames = new Set<string>();
  for (const target of targets.data) {
    if (!outputNames.has(target.output))
      throw new CollectionError(
        'AUTH_BINDING_INVALID',
        'credential target output unknown',
      );
    if (targetNames.has(target.secretName))
      throw new CollectionError(
        'AUTH_BINDING_INVALID',
        'duplicate secret target',
      );
    targetNames.add(target.secretName);
  }
  const method =
    value.defaultMethod === undefined || value.defaultMethod === null
      ? driver.defaultMethod
      : value.defaultMethod;
  if (
    typeof method !== 'string' ||
    !driver.methods.some((item) => item.id === method)
  )
    throw new CollectionError('AUTH_BINDING_INVALID', 'invalid defaultMethod');
  const policyValue = policy.data as AuthBindingPolicy;
  for (const profile of profiles.data as OAuthProfile[]) {
    const reservedNames = [
      ...profile.allowedParameters,
      ...Object.keys(profile.tokenParameters ?? {}),
    ].filter((name) => RESERVED_OAUTH_PARAMETERS.has(name));
    if (reservedNames.length)
      throw new CollectionError(
        'AUTH_BINDING_INVALID',
        `OAuth profile overrides reserved parameters: ${reservedNames.join(', ')}`,
      );
    for (const endpoint of [
      profile.authorizationEndpoint,
      profile.tokenEndpoint,
      profile.deviceAuthorizationEndpoint,
      profile.oidc?.jwksUri,
    ].filter((value): value is string => Boolean(value))) {
      const url = new URL(endpoint);
      const granted = policyValue.network.some(
        (grant) =>
          grant.origin === url.origin &&
          (grant.pathPrefix === '/' ||
            url.pathname === grant.pathPrefix ||
            url.pathname.startsWith(`${grant.pathPrefix}/`)),
      );
      if (!granted)
        throw new CollectionError(
          'AUTH_BINDING_INVALID',
          `OAuth endpoint not granted: ${url.href}`,
        );
    }
    for (const resource of profile.resourceOrigins) {
      for (const target of targets.data)
        if (!target.useAt.includes(resource)) continue;
    }
  }
  if (value.useProxy !== undefined && typeof value.useProxy !== 'boolean')
    throw new CollectionError('AUTH_BINDING_INVALID', 'invalid useProxy');
  for (const [name, part] of [
    ['params', value.params],
    ['policy', policy.data],
    ['credentialTargets', targets.data],
    ['oauthProfiles', profiles.data],
  ] as const) {
    if (Buffer.byteLength(JSON.stringify(part ?? null), 'utf8') > 64 * 1024)
      throw new CollectionError('AUTH_BINDING_INVALID', `${name} is too large`);
  }
  return {
    key: value.key,
    label: value.label,
    driverKey: String(value.driverKey ?? ''),
    params: jsonSchema.parse(value.params ?? {}),
    policy: policyValue,
    credentialTargets: targets.data as CredentialTarget[],
    oauthProfiles: profiles.data as OAuthProfile[],
    defaultMethod: method,
    useProxy: Boolean(value.useProxy),
  };
}

export const connectionInputSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,127}$/)
      .optional(),
    driverKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
    label: z.string().trim().min(1).max(200),
    params: jsonSchema.default({}),
    policy: authPolicySchema,
    credentialTargets: z.array(credentialTargetSchema).max(20),
    oauthProfiles: z.array(oauthProfileSchema).max(10).default([]),
    defaultMethod: z.string().nullable().optional(),
    useProxy: z.boolean().default(false),
  })
  .strict();
export const driverInputSchema = z
  .object({
    key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
    name: z.string().min(1).max(200),
    description: z.string().max(4000).default(''),
    definition: driverDefinitionSchema,
    code: z
      .string()
      .min(1)
      .max(64 * 1024),
    computations: z.record(z.string(), z.string()).default({}),
  })
  .strict();
