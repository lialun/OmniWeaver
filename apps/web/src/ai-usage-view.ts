import { activeLanguage } from './i18n';
export const tr = (zh: string, en: string) =>
  activeLanguage() === 'en' ? en : zh;
export type Metric =
  | 'requests'
  | 'operations'
  | 'input_tokens'
  | 'output_tokens'
  | 'total_tokens'
  | 'input_known_requests'
  | 'output_known_requests'
  | 'complete_requests'
  | 'unknown_requests'
  | 'cache_read_tokens'
  | 'cache_hit_tokens'
  | 'cache_input_tokens'
  | 'cache_reported_requests'
  | 'cache_known_requests'
  | 'cache_hit_requests'
  | 'cache_write_tokens'
  | 'cache_write_known_requests'
  | 'uncached_tokens'
  | 'uncached_known_requests'
  | 'reasoning_tokens'
  | 'reasoning_known_requests'
  | 'reasoning_output_tokens'
  | 'extra_requests'
  | 'extra_tokens'
  | 'extra_known_requests'
  | 'failed_known_requests'
  | 'reasoning_matched_tokens'
  | 'failed_tokens'
  | 'failed'
  | 'interrupted'
  | 'running'
  | 'succeeded'
  | 'succeeded_complete_requests'
  | 'succeeded_unknown_requests'
  | 'unmetered_failed_requests'
  | 'unmetered_rate_limited_requests'
  | 'unmetered_interrupted_requests'
  | 'unmetered_running_requests'
  | 'latency_p50_ms'
  | 'latency_p95_ms';
export type Metrics = Partial<Record<Metric, number | null>>;
export interface Group extends Metrics {
  key: string;
  label?: string;
  latest_at?: string;
}
export interface Summary {
  from: string;
  to: string;
  timezone: string;
  totals: Metrics;
  groups: Group[];
  groupCount?: number;
  models?: string[];
  trend: Group[];
  integrity: { unfinished: number };
}
export interface Call {
  id: string;
  module: string;
  phase: string;
  operation_id: string;
  profile_name: string;
  profile_id: string | null;
  requested_model: string;
  actual_model: string | null;
  protocol: string;
  status: string;
  reason: string;
  attempt: number;
  logical_call_id: string;
  started_at: string;
  duration_ms: number | null;
  first_output_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reported_total_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  uncached_tokens: number | null;
  reasoning_tokens: number | null;
  text_tokens: number | null;
  context: Record<string, string | number>;
  diagnostics: Record<string, unknown>;
  usage_details: Record<string, number>;
  comparison: {
    previousCallId: string;
    sharedMessages: number;
    instructionsChanged: boolean;
    toolsChanged: boolean;
    settingsChanged: boolean;
    affinityChanged: boolean;
  } | null;
  error_code: string | null;
  finish_reason: string | null;
  request_id: string | null;
}
export interface Calls {
  total: number;
  offset: number;
  limit: number;
  calls: Call[];
}
export const modules: Record<
  string,
  { zh: string; en: string; description: [string, string]; color: string }
> = {
  chat: {
    zh: '交互聊天',
    en: 'Chat',
    description: [
      '对话回复、工具循环与历史压缩',
      'Replies, tool loops and history compaction',
    ],
    color: '#168b7b',
  },
  task: {
    zh: '处理任务',
    en: 'Processing tasks',
    description: [
      '翻译、摘要等工作流中的 AI 节点',
      'AI nodes in translation, summaries and other workflows',
    ],
    color: '#5773d5',
  },
  research: {
    zh: '专题发现',
    en: 'Discovery',
    description: [
      '探索、采集器编写与独立评审',
      'Exploration, authoring and independent review',
    ],
    color: '#8c64b8',
  },
  repair: {
    zh: '数据源修复',
    en: 'Source repair',
    description: [
      '故障分析与修复结论',
      'Failure analysis and repair conclusions',
    ],
    color: '#bd843b',
  },
  connection_test: {
    zh: '连接测试',
    en: 'Connection tests',
    description: [
      '文本与多步工具兼容性测试',
      'Text and multi-step tool compatibility probes',
    ],
    color: '#608194',
  },
  unclassified: {
    zh: '未分类调用',
    en: 'Unclassified',
    description: [
      '尚未标注业务类型的调用',
      'Calls without a business classification',
    ],
    color: '#8a929f',
  },
};
const phases: Record<string, [string, string]> = {
  reply: ['对话回复', 'Chat replies'],
  compaction: ['历史压缩', 'History compaction'],
  node: ['任务 AI 节点', 'Task AI nodes'],
  analysis: ['故障分析', 'Failure analysis'],
  conclusion: ['结论生成', 'Conclusions'],
  authoring: ['采集器编写', 'Collector authoring'],
  content_review: ['正文评审', 'Content review'],
  collector_review: ['采集器评审', 'Collector review'],
  topic_plan: ['专题规划', 'Topic planning'],
  guidance: ['目标澄清', 'Goal clarification'],
  research_assessment: ['频道评估与规划', 'Channel assessment and planning'],
  route_planning: ['探索路径规划', 'Route planning'],
  research_channel_review: ['频道独立评审', 'Channel review'],
  research_progress: ['探索进度评审', 'Exploration review'],
  research_progress_review: ['探索进度评审', 'Exploration review'],
  basic: ['文本连接测试', 'Text connection test'],
  tools: ['工具调用测试', 'Tool compatibility test'],
  unknown: ['阶段未标注', 'Unspecified phase'],
};
export const moduleLabel = (key: string) =>
  modules[key] ? tr(modules[key].zh, modules[key].en) : key;
