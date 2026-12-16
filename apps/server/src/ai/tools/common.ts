import { z } from 'zod';
import { CollectionError, toCollectionError } from '@omniweaver/collector-engine';
import { CompilationError, textPrefix } from '@omniweaver/runtime';
import { redact } from '../redaction.ts';
import type { StoredItem } from '@omniweaver/collector-engine';
import type { SettingsStore } from '../../persistence/settings.ts';
export const noInput = z.object({}).strict();
export const uuid = z.string().uuid().toLowerCase();
export const pagination = {
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).max(1_000_000).optional(),
};
export function publicToolError(error: unknown) {
  if (error instanceof CompilationError) {
    const diagnostic = textPrefix(String(redact(error.message)), 4000);
    return { code: toCollectionError(error).code, message: diagnostic, details: {} };
  }
  const networkCodes = new Set([
    'HTTP_FAILED',
    'HTTP_TIMEOUT',
    'HTTP_ABORTED',
    'NETWORK_DENIED',
    'DNS_FAILED',
    'REDIRECT_LIMIT',
    'URL_LIMIT',
    'HTTP_BODY_LIMIT',
    'HTTP_HEADER_LIMIT',
    'INVALID_HTTP_METHOD',
    'INVALID_HTTP_HEADER',
    'INVALID_DOH_CONFIG',
    'INVALID_ENCODING',
  ]);
  if (error instanceof Error && networkCodes.has(error.message))
    return {
      code: error.message,
      message:
        error.message === 'NETWORK_DENIED'
          ? '平台网络策略拒绝该请求；这不能证明目标站点已下线。'
          : error.message,
      details: {},
    };
  if (error instanceof z.ZodError) {
    // Derive hints from schema paths/bounds, never from raw inputs or custom
    // validation messages (which may contain sensitive provider data).
    const hints = error.issues.slice(0, 5).map((issue) => {
      const field =
        issue.path
          .slice(0, 3)
          .map((key) =>
            typeof key === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key)
              ? key
              : '字段',
          )
          .join('.') || '输入参数';
      if (issue.code === 'too_small' && typeof issue.minimum === 'number')
        return `${field} 不得小于 ${issue.minimum}`;
      if (issue.code === 'too_big' && typeof issue.maximum === 'number')
        return `${field} 不得大于 ${issue.maximum}`;
      return `${field} 不符合要求`;
    });
    return {
      code: 'INVALID_ARGUMENT',
      message: `参数校验失败：${hints.join('；')}`,
      details: {},
    };
  }
  return error instanceof CollectionError
    ? { code: error.code, message: String(redact(error.message)), details: {} }
    : { code: 'TOOL_FAILED', message: 'Tool execution failed', details: {} };
}
export const summaryItem = (item: StoredItem, includeContent: boolean) => {
  const { content, contentHtml, translation, ...rest } = item;
  const { content: translatedBody, ...translatedFields } = translation ?? {};
  return includeContent
    ? item
    : {
        ...rest,
        ...(translation
          ? {
              translation: {
                ...translatedFields,
                ...(translatedBody && {
                  contentPreview: textPrefix(translatedBody, 400),
                }),
              },
            }
          : {}),
        ...(typeof content === 'string' && content.length > 0
          ? { contentPreview: textPrefix(content, 400) }
          : {}),
        ...(typeof contentHtml === 'string' && contentHtml.length > 0
          ? { contentHtmlPreview: textPrefix(contentHtml, 400) }
          : {}),
      };
};
export async function proxyStatus(settings: SettingsStore) {
  const stored = await settings.get('proxy_url');
  const effective = stored ?? process.env.PROXY_URL;
  return {
    configured: Boolean(effective),
    url: effective ? new URL(effective).origin : null,
    hasCredentials: Boolean(effective && new URL(effective).username),
    source: stored ? 'database' : effective ? 'environment' : null,
  };
}
