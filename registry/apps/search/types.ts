import type { Json } from '@omniweaver/sdk';

export type SearchTopic = 'general' | 'news';
export type SearchTimeRange = 'any' | 'day' | 'week' | 'month' | 'year';

export interface SearchQueryInput {
  query: string;
  topic?: SearchTopic;
  timeRange?: SearchTimeRange;
  limit?: number;
  includeContent?: boolean;
  extractTopN?: number;
  provider?: string;
  fresh?: boolean;
}

export interface RawDriverSearchItem {
  title: string;
  url: string;
  snippet?: string | null;
  publishedAt?: string | null;
  content?: string | null;
}

export interface SearchResultItem {
  title: string;
  url: string;
  domain: string;
  snippet: string;
  publishedAt: string | null;
  content?: string;
}

export interface FallbackTraceStep {
  providerId: string;
  status: 'ok' | 'empty' | 'skipped_cooldown' | 'error';
  latencyMs?: number;
  reason?: string;
}

export interface ProviderDriverInput {
  query: string;
  topic: SearchTopic;
  timeRange: SearchTimeRange;
  limit: number;
  includeContent: boolean;
  useProxy: boolean;
  browserProvider: string | null;
  apiKey: string | null;
  config: Record<string, Json>;
}

export type KeyRotationStrategy = 'exhaust_first' | 'round_robin';

export interface ProviderQuotaSnapshot {
  remaining: number | null;
  limit: number | null;
  used?: number | null;
  unit?: 'credits' | 'searches' | 'requests';
  plan?: string | null;
  resetAt?: string | null;
  source: 'api' | 'header';
  checkedAt?: string;
  keyCount?: number;
}

export interface MaskedApiKeyInfo {
  id: string;
  mask: string;
  cooldownRemainingSec: number;
  lastError: string | null;
  quota: ProviderQuotaSnapshot | null;
}

export interface ProviderDriverOutput {
  results: RawDriverSearchItem[];
  quota?: ProviderQuotaSnapshot | null;
}

export interface ProviderSettingField {
  key: string;
  kind: 'text' | 'number' | 'toggle' | 'select';
  label: string | Record<string, string>;
  description?: string | Record<string, string>;
  placeholder?: string;
  defaultValue?: Json;
  options?: Array<{ value: string; label: string | Record<string, string> }>;
}

export interface ProviderDescriptor {
  badge?: string | Record<string, string>;
  quotaHint?: string | Record<string, string>;
  requiresApiKey?: boolean;
  supportsNativeContent?: boolean;
  supportsQuotaCheck?: boolean;
  capabilities?: {
    browser?: 'none' | 'optional' | 'required';
  };
  settingsSchema?: ProviderSettingField[];
}

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'spm',
  'fbclid',
  'gclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'ref_src',
  'igshid',
]);

export function normalizeResultUrl(rawUrl: string): { url: string; domain: string } | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase()) || key.toLowerCase().startsWith('utm_')) {
        u.searchParams.delete(key);
      }
    }
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!host || !host.includes('.')) return null;
    return { url: u.toString(), domain: host };
  } catch {
    return null;
  }
}

export type SearchErrorKind = 'rate_limit' | 'challenge' | 'auth' | 'network' | 'browser' | 'driver';

export function classifySearchError(err: unknown): SearchErrorKind {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (/browser_provider|browser_unavailable|browsertype\.launch|executable doesn't exist|cdp|obscura|chromium|playwright|failed to launch.*browser/i.test(msg)) {
    return 'browser';
  }
  if (/search_rate_limited|\b429\b|\b432\b|\b433\b|too many requests|rate.?limit|quota|credit/i.test(msg)) {
    return 'rate_limit';
  }
  if (/search_challenge|\/sorry\/|captcha|recaptcha|turnstile|cloudflare|unusual traffic|安全验证|人机验证|wappass\.baidu/i.test(msg)) {
    return 'challenge';
  }
  if (/\b401\b|\b402\b|\b403\b|invalid.*key|unauthorized|api_key_missing|all_api_keys_exhausted/i.test(msg)) {
    return 'auth';
  }
  if (/fetch failed|etimedout|econnreset|eai_again|timeout|aborted|socket|502|503|504/i.test(msg)) {
    return 'network';
  }
  return 'driver';
}
