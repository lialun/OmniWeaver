import { createHash } from 'node:crypto';
import { reportFilterContract } from './report.ts';
import { compile, execute, CapabilityError } from '@omniweaver/runtime';
import type { Capability, PreparedCode } from '@omniweaver/runtime';
import { contextFactory } from '@omniweaver/collector-sdk/guest';
import {
  collectorDeclarations,
  collectorEntryCheck,
  SdkError,
  createHistoryCapabilities,
  itemAssetIds,
} from '@omniweaver/collector-sdk/host';
import type { HostCapability } from '@omniweaver/collector-sdk/host';
import {
  itemSchema,
  resultSchema,
  type CollectedItem,
  type JsonValue,
} from '@omniweaver/collector-sdk/contracts';
import { CollectionError, sourceInputSchema } from './contracts.ts';
import type { Source, SourceInput } from './contracts.ts';
import { failureOf, formatFailure, toCollectionError } from './failures.ts';
import type { CollectionStore } from './persistence.ts';

/** A source being previewed or executed. New previews have no local id yet. */
export type RunSource = SourceInput & { id?: string };
/** Host-owned replacement used while verifying a shared repair. */
export type AdapterOverride = { key: string; code: string };
export type LogSink = (message: string) => void;
export interface RunHelpers {
  log: LogSink;
  preview: boolean;
  onCleanup: (cleanup: () => Promise<void>) => void;
}

const MAX_LOG_LINES = 200;
const MAX_LOG_CHARS = 64 * 1024;

function createRunLog(): { lines: string[]; add: LogSink } {
  const lines: string[] = [];
  let chars = 0;
  return {
    lines,
    add(message) {
      if (lines.length >= MAX_LOG_LINES) return;
      const line = message.replace(/[\r\n]+/g, ' ').slice(0, 4000);
      if (chars + line.length > MAX_LOG_CHARS) return;
      chars += line.length;
      lines.push(line);
    },
  };
}

export interface EngineOptions {
  store: CollectionStore;
  capabilities: (
    source: RunSource,
    helpers: RunHelpers,
  ) => Record<string, HostCapability> | Promise<Record<string, HostCapability>>;
  timeoutMs?: number;
  execute?: typeof execute;
  clearWorkspace?: (id: string) => Promise<void>;
  removeSourceAssets?: (id: string) => Promise<void>;
  removeUnusedItemAssets?: (sourceId: string, ids: string[]) => Promise<void>;
  validateItem?: (
    item: CollectedItem,
    sourceId: string | undefined,
    preview: boolean,
  ) => Promise<void>;
  connect?: import('@omniweaver/runtime').ExecuteOptions['connect'];
  network?: (
    source: RunSource,
  ) => import('@omniweaver/runtime').ExecuteOptions['connect'];
}
const adapterImport =
  /import\s*\{([^}]+)\}\s*from\s*['"]@omniweaver\/adapters\/([^'"]+)['"];?/g;

/** The same named imports that the engine resolves when compiling a source. */
export function sourceAdapterKeys(code: string): string[] {
  return [
    ...new Set(
      [...code.matchAll(adapterImport)].map((match) => match[2]!.trim()),
    ),
  ];
}

