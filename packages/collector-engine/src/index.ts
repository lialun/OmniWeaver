export { createCollectorEngine, sourceAdapterKeys } from './runner.ts';
export type {
  AdapterOverride,
  CollectorEngine,
  EngineOptions,
} from './runner.ts';
export { startScheduler } from './scheduler.ts';
export { collectorContract } from './development.ts';
export { CollectionError, sourceInputSchema } from './contracts.ts';
export {
  authFailureCode,
  failureOf,
  failureCodeOf,
  formatFailure,
  toCollectionError,
  credentialStatus,
} from './failures.ts';
export type {
  Source,
  SourceInput,
  StoredItem,
  ItemTranslation,
  CollectionRun,
  SourceSummary,
} from './contracts.ts';
export type {
  CollectionStore,
  PlatformAdapter,
  AdapterPublication,
} from './persistence.ts';

export {
  parseReport,
  reportParserContract,
  reportFilterContract,
} from './report.ts';

export type { SourceCatalogEntry, SourceMetrics } from './contracts.ts';
