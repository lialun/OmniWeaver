import type {
  CollectedItem,
  HistoryItem,
} from '@omniweaver/collector-sdk/contracts';
import type {
  Source,
  SourceInput,
  CollectionRun,
  StoredItem,
  SourceSummary,
} from './contracts.ts';

export interface CollectionStore {
  saveSource(
    input: SourceInput,
    codeHash: string,
    id?: string,
  ): Promise<Source>;
  getSource(id: string): Promise<Source | undefined>;
  deleteSource(id: string): Promise<boolean>;
  listPlatformAdapters(): Promise<
    Array<{
      key: string;
      name: string;
      description: string;
      updatedAt: string;
    }>
  >;
  getPlatformAdapter(key: string): Promise<
    | {
        key: string;
        name: string;
        description: string;
        code: string;
        authRequirement?: { driverKey: string };
      }
    | undefined
  >;
  savePlatformAdapter(
    key: string,
    value: {
      name: string;
      description: string;
      code: string;
      authRequirement?: { driverKey: string };
    },
  ): Promise<void>;
  /** Publish verified code only while the original adapter and its consumer revisions still match. */
  publishPlatformAdapterRepair(
    key: string, originalCode: string, code: string,
    bindings: Array<Pick<Source, 'id' | 'updatedAt'>>,
  ): Promise<boolean>;
  deletePlatformAdapter(key: string): Promise<boolean>;
  listSources(): Promise<Source[]>;
  listSourceSummaries(): Promise<Omit<SourceSummary, 'running'>[]>;
  listDue(limit: number, excludedIds: string[]): Promise<string[]>;
  lookupHistory(
    sourceId: string,
    externalIds: string[],
  ): Promise<HistoryItem[]>;
  recentHistory(sourceId: string, limit: number): Promise<HistoryItem[]>;
  startRun(source: Source): Promise<CollectionRun>;
  /** Called once on single-process startup, before accepting any new work. */
  interruptRunning(): Promise<void>;
  /** Persist one item and its change event while leaving the run active. */
  commitItem(runId: string, sourceId: string, item: CollectedItem): Promise<void>;
  /** Store historical items without changing the live schedule or publishing collection events. */
  completeImport(
    runId: string,
    sourceId: string,
    items: CollectedItem[],
  ): Promise<CollectionRun>;
  /** Atomically commits collected fields, run status and the report delivery when present. */
  complete(
    runId: string,
    sourceId: string,
    items: CollectedItem[],
    logs?: string[],
    reportReceiptId?: string,
  ): Promise<CollectionRun>;
  fail(
    runId: string,
    sourceId: string,
    error: string,
    logs?: string[],
    imported?: boolean,
  ): Promise<CollectionRun>;
  listRuns(sourceId: string, limit: number): Promise<CollectionRun[]>;
  lastSuccessAt(sourceId: string): Promise<string | null>;
  getRun(id: string): Promise<CollectionRun | undefined>;
  listItems(
    sourceId: string,
    limit: number,
    offset: number,
  ): Promise<StoredItem[]>;
  getItem(id: string): Promise<StoredItem | undefined>;
  deleteItem(sourceId: string, id: string): Promise<StoredItem | undefined>;
  listItemExclusions(
    sourceId: string,
    limit: number,
    offset: number,
  ): Promise<{ externalId: string; deletedAt: string }[]>;
  excludedItemIds(sourceId: string, externalIds: string[]): Promise<string[]>;
  removeItemExclusion(sourceId: string, externalId: string): Promise<boolean>;
}
