import { z } from 'zod';
import { createHash } from 'node:crypto';
import {
  CollectionError,
  sourceAdapterKeys,
  type CollectorEngine,
  type Source,
} from '@omniweaver/collector-engine';
import { textPrefix, compile, CompilationError } from '@omniweaver/runtime';
import {
  collectorDeclarations,
  collectorEntryCheck,
} from '@omniweaver/collector-sdk/host';

export const adapterKey = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);
export const adapterCode = z.string().max(64 * 1024);
export const adapterDefinition = z
  .object({
    key: adapterKey,
    expectedUpdatedAt: z.iso.datetime().nullable().optional(),
    expectedReview: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
      .describe(
        'Review token from the shared adapter validation step. Refuses changed candidate code or consumer revisions.',
      ),
    name: z.string().trim().min(1).max(200),
    description: z.string().max(2000),
    code: adapterCode,
    authRequirement: z
      .object({ driverKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/) })
      .strict()
      .optional(),
  })
  .strict();

// Export only the reviewed module. Source bindings, local revision and
// authentication state are deliberately outside this transfer format.
export function adapterPackage(adapter:Awaited<ReturnType<AdapterService['get']>>) {
  const {key,name,description,code,authRequirement}=adapter;
  return {format:'omniweaver.adapter/1',definition:{key,name,description,code,...(authRequirement && {authRequirement})}};
}

export const adapterTrial = z.strictObject({
  key: adapterKey,
  code: adapterCode,
  asCollector: z
    .boolean()
    .optional()
    .describe(
      'Check the named collect export against the complete collector contract and return an import entry for the source preview.',
    ),
  offset: z.number().int().min(0).max(1_000_000).default(0),
  limit: z.number().int().min(1).max(100).default(20),
});
function reviewHash(key: string, code: string, bindings: Source[]) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        key,
        code,
        bindings.map((source) => [source.id, source.updatedAt]),
      ]),
    )
    .digest('hex');
}

function codeError(error: unknown) {
  return error instanceof CompilationError
    ? textPrefix(error.message, 2000)
    : error instanceof Error &&
        ['SOURCE_LIMIT', 'DEPENDENCY_INVALID'].includes(error.message)
      ? error.message
      : error instanceof CollectionError && error.code === 'ADAPTER_NOT_FOUND'
        ? 'ADAPTER_NOT_FOUND：引用来源的适配器不存在，请先检查绑定。'
        : undefined;
}
function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw new CollectionError('EXECUTION_CANCELLED');
}

/** Shared business boundary for HTTP, internal tools and MCP adapter authoring. */
export function createAdapterService(engine: CollectorEngine) {
  async function consumers(key: string, signal?: AbortSignal) {
    const bindings: Source[] = [];
    for (const source of await engine.store.listSources()) {
      if (
        source.type !== 'report' &&
        (await sourceAdapterKeys(source.code, signal)).includes(key)
      )
        bindings.push(source);
    }
    return bindings.sort((a, b) => a.id.localeCompare(b.id));
  }
  async function check(key: string, code: string, signal?: AbortSignal) {
    checkSignal(signal);
    await compile(
      code,
      {
        moduleName: '@omniweaver/collector-sdk',
        declarations: collectorDeclarations,
        entryCheck: 'export {};',
      },
      { signal },
    );
    checkSignal(signal);
    const bindings = await consumers(key, signal);
    for (const binding of bindings) {
      checkSignal(signal);
      await engine.validateAdapterBinding(binding, { key, code }, signal);
    }
    checkSignal(signal);
    return bindings;
  }
  return {
    list: () => engine.store.listPlatformAdapters(),
    async get(key: string) {
      adapterKey.parse(key);
      const adapter = await engine.store.getPlatformAdapter(key);
      if (!adapter)
        throw new CollectionError('ADAPTER_NOT_FOUND', '适配器不存在');
      return adapter;
    },
    async validate(input: unknown, signal?: AbortSignal) {
      const { key, code, asCollector, offset, limit } =
        adapterTrial.parse(input);
      try {
        const bindings = await check(key, code, signal);
        const collectorCode =
          "import { collect } from '@omniweaver/adapters/" +
          key +
          "';\nexport default collect;";
        if (asCollector)
          await compile(
            collectorCode,
            {
              moduleName: '@omniweaver/collector-sdk',
              declarations: collectorDeclarations,
              entryCheck: collectorEntryCheck,
            },
            { modules: { ['@omniweaver/adapters/' + key]: code }, signal },
          );
        return {
          ok: true,
          errors: [] as string[],
          review: reviewHash(key, code, bindings),
          ...(asCollector ? { collectorCode } : {}),
          total: bindings.length,
          consumers: bindings
            .slice(offset, offset + limit)
            .map(({ id, name, enabled, updatedAt }) => ({
              id,
              name,
              enabled,
              updatedAt,
            })),
          nextOffset: offset + limit < bindings.length ? offset + limit : null,
        };
      } catch (error) {
        checkSignal(signal);
        const message = codeError(error);
        if (message === undefined) throw error;
        return { ok: false, errors: [message] };
      }
    },
    async save(input: unknown, signal?: AbortSignal) {
      const parsed = adapterDefinition.safeParse(input);
      if (!parsed.success)
        throw new CollectionError(
          'INVALID_ADAPTER',
          '适配器参数无效，请检查名称、标识和代码。',
        );
      const { expectedUpdatedAt, expectedReview, ...value } = parsed.data;
      checkSignal(signal);
      const previous = await engine.store.getPlatformAdapter(value.key);
      if ((previous?.updatedAt ?? null) !== (expectedUpdatedAt ?? null))
        throw new CollectionError(
          'ADAPTER_CHANGED',
          '共享适配器已变化，请先读取并核对当前实现。',
        );
      let bindings: Source[];
      try {
        bindings = await check(value.key, value.code, signal);
      } catch (error) {
        checkSignal(signal);
        const message = codeError(error);
        if (message === undefined) throw error;
        throw new CollectionError('INVALID_CODE', message);
      }
      checkSignal(signal);
      if (
        expectedReview &&
        reviewHash(value.key, value.code, bindings) !== expectedReview
      )
        throw new CollectionError(
          'ADAPTER_CHANGED',
          '待发布代码或引用来源已变化，请重新检查影响范围。',
        );
      const updatedAt = await engine.store.savePlatformAdapter(
        value.key,
        value,
        {
          previous,
          consumers: bindings,
        },
      );
      return { saved: true, updatedAt };
    },
    async delete(key: string, expectedUpdatedAt: string) {
      adapterKey.parse(key);
      z.iso.datetime().parse(expectedUpdatedAt);
      if (!(await engine.store.deletePlatformAdapter(key, expectedUpdatedAt)))
        throw new CollectionError('ADAPTER_NOT_FOUND', '适配器不存在');
      return { deleted: true };
    },
  };
}
export type AdapterService = ReturnType<typeof createAdapterService>;
