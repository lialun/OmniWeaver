import { CollectionError } from '@omniweaver/collector-engine';
import type { SettingsStore } from '../../../src/persistence/settings.ts';
import type { TaskMcpService } from '../../../src/tasks/mcp.ts';
import {
  researchSearchBinding,
  researchSearchInput,
  researchUrl,
  type ResearchSearchResult,
} from '../../../src/research/contracts.ts';
import { z } from 'zod';
import { validateSearchArguments } from '../../../src/research/search-validation.ts';
import { textPrefix } from '@omniweaver/runtime';

const settingKey = 'research_search_provider';
const cooldownKey = 'research_search_cooldown';
type Binding = z.output<typeof researchSearchBinding>;
export type SearchProvider = Binding & {
  description: string;
  inputSchema: Record<string, unknown>;
};

/** An owner-selected native MCP tool, not a provider implementation. */
export function createResearchSearch(options: {
  settings: Pick<SettingsStore, 'get' | 'set'>;
  mcp: Pick<TaskMcpService, 'tools' | 'call'>;
}) {
  async function resolve(
    binding: Binding,
    signal?: AbortSignal,
  ): Promise<SearchProvider> {
    const { items } = z
      .object({
        items: z.array(
          z
            .object({
              name: z.string(),
              description: z.string().optional(),
              inputSchema: z.record(z.string(), z.unknown()),
              annotations: z
                .object({
                  readOnlyHint: z.boolean().optional(),
                  destructiveHint: z.boolean().optional(),
                })
                .passthrough()
                .optional(),
            })
            .passthrough(),
        ),
      })
      .parse(
        await options.mcp.tools(binding.connectionId, signal, binding.toolName),
      );
    const tool = items.find((t) => t.name === binding.toolName);
    if (
      !tool ||
      tool.annotations?.readOnlyHint !== true ||
      tool.annotations?.destructiveHint === true
    )
      throw new CollectionError(
        'RESEARCH_SEARCH_TOOL_INVALID',
        '请选择明确声明为只读的检索工具。',
      );
    return {
      ...binding,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema,
    };
  }
  async function get(): Promise<SearchProvider | null> {
    const raw = await options.settings.get(settingKey);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as SearchProvider;
    } catch {
      throw new CollectionError('RESEARCH_SEARCH_CONFIG_INVALID');
    }
  }
  return {
    get,
    async configure(input: unknown, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (input === null) {
        await options.settings.set(settingKey, null);
        return null;
      }
      const provider = await resolve(
        researchSearchBinding.parse(input),
        signal,
      );
      signal?.throwIfAborted();
      await options.settings.set(settingKey, JSON.stringify(provider));
      return provider;
    },
    async snapshot(signal?: AbortSignal) {
      const current = await get();
      return current
        ? resolve(researchSearchBinding.strip().parse(current), signal)
        : null;
    },
    async query(
      provider: SearchProvider,
      input: unknown,
      signal: AbortSignal,
    ): Promise<ResearchSearchResult> {
      const query = researchSearchInput.parse(input);
      signal.throwIfAborted();
      const caller = signal;
      const deadline = AbortSignal.timeout(60_000);
      signal = AbortSignal.any([caller, deadline]);
      let valid: boolean;
      try {
        valid = await validateSearchArguments(
          provider.inputSchema,
          query.arguments,
          signal,
        );
        signal.throwIfAborted();
      } catch (error) {
        caller.throwIfAborted();
        if (deadline.aborted)
          throw new CollectionError(
            'RESEARCH_TIMEOUT',
            '检索参数校验超过本次操作时限。',
          );
        throw error;
      }
      if (!valid)
        throw new CollectionError(
          'RESEARCH_SEARCH_ARGUMENT_INVALID',
          '检索参数未通过工具原生 Schema 校验。',
        );
      const cooldown = await options.settings.get(cooldownKey);
      if (cooldown) {
        const value = JSON.parse(cooldown) as {
          connectionId: string;
          retryAt: string;
        };
        if (
          value.connectionId === provider.connectionId &&
          Date.parse(value.retryAt) > Date.now()
        )
          throw new CollectionError('RESEARCH_SEARCH_RATE_LIMITED');
      }
      signal.throwIfAborted();
      let response;
      try {
        response = await options.mcp.call(
          provider.connectionId,
          provider.toolName,
          query.arguments,
          signal,
        );
      } catch (error) {
        if (
          error instanceof CollectionError &&
          error.code === 'HTTP_STATUS_429'
        ) {
          await options.settings.set(
            cooldownKey,
            JSON.stringify({
              connectionId: provider.connectionId,
              retryAt: new Date(Date.now() + 3600000).toISOString(),
            }),
          );
        }
        throw error;
      }
      const links = new Set<string>();
      const scan = (value: unknown, depth = 0) => {
        if (depth > 15 || links.size >= 100) return;
        if (typeof value === 'string') {
          for (const match of value.matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
            try {
              links.add(researchUrl(match[0].replace(/[),.;\]}]+$/, '')));
            } catch {
              /* Not a usable public lead. */
            }
            if (links.size >= 100) break;
          }
        } else if (Array.isArray(value))
          value.forEach((v) => scan(v, depth + 1));
        else if (value && typeof value === 'object')
          Object.values(value).forEach((v) => scan(v, depth + 1));
      };
      scan(response.structuredContent);
      scan(response.content);
      let remaining = 24000,
        truncated = false;
      const content: Array<{ type: 'text'; text: string }> = [];
      for (const part of response.content ?? []) {
        if (part.type !== 'text') {
          truncated = true;
          continue;
        }
        if (part.text.length > remaining) truncated = true;
        if (remaining > 0)
          content.push({ type: 'text', text: textPrefix(part.text, remaining) });
        remaining = Math.max(0, remaining - part.text.length);
      }
      const structured = response.structuredContent;
      signal.throwIfAborted();
      const serialized =
        structured === undefined ? '' : JSON.stringify(structured);
      if (serialized.length > remaining) truncated = true;
      return {
        ...query,
        provider: researchSearchBinding.strip().parse(provider),
        content,
        ...(structured !== undefined && serialized.length <= remaining
          ? { structuredContent: structured }
          : {}),
        links: [...links],
        truncated,
      };
    },
  };
}
export type ResearchSearch = ReturnType<typeof createResearchSearch>;
