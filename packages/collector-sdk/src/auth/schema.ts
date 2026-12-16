/**
 * Machine-readable auth schemas for discovery and MCP contract responses.
 * Runtime enforcement lives in the host; these are the public shapes used by
 * AI clients to construct valid drivers and interactions.
 */
import { z } from 'zod';
import { driverDefinitionSchema } from './installation.ts';
const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const number = { type: 'number' } as const;

export const authDefinitionSchema = z.toJSONSchema(driverDefinitionSchema);
export const authRefreshSchema = z.strictObject({
  data: z.json(),
  notBefore: z.iso.datetime({ offset: true }),
});

export const authEventSchema = {
  oneOf: [
    {
      type: 'object',
      required: ['type', 'method'],
      properties: { type: { const: 'begin' }, method: string },
    },
    {
      type: 'object',
      required: ['type', 'interactionId', 'actionId', 'values'],
      properties: {
        type: { const: 'input' },
        interactionId: string,
        actionId: string,
        values: {
          type: 'object',
          additionalProperties: {
            oneOf: [
              string,
              boolean,
              {
                type: 'object',
                required: ['ref'],
                properties: { ref: string },
              },
            ],
          },
        },
      },
    },
    {
      type: 'object',
      required: ['type', 'key'],
      properties: { type: { const: 'timer' }, key: string },
    },
    {
      type: 'object',
      required: ['type', 'channel', 'response'],
      properties: {
        type: { const: 'callback' },
        channel: string,
        response: { type: 'object' },
      },
    },
    {
      type: 'object',
      required: ['type', 'operation', 'status'],
      properties: {
        type: { const: 'protocol' },
        operation: { type: 'object' },
        status: { enum: ['completed', 'denied', 'failed'] },
        result: { type: 'object' },
        errorCode: string,
      },
    },
    {
      type: 'object',
      required: ['type', 'credentials'],
      properties: {
        type: { const: 'verify' },
        credentials: { type: 'object' },
      },
    },
    {
      type: 'object',
      required: ['type', 'credentials', 'data'],
      properties: {
        type: { const: 'refresh' },
        credentials: { type: 'object' },
        data: {},
      },
    },
  ],
} as const;

export const authOutputSchema = {
  oneOf: [
    {
      type: 'object',
      required: ['outcome', 'state'],
      properties: {
        outcome: { const: 'wait' },
        state: {},
        interaction: { type: 'object' },
        clearInteraction: boolean,
        wake: {
          type: 'object',
          required: ['key', 'afterMs'],
          properties: { key: string, afterMs: number },
        },
      },
    },
    {
      type: 'object',
      required: ['outcome', 'credentials', 'verification'],
      properties: {
        outcome: { const: 'complete' },
        account: {
          type: 'object',
          additionalProperties: false,
          required: ['ref'],
          properties: { ref: string },
        },
        credentials: { type: 'object' },
        verification: { type: 'object' },
        // JSON Schema inputs are already JSON. Avoid z.json()'s root-relative
        // recursive $defs when embedding this field inside the output union.
        refresh: z.toJSONSchema(authRefreshSchema.extend({ data: z.unknown() })),
      },
    },
    {
      type: 'object',
      required: ['outcome', 'code', 'message'],
      properties: {
        outcome: { const: 'fail' },
        code: string,
        message: string,
        details: { type: 'object', additionalProperties: { oneOf: [string, number, boolean] } },
      },
    },
  ],
} as const;

export const authComputationSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['input', 'now', 'randomBytes'],
  properties: {
    input: {},
    now: { type: 'string', format: 'date-time' },
    randomBytes: {},
  },
} as const;

export const authInteractionSchema = {
  type: 'object',
  required: ['title', 'blocks', 'fields', 'actions'],
  properties: {
    title: string,
    blocks: {
      type: 'array',
      maxItems: 20,
      items: {
        oneOf: [
          {
            type: 'object',
            required: ['type', 'text'],
            properties: { type: { const: 'text' }, text: string },
          },
          {
            type: 'object',
            required: ['type', 'image', 'alt'],
            properties: {
              type: { const: 'image' },
              image: { type: 'object' },
              alt: string,
            },
          },
          {
            type: 'object',
            required: ['type', 'text', 'label', 'copyable'],
            properties: {
              type: { const: 'code' },
              text: string,
              label: string,
              copyable: boolean,
            },
          },
          {
            type: 'object',
            required: ['type', 'href', 'label', 'purpose'],
            properties: {
              type: { const: 'link' },
              href: string,
              label: string,
              purpose: { enum: ['authorize', 'help'] },
            },
          },
        ],
      },
    },
    fields: { type: 'array', maxItems: 10, items: { type: 'object' } },
    actions: { type: 'array', maxItems: 8, items: { type: 'object' } },
    expiresInMs: number,
  },
} as const;
