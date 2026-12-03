import { z } from 'zod';
import { jsonSchema } from '../contracts/index.ts';
const id = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const origin = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    );
  }, 'origin must be scheme://host[:port] without path or credentials');

const network = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    origin,
    pathPrefix: z.string().startsWith('/').max(1024),
    methods: z
      .array(z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']))
      .min(1)
      .max(6),
    publicResponsePaths: z
      .array(z.string().min(1).max(512))
      .max(50)
      .default([]),
    displayResponse: z.literal('image').optional(),
  })
  .strict();
export const authPolicySchema = z
  .object({
    network: z.array(network).max(50),
    browserOrigins: z.array(origin).max(20),
    cookieDomains: z.array(z.string().min(1).max(512)).max(50),
    externalOrigins: z.array(origin).max(20),
    callbackIssuers: z.array(z.string().max(512)).max(20),
    secretCompute: z.boolean().default(false),
    secretPageOrigins: z.array(origin).max(20).default([]),
    maxSessionSeconds: z.number().int().min(60).max(1800).default(600),
  })
  .strict();

export const credentialTargetSchema = z
  .object({
    output: id,
    secretName: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,127}$/),
    format: z.enum([
      'secret',
      'cookie_header',
      'browser_cookies_json',
      'oauth2',
    ]),
    useAt: z.array(origin).min(1).max(20),
  })
  .strict();

export const oauthProfileSchema = z
  .object({
    id: id,
    authorizationEndpoint: z.string().url().optional(),
    tokenEndpoint: z.string().url(),
    deviceAuthorizationEndpoint: z.string().url().optional(),
    issuer: z.string().min(1).max(512).optional(),
    clientId: z.string().min(1).max(512),
    clientSecretName: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_.-]{0,127}$/)
      .optional(),
    clientAuthentication: z.enum([
      'none',
      'client_secret_basic',
      'client_secret_post',
    ]),
    scopes: z.array(z.string().min(1).max(512)).max(50),
    allowedParameters: z.array(z.string().min(1).max(128)).max(50),
    resourceOrigins: z.array(origin).min(1).max(20),
    tokenParameters: z
      .record(z.string().max(128), z.string().max(4096))
      .optional(),
    oidc: z
      .object({
        issuer: z.string().min(1).max(512),
        jwksUri: z.string().url(),
        audience: z.string().min(1).max(512),
      })
      .strict()
      .optional(),
  })
  .strict();

export const authSetupSchema = z
  .object({
    instructions: z.string().max(4000).optional(),
    helpUrl: z
      .string()
      .url()
      .refine((value) => {
        const u = new URL(value);
        return u.protocol === 'https:' && !u.username && !u.password;
      })
      .optional(),
    params: jsonSchema.default({}),
    policy: authPolicySchema,
    credentialTargets: z.array(credentialTargetSchema).max(20),
    oauthProfiles: z
      .array(
        oauthProfileSchema.omit({ clientId: true, clientSecretName: true }),
      )
      .min(1)
      .max(10),
    useProxy: z.boolean().default(false),
  })
  .strict();
export const authSiteSetupInputSchema = z
  .object({
    driverHash: z.string().min(1).max(128),
    profiles: z
      .array(
        z
          .object({
            id,
            clientId: z.string().trim().min(1).max(512),
            clientSecret: z.string().min(1).max(65536).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(10),
  })
  .strict();

export const driverDefinitionSchema = z
  .object({
    apiVersion: z.literal(1),
    setup: authSetupSchema.optional(),
    methods: z
      .array(
        z
          .object({
            id,
            label: z.string().min(1).max(200),
            description: z.string().max(2000).optional(),
            verification: z.enum(['required', 'optional']),
            outputs: z.array(id).min(1).max(20),
            requiredCapabilities: z.array(z.string().min(1).max(128)).max(50),
          })
          .strict(),
      )
      .min(1)
      .max(20),
    defaultMethod: id,
    requiredCapabilities: z.array(z.string().min(1).max(128)).max(50),
    outputs: z
      .array(
        z
          .object({
            name: id,
            label: z.string().min(1).max(200),
            kind: z.enum(['secret', 'cookies', 'oauth2']),
            required: z.boolean(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();
