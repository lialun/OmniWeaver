import { createHash } from 'node:crypto';
import { reportFilterContract } from './report.ts';
import {
  textPrefix,
  createSecretMask,
  compile,
  execute,
  CapabilityError,
  moduleImports,
} from '@omniweaver/runtime';
import type { Capability, ExecutionPhase, PreparedCode } from '@omniweaver/runtime';
import { contextFactory } from '@omniweaver/collector-sdk/guest';
import {
  collectorDeclarations,
  collectorEntryCheck,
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
import { formatFailure, toCollectionError } from './failures.ts';
import type { CollectionStore } from './persistence.ts';

/** A source being previewed or executed. New previews have no local id yet. */
export type RunSource = SourceInput & { id?: string };
/** Host-owned replacement used while verifying a shared repair. */
export type AdapterOverride = { key: string; code: string };
export type LogSink = (message: string) => void;
export interface RunHelpers {
  log: LogSink;
  /** Register an actually used host credential for diagnostics, never guest data. */
  protectSecret: (value: string) => void;
  preview: boolean;
  onCleanup: (cleanup: () => Promise<void>) => void;
}

const MAX_LOG_LINES = 200;
const MAX_LOG_CHARS = 64 * 1024;
const HOST_LOG_LINES = 32;
const HOST_LOG_CHARS = 4096;
const HOST_FAILURE = 'COLLECTION_HOST_FAILED';

type RunPhase = 'compile' | 'capabilities' | `runtime.${ExecutionPhase}` |
  'validate' | 'capabilities.cleanup' | 'persist' | 'failed';

function createRunLog() {
  const lines: string[] = [];
  const started = performance.now();
  const secrets = new Set<string>();
  let mask = createSecretMask(secrets);
  let maskChanged = false;
  const sanitize = (message: string) => {
    if (maskChanged) {
      mask = createSecretMask(secrets);
      maskChanged = false;
    }
    return mask(message);
  };
  let guestLines = 0, chars = 0, hostLines = 0;
  return {
    lines,
    mask: sanitize,
    protectSecret(value: string) {
      if (!value || secrets.has(value)) return;
      secrets.add(value);
      maskChanged = true;
    },
    add(message: string) {
      if (guestLines >= MAX_LOG_LINES - HOST_LOG_LINES) return;
      const messageLine = sanitize(message).replace(/[\r\n]+/g, ' ');
      // Reserve the host marker so guest prose cannot impersonate a stage.
      const line = textPrefix(
        messageLine.startsWith('[host]') ? `[collector] ${messageLine}` : messageLine,
        4000,
      );
      if (chars + line.length > MAX_LOG_CHARS - HOST_LOG_CHARS) return;
      chars += line.length;
      guestLines++;
      lines.push(line);
    },
    phase(stage: RunPhase) {
      if (hostLines++ >= HOST_LOG_LINES) return;
      lines.push(`[host] stage=${stage} elapsedMs=${Math.floor(performance.now() - started)}`);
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
  listSourceAssetIds?: (id: string) => Promise<string[]>;
  claimReportAssets?: (
    sourceId: string,
    items: CollectedItem[],
  ) => Promise<void>;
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
/** Inspect the same actual module references used by compilation. */
export async function sourceAdapterKeys(code: string, signal?: AbortSignal): Promise<string[]> {
  const prefix = '@omniweaver/adapters/';
  return (await moduleImports(code, { includeTypes: true, signal }))
    .filter((specifier) => specifier.startsWith(prefix))
    .map((specifier) => specifier.slice(prefix.length));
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
      await options.store.excludedItemIds(
        sourceId,
        items.map((item) => item.externalId),
      ),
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
    observed?: Map<string, string>,
    signal?: AbortSignal,
  ) => {
    const adapters = await sourceAdapterKeys(source, signal);
    if (override && !adapters.includes(override.key))
      throw new CollectionError(
        'REPAIR_SCOPE_DENIED',
        'Source does not import this adapter',
      );
    const modules: Record<string, string> = {};
    if (adapters.length) {
      for (const key of adapters) {
        const adapter = await options.store.getPlatformAdapter(key);
        if (!adapter && key !== override?.key)
          throw new CollectionError(
            'ADAPTER_NOT_FOUND',
            `Missing platform adapter: ${key}`,
          );
        modules[`@omniweaver/adapters/${key}`] =
          key === override?.key ? override.code : adapter!.code;
        if (adapter) observed?.set(key, adapter.code);
      }
    }
    return compile(
      source,
      {
        moduleName: '@omniweaver/collector-sdk',
        declarations: collectorDeclarations,
        entryCheck: collectorEntryCheck,
      },
      { dependencies, modules, signal },
    );
  };
  const run = async (
    source: RunSource,
    prepared: PreparedCode,
    signal: AbortSignal | undefined,
    sourceId: string | undefined,
    log: ReturnType<typeof createRunLog>,
    mode:
      | { persistent: false }
      | {
          persistent: true;
          commit: (item: CollectedItem, signal: AbortSignal) => Promise<void>;
          discardedAssets: Set<string>;
        },
  ) => {
    const persistent = mode.persistent;
    const commit = mode.persistent ? mode.commit : undefined;
    const cleanups: Array<() => Promise<void>> = [];
    const helpers: RunHelpers = {
      log: log.add,
      protectSecret: log.protectSecret,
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
    let runtimePhase: Exclude<ExecutionPhase, 'cleanup'> | undefined;
    const deadline = AbortSignal.timeout(timeoutMs);
    const executionSignal = signal
      ? AbortSignal.any([signal, deadline])
      : deadline;
    try {
      if (executionSignal.aborted)
        throw new CollectionError('EXECUTION_CANCELLED');
      log.phase('capabilities');
      const provided = await options.capabilities(
        { ...source, id: sourceId },
        helpers,
      );
      if (executionSignal.aborted)
        throw new CollectionError('EXECUTION_CANCELLED');
      // Engine-owned names override provider registration; scope is never guest config.
      for (const [name, fn] of Object.entries({
        ...provided,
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
              if (abort.aborted)
                throw new CollectionError('EXECUTION_CANCELLED');
              previewItems.set(result.data.externalId, result.data);
            }
            return null;
          });
          writes = write.then(
            () => undefined,
            (error) => {
              writeFailure = toCollectionError(error, HOST_FAILURE, log.mask);
            },
          );
          return write.catch((error) => {
            throw new CapabilityError(
              toCollectionError(error, HOST_FAILURE, log.mask).code,
            );
          });
        },
      })) {
        capabilities[name] = async (args, abort) => {
          try {
            return await fn(args, abort);
          } catch (error) {
            throw new CapabilityError(
              formatFailure(toCollectionError(error, HOST_FAILURE, log.mask)),
            );
          }
        };
      }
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
        onPhase: (phase) => {
          if (phase !== 'cleanup') runtimePhase = phase;
          log.phase(`runtime.${phase}`);
        },
      });
      await writes;
      if (writeFailure) throw writeFailure;
      if (executionSignal.aborted)
        throw new CollectionError('EXECUTION_CANCELLED');
      log.phase('validate');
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
      // Apply host exclusions before ownership validation, just as individual
      // commits do. Keep that accepted snapshot even if a tombstone expires
      // during cleanup; an ignored, unvalidated item cannot reenter this run.
      const accepted =
        mode.persistent && sourceId
          ? await skipExcluded(sourceId, result.data, mode.discardedAssets)
          : result.data;
      if (executionSignal.aborted)
        throw new CollectionError('EXECUTION_CANCELLED');
      for (const item of accepted) {
        await options.validateItem?.(item, sourceId, !persistent);
        if (executionSignal.aborted)
          throw new CollectionError('EXECUTION_CANCELLED');
      }
      return submitted ? [...previewItems.values()] : accepted;
    } catch (error) {
      await writes;
      if (writeFailure) throw writeFailure;
      if (deadline.aborted && !signal?.aborted)
        throw new CollectionError(
          runtimePhase === 'capacity' ? 'EXECUTION_LIMIT' : 'SANDBOX_TIMEOUT',
        );
      if (signal?.aborted) throw new CollectionError('EXECUTION_CANCELLED');
      // Every sandbox/guest failure becomes one code plus one user message.
      throw toCollectionError(error, HOST_FAILURE, log.mask);
    } finally {
      log.phase('capabilities.cleanup');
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
    async listSourceSummaries(sourceIds?: string[]) {
      return (await options.store.listSourceSummaries(sourceIds)).map(
        (source) => ({
          ...source,
          running: running.has(source.id),
        }),
      );
    },
    async listSourceCatalog() {
      return (await options.store.listSourceCatalog()).map((source) => ({
        ...source,
        running: running.has(source.id),
      }));
    },
    async saveSource(input: unknown, id?: string, signal?: AbortSignal) {
      const save = async () => {
        if (signal?.aborted) throw new CollectionError('EXECUTION_CANCELLED');
        const source = sourceInputSchema.parse(input);
        const adapterCodes = new Map<string, string>();
        const prepared =
          source.type === 'report'
            ? {
                code: '',
                hash: createHash('sha256')
                  .update(source.report?.filterCode ?? '')
                  .digest('hex'),
              }
            : await prepare(
                source.code, source.dependencies, undefined, adapterCodes, signal,
              );
        if (source.type === 'report' && source.report?.filterCode)
          await compile(source.report.filterCode, reportFilterContract, {
            dependencies: source.dependencies,
            signal,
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
            signal,
            previous?.id,
            createRunLog(),
            { persistent: false },
          );
        }
        if (previous && source.scheduleGroup === undefined)
          source.scheduleGroup = previous.scheduleGroup;
        if (signal?.aborted) throw new CollectionError('EXECUTION_CANCELLED');
        const saved = await options.store.saveSource(
          source, prepared.hash, id, Object.fromEntries(adapterCodes),
        );
        return saved;
      };
      return id ? exclusive(id, save) : save();
    },
    async validateAdapterBinding(source: Source, adapter: AdapterOverride, signal?: AbortSignal) {
      await prepare(source.code, source.dependencies, adapter, undefined, signal);
    },
    async preview(
      input: unknown,
      signal?: AbortSignal,
      sourceId?: string,
      adapter?: AdapterOverride,
    ) {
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
      runLog.phase('compile');
      const items = await run(
        source,
        await prepare(source.code, source.dependencies, adapter, undefined, signal),
        signal,
        existing?.id,
        runLog,
        { persistent: false },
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
        const uploadedAssetIds = await options.listSourceAssetIds?.(id);
        return options.store.deleteSource(id, uploadedAssetIds);
      });
    },
    async deleteItem(sourceId: string, id: string) {
      return exclusive(sourceId, async () => {
        const deleted = await options.store.deleteItem(sourceId, id);
        if (!deleted) throw new CollectionError('ITEM_NOT_FOUND');
        const mediaCleaned = await cleanUnused(
          sourceId,
          itemAssetIds(deleted, true),
        );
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
        const record = await options.store.startRun(source, 'report');
        running.add(id);
        const discardedAssets = new Set<string>();
        const claimedAssets = new Set<string>();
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
          for (const item of items)
            for (const assetId of itemAssetIds(item, true))
              claimedAssets.add(assetId);
          await options.claimReportAssets?.(id, items);
          return await options.store.complete(
            record.id,
            id,
            items,
            [],
            delivery.receiptId,
          );
        } catch (error) {
          for (const assetId of claimedAssets) discardedAssets.add(assetId);
          await options.store.fail(
            record.id,
            id,
            formatFailure(toCollectionError(error, HOST_FAILURE)),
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
        if (
          new Set(parsed.data.map((item) => item.externalId)).size !==
          parsed.data.length
        )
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
          const record = await options.store.startRun(source, 'import');
          try {
            return await options.store.completeImport(record.id, id, items);
          } catch (error) {
            return await options.store.fail(
              record.id,
              id,
              formatFailure(toCollectionError(error, HOST_FAILURE)),
              ['导入历史内容'],
              true,
            );
          }
        } finally {
          await cleanUnused(id, discardedAssets);
        }
      });
    },
    async runSource(
      id: string,
      signal?: AbortSignal,
      adapter?: AdapterOverride,
    ) {
      return exclusive(id, async () => {
        const source = await options.store.getSource(id);
        if (!source) throw new CollectionError('SOURCE_NOT_FOUND');
        if (source.type === 'report')
          throw new CollectionError('REPORT_NOT_POLLABLE');
        const candidate =
          adapter && (await prepare(source.code, source.dependencies, adapter, undefined, signal));
        if (adapter) signal?.throwIfAborted();
        const record = await options.store.startRun(
          candidate ? { ...source, codeHash: candidate.hash } : source,
          'poll',
        );
        const runLog = createRunLog();
        runLog.phase('compile');
        running.add(id);
        const discardedAssets = new Set<string>();
        try {
          const prepared =
            candidate ?? (await prepare(source.code, source.dependencies, undefined, undefined, signal));
          if (record.codeHash !== prepared.hash)
            await options.store.recordPreparedCode(record.id, id, prepared.hash);
          const items = await run(
            source,
            prepared,
            signal,
            source.id,
            runLog,
            {
              persistent: true,
              discardedAssets,
              commit: async (item, abort) => {
                const [accepted] = await skipExcluded(
                  id,
                  [item],
                  discardedAssets,
                );
                if (!accepted) return;
                await options.validateItem?.(item, id, false);
                if (abort.aborted)
                  throw new CollectionError('EXECUTION_CANCELLED');
                await options.store.commitItem(record.id, id, item);
              },
            },
          );
          runLog.phase('persist');
          return await options.store.complete(
            record.id,
            id,
            await skipExcluded(id, items, discardedAssets),
            runLog.lines,
          );
        } catch (error) {
          runLog.phase('failed');
          return await options.store.fail(
            record.id, id, formatFailure(toCollectionError(error, HOST_FAILURE, runLog.mask)), runLog.lines,
          );
        } finally {
          await cleanUnused(id, discardedAssets);
          running.delete(id);
        }
      });
    },
  };
}
export type CollectorEngine = ReturnType<typeof createCollectorEngine>;
