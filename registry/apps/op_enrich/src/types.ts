export type DocKind = "single_event" | "digest";
export interface LanguageDetection {
  lang: string;
  script: string;
  confidence: 'high' | 'low';
  meaningfulChars: number;
}

export interface TranslationOutcome {
  enabled: boolean;
  status: 'translated' | 'skipped' | 'failed';
  skipReason: string | null;
  sourceLang: string;
  targetLang: string;
  title: string | null;
  summary: string | null;
  content: string | null;
  contentFormat: 'markdown' | 'text';
  truncated: boolean;
  sourceChars: number;
  includedChars: number;
  chunksUsed: number;
  modelId: string | null;
  cached: boolean;
}

export interface SummaryOutcome {
  enabled: boolean;
  status: 'extracted' | 'skipped' | 'failed';
  skipReason: string | null;
  docKind: DocKind;
  summary: string | null;
  keyPoints: string[];
  entities: string[];
  modelId: string | null;
  cached: boolean;
}

export interface TagsOutcome {
  enabled: boolean;
  status: 'extracted' | 'skipped';
  skipReason: string | null;
  category: string;
  tags: string[];
  modelId: string | null;
  cached: boolean;
}

export interface EnrichRecord {
  entityType: string;
  entityId: string | null;
  sourceLang: string;
  targetLang: string;
  llmCallsUsed: number;
  modelId: string | null;
  translation: TranslationOutcome;
  summary: SummaryOutcome;
  tags: TagsOutcome;
}
