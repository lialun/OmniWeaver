import { z } from 'zod';
import { defaultLimits, compilerLimits } from '@omniweaver/runtime/contracts';
import {
  collectorDeclarations,
  MAX_MEDIA_ASSET_BYTES,
  MAX_ASSET_PUT_BYTES,
} from '@omniweaver/collector-sdk/host';
import { resultSchema } from '@omniweaver/collector-sdk/contracts';
import { sourceInputSchema } from './contracts.ts';

/** Generated from the same definitions used to validate and run guest code. */
export function collectorContract() {
  return {
    contractVersion: 1,
    declarations: collectorDeclarations,
    sourceSchema: z.toJSONSchema(sourceInputSchema, { io: 'input' }),
    resultSchema: z.toJSONSchema(resultSchema, { io: 'input' }),
    runtime: {
      ...defaultLimits,
      timeoutMs: 120_000,
      sourceMaxBytes: 64 * 1024,
      compiler: compilerLimits,
      typeImports: ['@omniweaver/collector-sdk'],
      moduleImports: true,
      backend: process.env.OMNI_EXECUTION_MODE==='standard'?'node-process':'node-gvisor',
      ...(process.env.OMNI_EXECUTION_MODE==='standard' && {
        workspaceLimits: {regularFilesOnly:true,entries:8192,depth:64,checkpoint:'on process termination after cleanup'},
        isolation: 'Separate unprivileged executor container per lane, one fresh child at a time. Only for a single trust domain.',
      }),
      workspace: '/work/{sourceId}',
      dependencies:
        'npm; isolated install; retained lockfile; no package approval',
      http: {
        maxTextBytes: 8 * 1024 * 1024,
        maxBinaryBytes: MAX_MEDIA_ASSET_BYTES,
        maxRequestBodyBytes: 1024 * 1024,
        maxRedirects: 5,
        timeoutMs: 15_000,
      },
      html: { maxInputBytes: 8 * 1024 * 1024, maxRows: 1000 },
      assets: {
        maxBinaryBytes: MAX_MEDIA_ASSET_BYTES,
        maxPutBytes: MAX_ASSET_PUT_BYTES,
        maxTotalBytesPerRun: MAX_MEDIA_ASSET_BYTES,
        timeoutMs: 120_000,
      },
      browser: {
        maxSessions: 3,
        maxSelectorLength: 1024,
        maxTimeoutMs: 60_000,
        maxNetworkRecords: 100,
      },
    },
    capabilities: [
      'sourceUrl',
      'config',
      'http.request',
      'rss.read',
      'article.read',
      'html.query',
      'assets.download',
      'assets.put',
      'browser.command',
      'sleep',
      'log',
      'crypto.digest',
      'history.lookup',
      'history.excluded',
      'history.recent',
    ],
  };
}