export const phaseLabel = (key: string) => {
  const p = key.includes('.') ? key.slice(key.indexOf('.') + 1) : key;
  return phases[p] ? tr(...phases[p]) : p;
};
export const statusLabel = (key: string) =>
  ({
    succeeded: tr('响应完成', 'Response complete'),
    failed: tr('请求失败', 'Failed'),
    aborted: tr('已取消', 'Cancelled'),
    interrupted: tr('已中断', 'Interrupted'),
    running: tr('进行中', 'Running'),
  })[key] ?? key;
export const reasonLabel = (key: string) =>
  ({
    initial: tr('正常请求', 'Initial request'),
    network_retry: tr('网络重试', 'Network retry'),
    sdk_retry: tr('渠道重试', 'Channel retry'),
    protocol_correction: tr('协议纠正', 'Protocol correction'),
    output_correction: tr('输出纠正', 'Output correction'),
  })[key] ?? key;
export const n = (m: Metrics | undefined, key: Metric) => Number(m?.[key] ?? 0);
export const fmt = (value: number | null | undefined) =>
  value == null
    ? '—'
    : Number(value).toLocaleString(activeLanguage(), {
        maximumFractionDigits: 1,
      });
export const compact = (value: number | null | undefined) =>
  value == null
    ? '—'
    : value < 10000
      ? fmt(value)
      : Intl.NumberFormat(activeLanguage(), {
          notation: 'compact',
          maximumFractionDigits: 2,
        }).format(value);
export const divide = (a: number, b: number) => (b > 0 ? a / b : null);
export const pct = (ratio: number | null) =>
  ratio === null ? '—' : `${fmt(ratio * 100)}%`;
export const total = (m: Metrics) =>
  n(m, 'requests') &&
  !n(m, 'input_known_requests') &&
  !n(m, 'output_known_requests')
    ? null
    : n(m, 'input_tokens') + n(m, 'output_tokens');
export const known = (m: Metrics, field: Metric, coverage: Metric) =>
  n(m, 'requests') && !n(m, coverage) ? null : n(m, field);
export const cacheRate = (m: Metrics) =>
  divide(n(m, 'cache_hit_tokens'), n(m, 'cache_input_tokens'));
export const coverage = (m: Metrics) =>
  divide(n(m, 'cache_reported_requests'), n(m, 'requests'));
export const localDate = (date: Date) =>
  new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 19);
export const dateLabel = (value: string) =>
  new Date(value).toLocaleString(activeLanguage(), {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
export const cacheState = (m: Metrics) =>
  !n(m, 'requests')
    ? tr('本期无调用', 'No calls')
    : !n(m, 'cache_reported_requests')
      ? tr('缓存未上报', 'Cache unreported')
      : !n(m, 'cache_known_requests')
        ? tr('输入量缺失，无法计算', 'Input missing; rate unavailable')
        : tr(
            `覆盖 ${n(m, 'cache_reported_requests')}/${n(m, 'requests')} 次请求`,
            `${n(m, 'cache_reported_requests')}/${n(m, 'requests')} calls reported`,
          );
export function timeline(summary: Summary, bucket: 'hour' | 'day') {
  const byKey = new Map(
    summary.trend.map((g) => [g.key.slice(0, bucket === 'day' ? 10 : 13), g]),
  );
  const seen = new Set<string>();
  const rows: Group[] = [];
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: summary.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  for (
    let t = Date.parse(summary.from);
    t < Date.parse(summary.to) + (bucket === 'day' ? 86400000 : 3600000);
    t += bucket === 'day' ? 86400000 : 3600000
  ) {
    const at = Math.min(t, Date.parse(summary.to) - 1);
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(at)).map((p) => [p.type, p.value]),
    );
    const key = `${parts.year}-${parts.month}-${parts.day}${bucket === 'hour' ? ` ${parts.hour}` : ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      rows.push(
        byKey.get(key) ?? {
          key,
          requests: 0,
          input_tokens: 0,
          output_tokens: 0,
        },
      );
    }
  }
  for (const [key, row] of byKey) if (!seen.has(key)) rows.push(row);
  return rows.sort((a, b) => a.key.localeCompare(b.key));
}

export const extraTokens = (m: Metrics) =>
  n(m, 'extra_requests') && !n(m, 'extra_known_requests')
    ? null
    : n(m, 'extra_tokens');
export const failureTokens = (m: Metrics) =>
  n(m, 'failed') + n(m, 'interrupted') && !n(m, 'failed_known_requests')
    ? null
    : n(m, 'failed_tokens');
