import type { EventSubscriptionFilter, Json } from "@omniweaver/sdk";

export type PipelineItem = Record<string, Json>;

export interface PipelineRow {
  pipeline_id: string;
  name: string;
  description: string;
  enabled: boolean;
  trigger_kind: 'event' | 'pipeline' | 'cron' | 'manual';
  upstream_pipeline_id: string | null;
  trigger_topic: string | null;
  subscription_json: EventSubscriptionFilter;
  cron_seconds: number | null;
  concurrency: number;
  buffer_size: number;
  app_id: string;
  created_at?: string;
  updated_at?: string;
}

export type NodeConflictPolicy = 'queue' | 'drop' | 'passthrough';

export interface PipelineNodeRow {
  node_id: string;
  pipeline_id: string;
  node_key: string;
  step_order: number;
  name: string;
  description: string;
  enabled: boolean;
  config_schema_json: Record<string, Json>;
  config_json: Record<string, Json>;
  code: string;
  on_error: 'stop' | 'continue';
  concurrency_key?: string | null;
  concurrency_limit?: number | null;
  on_conflict?: NodeConflictPolicy | null;
  created_at?: string;
  updated_at?: string;
}

export interface NodeTrace {
  nodeId: string;
  nodeKey: string;
  name: string;
  status: 'succeeded' | 'skipped' | 'failed';
  skipReason: string | null;
  durationMs: number;
  lockWaitMs?: number;
  inputCount: number;
  outputCount: number;
  inputSample: PipelineItem[];
  outputSample: PipelineItem[];
  error: string | null;
}

export interface SourceNodePolicyItem {
  nodeId: string;
  pipelineId: string;
  nodeKey: string;
  name: string;
  label: string;
  description: string;
  globalEnabled: boolean;
  sourceEnabled: boolean | null;
  effectiveEnabled: boolean;
  decidedBy: 'pending' | 'ai' | 'manual';
  reason: string;
}
