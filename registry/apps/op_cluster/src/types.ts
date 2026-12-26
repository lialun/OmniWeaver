export type ClusterStrictness = 'strict_dedup' | 'same_event' | 'broad_topic';
export type ClusterGranularity = 'single_event' | 'digest';
export type ClusterMatchStage =
  | 'cached'
  | 'fingerprint'
  | 'vector_high'
  | 'local_verified'
  | 'llm_verified'
  | 'new_cluster';

export type ClusterEmission = 'lead' | 'upgrade' | 'redundant';

export interface ClusterAssignment {
  clusterId: string;
  scope: string;
  granularity: ClusterGranularity;
  entityType: string;
  entityId: string;
  isClusterLead: boolean;
  isClusterUpgrade: boolean;
  emission: ClusterEmission;
  relation: 'lead' | 'duplicate' | 'same_event';
  relatedClusterId: string | null;
  mergedClusterIds: string[];
  similarity: number;
  matchStage: ClusterMatchStage;
  reason: string;
  canonicalTitle: string;
  memberCount: number;
  sourceCount: number;
}

export interface EmbeddingCalibration {
  embeddingSpace: string;
  modelId: string;
  source: 'builtin' | 'external';
  dimensions: number;
  noiseMean: number;
  hardNegMean: number;
  sameEventMean: number;
  crossLangMean: number;
  highThreshold: number;
  lowThreshold: number;
  crossLangOffset: number;
}

export type ThresholdProfile = {
  highVec: number;
  lowVec: number;
  crossLangOffset: number;
  highComposite: number;
  localVerifyComposite: number;
  bridgeVec: number;
  distinctClusterCos: number;
  noiseFloor: number;
  hardNegCeiling: number;
  span: number;
  minhashJaccard: number;
  headlineDupJaccard: number;
};

export const DEFAULT_QWEN_CALIBRATION: EmbeddingCalibration = {
  embeddingSpace: 'default',
  modelId: 'qwen3-embedding-0.6b-q8-0',
  source: 'builtin',
  dimensions: 1024,
  noiseMean: 0.26,
  hardNegMean: 0.55,
  sameEventMean: 0.89,
  crossLangMean: 0.80,
  highThreshold: 0.80,
  lowThreshold: 0.53,
  crossLangOffset: 0.085,
};

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Derives clustering thresholds directly from the active Embedding Model's auto-calibrated ruler.
 * Adapts proportionally to wide-separation spaces (Qwen3 / OpenAI / BGE-M3: span ~0.35) AND
 * narrow temperature-scaled spaces (E5: span ~0.09) without manual threshold tuning.
 */
export function buildCalibratedThresholds(
  cal: EmbeddingCalibration | null,
  strictness: ClusterStrictness,
): ThresholdProfile {
  const c = cal ?? DEFAULT_QWEN_CALIBRATION;
  const span = Math.max(0.08, c.sameEventMean - c.hardNegMean);
  const strictShift =
    strictness === 'strict_dedup'
      ? 0.16 * span
      : strictness === 'broad_topic'
        ? -0.16 * span
        : 0;

  const highVec = clamp(c.highThreshold + strictShift, c.hardNegMean + 0.25 * span, 0.985);
  const baseLow = Math.max(c.lowThreshold, c.hardNegMean + 0.16 * span);
  const lowVec = clamp(baseLow + strictShift * 0.6, c.hardNegMean + 0.04 * span, highVec - 0.04);
  const crossLangOffset = clamp(c.crossLangOffset * 0.78, 0, 0.45 * span);

  const minhashJaccard =
    strictness === 'strict_dedup' ? 0.82 : strictness === 'broad_topic' ? 0.74 : 0.78;
  const headlineDupJaccard =
    strictness === 'strict_dedup' ? 0.86 : strictness === 'broad_topic' ? 0.78 : 0.82;

  return {
    highVec: Number(highVec.toFixed(4)),
    lowVec: Number(lowVec.toFixed(4)),
    crossLangOffset: Number(crossLangOffset.toFixed(4)),
    highComposite: Number((highVec - 0.08 * span).toFixed(4)),
    localVerifyComposite: Number((highVec - 0.14 * span).toFixed(4)),
    bridgeVec: Number((c.hardNegMean + 0.42 * span).toFixed(4)),
    distinctClusterCos: Number((c.hardNegMean + 0.15 * span).toFixed(4)),
    noiseFloor: c.noiseMean,
    hardNegCeiling: c.hardNegMean,
    span: Number(span.toFixed(4)),
    minhashJaccard,
    headlineDupJaccard,
  };
}