export function createCollectorEngine(options: EngineOptions) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  // One engine instance per server process. This is not a multi-worker lock.
  const busy = new Set<string>();
  const running = new Set<string>();
  // Delayed until the end of the run because a later item may reuse these files.
  async function skipExcluded(
    sourceId: string,
    items: CollectedItem[],
    discardedAssets: Set<string>,
  ) {
    if (!items.length) return items;
    const excluded = new Set(
      await options.store.excludedItemIds(sourceId, items.map((item) => item.externalId)),
    );
    return items.filter((item) => {
      if (!excluded.has(item.externalId)) return true;
      for (const id of itemAssetIds(item, true)) discardedAssets.add(id);
      return false;
    });
  }
  async function cleanUnused(sourceId: string, ids: Iterable<string>) {
    try {
      await options.removeUnusedItemAssets?.(sourceId, [...ids]);
      return true;
    } catch {
      console.error('Unable to remove unused source media', sourceId);
      return false;
    }
  }
  async function exclusive<T>(
    id: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (busy.has(id)) throw new CollectionError('SOURCE_BUSY');
    busy.add(id);
    try {
      return await operation();
    } finally {
      busy.delete(id);
    }
  }
  const prepare = async (
    source: string,
    dependencies: Record<string, string> = {},
    override?: AdapterOverride,
  ) => {
    const adapters = sourceAdapterKeys(source);
    if (override && !adapters.includes(override.key))
      throw new CollectionError('REPAIR_SCOPE_DENIED', 'Source does not import this adapter');
    const modules: Record<string, string> = {};
    if (adapters.length) {
      for (const key of adapters) {
        const adapter = await options.store.getPlatformAdapter(key);
        if (!adapter)
          throw new CollectionError(
            'ADAPTER_NOT_FOUND',
            `Missing platform adapter: ${key}`,
          );
        modules[`@omniweaver/adapters/${key}`] = key === override?.key ? override.code : adapter.code;
      }
    }
    return compile(
      source,
      {
        moduleName: '@omniweaver/collector-sdk',
        declarations: collectorDeclarations,
        entryCheck: collectorEntryCheck,
      },
      { dependencies, modules },
    );
  };
  const run = async (
    source: RunSource,
    prepared: PreparedCode,
    signal: AbortSignal | undefined,
    sourceId: string | undefined,
    log: LogSink,
    persistent = true,
    commit?: (item: CollectedItem, signal: AbortSignal) => Promise<void>,
  ) => {
    const cleanups: Array<() => Promise<void>> = [];
    const helpers: RunHelpers = {
      log,
      preview: !persistent,
      onCleanup: (cleanup) => cleanups.push(cleanup),
    };
    const capabilities: Record<string, Capability> = {};
    const history = createHistoryCapabilities({
      lookup: (ids) =>
        sourceId
          ? options.store.lookupHistory(sourceId, ids)
          : Promise.resolve([]),
      excluded: (ids) =>
        sourceId
          ? options.store.excludedItemIds(sourceId, ids)
          : Promise.resolve([]),
      recent: (limit) =>
        sourceId
          ? options.store.recentHistory(sourceId, limit)
          : Promise.resolve([]),
    });
    const previewItems = new Map<string, CollectedItem>();
    let submitted = 0;
    let writes = Promise.resolve();
    let writeFailure: CollectionError | undefined;
    // Engine-owned names override any provider registration; scope is never in guest config.
    for (const [name, fn] of Object.entries({
      ...(await options.capabilities({ ...source, id: sourceId }, helpers)),
      ...history,
      'items.commit': (args: JsonValue[], abort: AbortSignal) => {
        const write = writes.then(async () => {
          if (writeFailure) throw writeFailure;
          if (abort.aborted) throw new CollectionError('EXECUTION_CANCELLED');
          const result = itemSchema.safeParse(args[0]);
          if (++submitted > 1000 || args.length !== 1 || !result.success) {
            throw new CollectionError(
              'OUTPUT_INVALID',
              '采集条目格式无效或超过单次提交上限',
            );
          }
          if (commit) {
            await commit(result.data, abort);
          } else {
            await options.validateItem?.(result.data, sourceId, !persistent);
            if (abort.aborted) throw new CollectionError('EXECUTION_CANCELLED');
            previewItems.set(result.data.externalId, result.data);
          }
          return null;
        });
        writes = write.then(
          () => undefined,
          (error) => {
            writeFailure =
              error instanceof CollectionError
                ? error
                : new CollectionError('COLLECTION_FAILED');
          },
        );
        return write.catch((error) => {
          throw new CapabilityError(
            error instanceof CollectionError ? error.code : 'COLLECTION_FAILED',
          );
        });
      },
    })) {
      capabilities[name] = async (args, abort) => {
        try {
          return await fn(args, abort);
        } catch (error) {
          if (error instanceof SdkError)
            throw new CapabilityError(error.message);
          throw error;
        }
      };
    }
    const deadline = AbortSignal.timeout(timeoutMs);
    const executionSignal = signal
      ? AbortSignal.any([signal, deadline])
      : deadline;
    try {
      const output = await (options.execute ?? execute)({
        prepared,
        workspaceId: persistent ? sourceId : undefined,
        connect: options.network?.(source) ?? options.connect,
        input: {
          sourceUrl: source.url,
          config: source.config,
          mode: persistent ? 'run' : 'preview',
        },
        contextFactory,
        capabilities,
        limits: { timeoutMs },
        signal: executionSignal,
        waitForCapacity: true,
      });
      await writes;
      if (writeFailure) throw writeFailure;
      if (output === null) return [...previewItems.values()];
      const result = resultSchema.safeParse(output);
      if (!result.success)
        throw new CollectionError(
          'OUTPUT_INVALID',
          result.error.issues
            .slice(0, 3)
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join('; '),
        );
      if (submitted && result.data.length)
        throw new CollectionError(
          'OUTPUT_INVALID',
          '逐条提交后不能再返回一批条目',
        );
      return submitted ? [...previewItems.values()] : result.data;
    } catch (error) {
      await writes;
      if (writeFailure) throw writeFailure;
      if (deadline.aborted && !signal?.aborted)
        throw new CollectionError('SANDBOX_TIMEOUT');
      // Every sandbox/guest failure becomes one code plus one user message.
      throw toCollectionError(error);
    } finally {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup();
        } catch {
          // Session cleanup must not mask the collection result.
        }
      }
    }
  };
  return {
    store: options.store,
    initialize: () => options.store.interruptRunning(),
    listDue: (limit: number, excludedIds: string[] = []) =>
      options.store.listDue(limit, [...new Set([...busy, ...excludedIds])]),
    async listSourceSummaries() {
      return (await options.store.listSourceSummaries()).map((source) => ({
        ...source,
        running: running.has(source.id),
      }));
    },
    async saveSource(input: unknown, id?: string) {
      const save = async () => {
        const source = sourceInputSchema.parse(input);
        const prepared =
          source.type === 'report'
            ? {
                code: '',
                hash: createHash('sha256')
                  .update(source.report?.filterCode ?? '')
                  .digest('hex'),
              }
            : await prepare(source.code, source.dependencies);
        if (source.type === 'report' && source.report?.filterCode)
          await compile(source.report.filterCode, reportFilterContract, {
            dependencies: source.dependencies,
          });
        let previous: Source | undefined;
        if (id) {
          previous = await options.store.getSource(id);
          if (!previous) throw new CollectionError('SOURCE_NOT_FOUND');
        }
        if (
          source.type !== 'report' &&
          previous &&
          (source.code !== previous.code ||
            (Boolean(source.auth?.connectionId) &&
              (source.auth?.driverKey !== previous.auth?.driverKey ||
                source.auth?.connectionId !== previous.auth?.connectionId)) ||
            source.url !== previous.url ||
            JSON.stringify(source.dependencies) !==
              JSON.stringify(previous.dependencies) ||
            JSON.stringify(source.config) !== JSON.stringify(previous.config))
        ) {
          // Trial output is discarded; a failed edit leaves the current source and data untouched.
          await run(
            source,
            prepared,
            undefined,
            previous?.id,
            createRunLog().add,
            false,
          );
        }
        const saved = await options.store.saveSource(source, prepared.hash, id);
        return saved;
      };
      return id ? exclusive(id, save) : save();
    },
    async validateAdapterBinding(source: Source, adapter: AdapterOverride) {
      await prepare(source.code, source.dependencies, adapter);
    },
    async preview(input: unknown, signal?: AbortSignal, sourceId?: string, adapter?: AdapterOverride) {
      const source = sourceInputSchema.parse(input);
      if (source.type === 'report')
        throw new CollectionError('REPORT_USE_SAMPLE');
      const existing = sourceId
        ? await options.store.getSource(sourceId)
        : undefined;
      if (sourceId && !existing) throw new CollectionError('SOURCE_NOT_FOUND');
      if (source.browserProvider === undefined)
        source.browserProvider = existing?.browserProvider;
      const runLog = createRunLog();
      const items = await run(
        source,
        await prepare(source.code, source.dependencies, adapter),
        signal,
        existing?.id,
        runLog.add,
        false,
      );
      return { items, logs: runLog.lines };
    },
    async clearWorkspace(id: string) {
      return exclusive(id, async () => {
        if (!(await options.store.getSource(id)))
          throw new CollectionError('SOURCE_NOT_FOUND');
        if (!options.clearWorkspace)
          throw new CollectionError('WORKSPACE_UNAVAILABLE');
        await options.clearWorkspace(id);
        return { cleared: true as const };
      });
    },
    async deleteSource(id: string) {
      return exclusive(id, async () => {
        if (running.has(id)) throw new CollectionError('SOURCE_BUSY');
        // Clear only after the host source lock is held; no guest path is accepted.
        await options.clearWorkspace?.(id);
        const deleted = await options.store.deleteSource(id);
        if (deleted) await options.removeSourceAssets?.(id);
        return deleted;
      });
    },
    async deleteItem(sourceId: string, id: string) {
      return exclusive(sourceId, async () => {
        const deleted = await options.store.deleteItem(sourceId, id);
        if (!deleted) throw new CollectionError('ITEM_NOT_FOUND');
        const mediaCleaned = await cleanUnused(sourceId, itemAssetIds(deleted, true));
        return { deleted: true as const, mediaCleaned };
      });
    },
    async removeItemExclusion(sourceId: string, externalId: string) {
      return exclusive(sourceId, () =>
        options.store.removeItemExclusion(sourceId, externalId),
      );
    },
    async ingestReport(
      id: string,
      input: CollectedItem[],
      delivery: { receiptId: string; endpointId: string; filterCode: string },
    ) {
      return exclusive(id, async () => {
        const source = await options.store.getSource(id);
        if (
          source?.type !== 'report' ||
          source.report?.endpointId !== delivery.endpointId
        )
          return undefined;
        const { filterCode } = delivery;
        const record = await options.store.startRun(source);
        running.add(id);
        const discardedAssets = new Set<string>();
        try {
          let items = await skipExcluded(id, input, discardedAssets);
          if (items.length && filterCode.trim()) {
            const filter = await compile(filterCode, reportFilterContract, {
              dependencies: source.dependencies,
            });
            const batchCode = filter.code.replace(
              /\nexport\s*\{([^}]+)\}\s*;?\s*$/,
              (_all, names: string) => {
                const name = /([A-Za-z_$][\w$]*)\s+as\s+default/.exec(
                  names,
                )?.[1];
                if (!name) throw new CollectionError('ENTRY_INVALID');
                return `export default async function (items) { const results = []; for (const item of items) { const accepted = await ${name}(item); if (typeof accepted !== 'boolean') throw new Error('FILTER_OUTPUT_INVALID'); if (accepted) results.push(item); } return results; }`;
              },
            );
            // One execution per delivery, rather than starting one sandbox for each item.
            const output = await (options.execute ?? execute)({
              prepared: { ...filter, code: batchCode },
              workspaceId: id,
              input:
                items as unknown as import('@omniweaver/runtime').JsonValue,
              contextFactory: '(input) => input',
              capabilities: {},
              limits: { timeoutMs: 5000, maxCalls: 1 },
            });
            // The entry is wrapped below at compilation to apply it to the batch.
            const result = resultSchema.safeParse(output);
            if (!result.success) throw new CollectionError('OUTPUT_INVALID');
            items = result.data;
          }
          return await options.store.complete(
            record.id,
            id,
            items,
            [],
            delivery.receiptId,
          );
        } catch (error) {
          await options.store.fail(
            record.id,
            id,
            formatFailure(toCollectionError(error)),
            [],
          );
          throw error;
        } finally {
          await cleanUnused(id, discardedAssets);
          running.delete(id);
        }
      });
    },
    async importItems(id: string, input: unknown, signal?: AbortSignal) {
      return exclusive(id, async () => {
        const source = await options.store.getSource(id);
        if (!source) throw new CollectionError('SOURCE_NOT_FOUND');
        const parsed = resultSchema.safeParse(input);
        if (!parsed.success || !parsed.data.length)
          throw new CollectionError(
            'OUTPUT_INVALID',
            '导入需要非空的标准采集条目',
          );
        if (new Set(parsed.data.map((item) => item.externalId)).size !== parsed.data.length)
          throw new CollectionError(
            'OUTPUT_INVALID',
            '导入批次包含重复的条目标识',
          );
        const discardedAssets = new Set<string>();
        try {
          const items = await skipExcluded(id, parsed.data, discardedAssets);
          for (const item of items) {
            signal?.throwIfAborted();
            await options.validateItem?.(item, id, false);
          }
          signal?.throwIfAborted();
          const record = await options.store.startRun(source);
          try {
            return await options.store.completeImport(record.id, id, items);
          } catch (error) {
            return await options.store.fail(
              record.id, id, formatFailure(toCollectionError(error)),
              ['导入历史内容'], true,
            );
          }
        } finally {
          await cleanUnused(id, discardedAssets);
        }
      });
    },
    async runSource(id: string, signal?: AbortSignal, adapter?: AdapterOverride) {
      return exclusive(id, async () => {
        const source = await options.store.getSource(id);
        if (!source) throw new CollectionError('SOURCE_NOT_FOUND');
        if (source.type === 'report')
          throw new CollectionError('REPORT_NOT_POLLABLE');
        const candidate = adapter && await prepare(source.code, source.dependencies, adapter);
        if (adapter) signal?.throwIfAborted();
        const record = await options.store.startRun(candidate ? { ...source, codeHash: candidate.hash } : source);
        const runLog = createRunLog();
        running.add(id);
        const discardedAssets = new Set<string>();
        try {
          const prepared = candidate ?? await prepare(source.code, source.dependencies);
          const items = await run(
            source,
            prepared,
            signal,
            source.id,
            runLog.add,
            true,
            async (item, abort) => {
              const [accepted] = await skipExcluded(id, [item], discardedAssets);
              if (!accepted) return;
              await options.validateItem?.(item, id, false);
              if (abort.aborted) throw new CollectionError('EXECUTION_CANCELLED');
              await options.store.commitItem(record.id, id, item);
            },
          );
          return await options.store.complete(
            record.id,
            id,
            await skipExcluded(id, items, discardedAssets),
            runLog.lines,
          );
        } catch (error) {
          // `run` already returns CollectionError. Anything else comes from
          // preparation or storage; only a real code may reach the record, so
          // database text never becomes user-facing diagnostics.
          const failure =
            error instanceof CollectionError
              ? error
              : failureOf(error instanceof Error ? error.message : '');
          const message =
            failure && failure.code !== 'COLLECTION_FAILED'
              ? formatFailure(failure)
              : 'COLLECTION_FAILED';
          return await options.store.fail(record.id, id, message, runLog.lines);
        } finally {
          await cleanUnused(id, discardedAssets);
          running.delete(id);
        }
      });
    },
  };
}
export type CollectorEngine = ReturnType<typeof createCollectorEngine>;
