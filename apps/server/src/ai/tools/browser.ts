import { CollectionError } from '@omniweaver/collector-engine';
import {
  browserProviderSchema,
  browserOriginSchema,
} from '@omniweaver/collector-sdk/contracts';
import { z } from 'zod';

import { uuid } from './common.ts';
import { readBinaryAsset } from '../assets.ts';
import { imageFingerprint } from '../../source/image-fingerprint.ts';
import type { PlatformServices, ToolAdder } from './index.ts';
export function registerBrowserTools(
  options: PlatformServices,
  add: ToolAdder,
) {
  const browserSession = z.object({ sessionId: uuid }).strict();
  const frameTarget = {
    frameUrlIncludes: z.string().min(1).max(4096).optional(),
  };
  add(
    'browser_session_open',
    'Open browser session',
    'Open an isolated platform browser session. Set provider to compare installed browsers (chrome for Google Chrome, obscura for Obscura). Omit it to use the selected source browser or, if unselected, the platform fallback. Without sourceId it is anonymous; useProxy explicitly selects the configured platform proxy. Optional sourceId injects that source cookie/proxy context and its proxy setting takes precedence. Sessions are in-memory with a 5 minute idle and 30 minute absolute lifetime.',
    z
      .object({
        sourceId: uuid.optional(),
        url: z.string().url().optional(),
        useProxy: z.boolean().optional(),
        provider: browserProviderSchema.optional(),
        viewport: z
          .object({
            width: z.number().int().min(1).max(10000),
            height: z.number().int().min(1).max(10000),
          })
          .strict()
          .optional(),
        frameOrigins: z
          .array(browserOriginSchema)
          .max(8)
          .optional()
          .describe(
            'Additional embedded-frame origins. Source-authenticated tasks must declare matching browserFrameOrigins grants. The top-level page stays on the source origin.',
          ),
      })
      .strict(),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async (input, ctx) =>
      options.browser.open(
        input,
        ctx?.authInfo?.clientId ?? 'owner',
        ctx?.signal,
      ),
    z.object({
      sessionId: z.string(),
      expiresAt: z.string(),
      url: z.string(),
      title: z.string(),
    }),
  );
  add(
    'browser_session_close',
    'Close browser session',
    'Close an isolated browser session. Idempotent only while the session exists.',
    browserSession,
    { readOnlyHint: false, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId }, ctx) =>
      options.browser.close(sessionId, ctx?.authInfo?.clientId ?? 'owner'),
    z.object({ closed: z.boolean() }),
  );
  add(
    'browser_navigate',
    'Navigate',
    'Navigate the current browser session to a public HTTP(S) URL.',
    browserSession.extend({
      url: z.string().url(),
      waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
      timeoutMs: z.number().int().min(1).max(30000).optional(),
    }),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, ...args }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'navigate',
        args,
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_close',
    'Close browser page',
    'Close the current platform browser session. Use browser_session_close for the same idempotent lifecycle operation.',
    browserSession,
    { readOnlyHint: false, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId }, ctx) =>
      options.browser.close(sessionId, ctx?.authInfo?.clientId ?? 'owner'),
    z.object({ closed: z.boolean() }),
  );
  add(
    'browser_snapshot',
    'Snapshot page',
    'Read current page text and links without exposing storage or cookies. Optionally select a CSS element and page its visible text using offset/limit. Follow nextOffset until null for complete text; a missing selector returns found:false.',
    browserSession.extend({
      selector: z.string().min(1).max(1024).optional(),
      ...frameTarget,
      offset: z.number().int().min(0).max(10_000_000).default(0).describe('UTF-16 offset at a complete Unicode character boundary. Continue using the returned nextOffset.'),
      limit: z.number().int().min(1).max(20_000).default(20_000).describe('UTF-16 range budget; must fit at least one complete source character.'),
    }),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, ...args }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'snapshot',
        args,
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_navigate_back',
    'Navigate back',
    'Go back one history entry in the current browser session.',
    browserSession,
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'navigateBack',
        {},
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_find',
    'Find text',
    'Find a text snippet in the current page and return a bounded surrounding excerpt.',
    browserSession.extend({ text: z.string().min(1).max(500) }),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, text }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'find',
        { text },
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_tabs',
    'List tabs',
    'Return the current page tab URL and title. The platform research wrapper intentionally keeps one task page per session.',
    browserSession,
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'tabs',
        {},
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_select_option',
    'Select option',
    'Select an option in a native select element.',
    browserSession.extend({
      selector: z.string().min(1).max(1024),
      value: z.string().max(64 * 1024),
    }),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, selector, value }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'selectOption',
        { selector, value },
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_console_messages',
    'Read console messages',
    'Read recent bounded console/page-error messages from the current session.',
    browserSession,
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'console',
        {},
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_handle_dialog',
    'Handle dialog',
    'Accept or dismiss the current native dialog. Optionally provide prompt text.',
    browserSession.extend({
      dialogId: z.number().int().min(1).optional(),
      accept: z.boolean(),
      promptText: z
        .string()
        .max(64 * 1024)
        .optional(),
    }),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, ...args }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'dialog',
        args,
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_click',
    'Click element',
    'Click one CSS selector in the page or a unique embedded frame selected by frameUrlIncludes. Native input is the default; method:dom activates a visible enabled element when native input was verified to have no effect. Hidden and disabled elements are refused. Verify the resulting page state. Source-authenticated frames require declared origin grants.',
    browserSession.extend({
      selector: z.string().min(1).max(1024),
      ...frameTarget,
      method: z.enum(['native', 'dom']).default('native'),
    }),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, ...args }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'click',
        args,
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_type',
    'Type text',
    'Fill a non-sensitive text input. Do not type passwords into research pages.',
    browserSession.extend({
      selector: z.string().min(1).max(1024),
      text: z.string().max(64 * 1024),
      ...frameTarget,
    }),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, ...args }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'type',
        args,
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_press_key',
    'Press key',
    'Press one keyboard key, such as Enter or PageDown.',
    browserSession.extend({ key: z.string().min(1).max(64) }),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, key }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'pressKey',
        { key },
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_wait_for',
    'Wait for page',
    'Wait for a selector or a bounded time in the current browser session.',
    browserSession.extend({
      selector: z.string().min(1).max(1024).optional(),
      timeMs: z.number().int().min(1).max(30000).optional(),
      ...frameTarget,
    }),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, selector, timeMs, frameUrlIncludes }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'waitFor',
        {
          text: selector,
          timeMs,
          ...(frameUrlIncludes ? { frameUrlIncludes } : {}),
        },
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_take_screenshot',
    'Take screenshot',
    'Take a screenshot of the page or selector and store it as a temporary platform asset.',
    browserSession.extend({
      selector: z.string().min(1).max(1024).optional(),
      fullPage: z.boolean().optional(),
    }),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, ...args }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'screenshot',
        args,
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_evaluate',
    'Evaluate page expression',
    'Evaluate a bounded expression in the page or one embedded frame selected by frameUrlIncludes. Do not read cookies, storage or authorization data. Source-authenticated task sessions deny script evaluation.',
    browserSession.extend({
      ...frameTarget,
      expression: z
        .string()
        .min(1)
        .max(64 * 1024),
    }),
    { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, ...args }, ctx) =>
      options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'evaluate',
        args,
        ctx?.signal,
      ),
    z.unknown(),
  );
  add(
    'browser_network_requests',
    'List network requests',
    'List sanitized network metadata for the current session. Query/body are not exposed.',
    browserSession.extend({
      urlIncludes: z.string().max(4096).optional(),
      method: z.string().max(16).optional(),
      status: z.number().int().min(100).max(599).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, ...args }, ctx) => {
      const records = (await options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'network',
        args,
        ctx?.signal,
      )) as Array<Record<string, unknown>>;
      return records.map(({ body: _body, ...record }) => record);
    },
    z.unknown(),
  );
  add(
    'browser_network_request',
    'Read network request',
    'Read one sanitized network record from the current session by index. Bodies are never returned by this implementation.',
    browserSession.extend({ index: z.number().int().min(0).max(99) }),
    { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded research primitive; source research procedures are shared references.',
    },
    async ({ sessionId, index }, ctx) => {
      const result = (await options.browser.command(
        sessionId,
        ctx?.authInfo?.clientId ?? 'owner',
        'network',
        { limit: Math.max(1, index + 1) },
        ctx?.signal,
      )) as Array<Record<string, unknown>>;
      return result[index] ?? null;
    },
    z.unknown(),
  );

  add(
    'assets_image_fingerprint',
    'Read perceptual image fingerprint',
    'Compute a local phash256-v1 fingerprint for a permanent managed JPEG, PNG or WebP image. No model call or image bytes in the result. Compare equal algorithms using Hamming distance and aspect ratio. Similarity is approximate, not proof of identical text or identity. Missing, unsupported, low-detail or oversized images return fingerprint:null and should follow ordinary recognition. At most 16 MiB and 40 million pixels.',
    z.object({ assetId: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Generic managed-image metadata; tool documentation describes approximation and fallback.',
    },
    async ({ assetId }) => imageFingerprint(options.assets, assetId),
    z.object({
      assetId: z.string(),
      fingerprint: z
        .object({
          algorithm: z.literal('phash256-v1'),
          hash: z.string(),
          width: z.number(),
          height: z.number(),
        })
        .nullable(),
      reason: z.string().optional(),
    }),
  );
  add(
    'assets_get',
    'Get asset',
    'Read a managed asset, including an unexpired preview asset. Images up to 16 MiB include MCP image content and metadata. Large non-image media returns metadata and a resource URI without buffering its bytes; use the authenticated HTTP asset endpoint for streamed/range downloads.',
    z.object({ assetId: z.string() }).strict(),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    { reason: 'Retrieve an identified existing asset.' },
    async ({ assetId }) => {
      let temporary = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
        assetId,
      );
      let store = temporary ? options.temporaryAssets : options.assets;
      let asset = await store.metadata?.(assetId);
      if (!asset && !temporary && options.previewAssets) {
        const preview = await options.previewAssets.metadata?.(assetId);
        if (preview) {
          store = options.previewAssets;
          asset = preview;
          temporary = true;
        }
      }
      let found: Awaited<ReturnType<typeof readBinaryAsset>>;
      if (!asset || asset.contentType.startsWith('image/')) {
        found = await readBinaryAsset(store, assetId);
        if (!found && !temporary && options.previewAssets) {
          found = await readBinaryAsset(options.previewAssets, assetId);
          temporary = true;
        }
        asset = found?.asset;
      }
      if (!asset) throw new CollectionError('ASSET_NOT_FOUND', '资产不存在');
      const value = {
        metadata: {
          assetId: asset.assetId,
          contentType: asset.contentType,
          bytes: asset.bytes,
          sha256: asset.sha256,
        },
        resourceUri: `omniweaver://assets/${temporary ? 'temporary' : 'permanent'}/${asset.assetId}`,
      };
      return {
        value: value,
        content:
          found && asset.contentType.startsWith('image/')
            ? [
                {
                  type: 'image',
                  assetId: asset.assetId,
                  data: found.body.toString('base64'),
                  mimeType: asset.contentType,
                },
              ]
            : [],
      };
    },
    z.object({}).passthrough(),
  );
}
