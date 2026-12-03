export { createCollectorEngine, sourceAdapterKeys } from './runner.ts';
export type { AdapterOverride, CollectorEngine, EngineOptions } from './runner.ts';
export { startScheduler } from './scheduler.ts';
export { collectorContract } from './development.ts';
export { CollectionError, sourceInputSchema } from './contracts.ts';
export {
  authFailureCode,
  failureOf,
  failureCodeOf,
  formatFailure,
  toCollectionError,
  isCredentialFailure,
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
export type { CollectionStore } from './persistence.ts';

export {
  parseReport,
  reportParserContract,
  reportFilterContract,
} from './report.ts';
