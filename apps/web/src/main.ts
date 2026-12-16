import {recordSections} from './record-layout';
import { applicationHistory } from './application-history';
import {toolLabel} from './i18n';
import { sourceActions,nativeActions } from './source-actions';
import { createWorkflow } from './workflow-create';
import { applicationWorkspace, applicationError } from './applications';
import { mountMcpClients } from './mcp-clients';
import { mountSourceBrowser, sourceHostname } from './source-browser';
import { copyText } from './copy-text';
import { mountModelPicker } from './model-picker';
import { AiUsageWorkspace } from './ai-usage';
import { createClientId } from './client-id';
import { preserveWorkspaceReading } from './workspace-reflow';
import {
  chatCopy,
  chatStarters,
  renderChatStart,
  loadServiceStarters,
  type StarterCategory,
} from './chat-starters';
import {
  repairTurns,
  repairDiagnosisMarkdown,
  repairCheckKind,
  repairNarrative,
  repairOutcome,
  repairOutcomeLabels,
  type RepairOutcome,
  platformToolValue,
  type ChatData,
  type RepairResult,
} from './chat-presentation';
import {
  contentBody,
  managedMarkdown,
  contentKind,
  renderContentItems,
  translatedDocument,
  translationLabel,
  itemPreview,
  itemDisplayTitle,
  mountContent,
  previewAsset,
} from './content-view';
import { TaskWorkspace } from './task-workspace';
import { TopicWorkspace } from './topic-workspace';
import { TopicNavigation } from './topic-navigation';
import { topicLocation } from './topic-location';
import { workspaceLocation, workspaceHref } from './workspace-location';
import { ResearchWorkspace } from './research-workspace';
import {
  mountResearchCards,
  preserveResearchCards,
  researchCardPlaceholders,
  type ResearchContext,
} from './research-chat';
import './research-chat.css';
import {
  mountTaskCards,
  preserveTaskCards,
  taskCardHasUnsavedChanges,
  taskCardPlaceholders,
  type TaskContext,
} from './task-ui';
import { openReportDialog, ReportWorkspace } from './report-ui';
import { reportLocation } from './report-location';
import { openAuthSetup } from './auth-setup-ui';
import { StorageWorkspace, storageSize } from './storage-workspace';
import type {
  AuthConnectionView as AuthConnection,
  AuthSiteView as AuthSite,
} from '@omniweaver/collector-sdk/contracts';
import type {
  SourceSummary,
  SourceCatalogEntry,
  Source,
  StoredItem,
  CollectionRun,
  ItemDeletionPreview,
} from '@omniweaver/collector-engine/contracts';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import './style.css';
import './model-settings.css';
import './workspace.css';
import './topic-management.css';
import './topic-operations.css';
import './flow-canvas.css';
import './chat-workspace.css';
import { PlatformNavigation, type PlatformPage } from './platform-navigation';
import { siteIcon, hydrateSiteIcons } from './site-icon';
import { activeLanguage, languages, setLanguage, t, type Lang } from './i18n';
function reasoningSelect(role: string) {
  return `<div class="llm-field llm-reasoning-field"><label for="llm-${role}-reasoning">${trReasoning('推理强度', 'Reasoning effort')}</label><div class="llm-reasoning-control"><select id="llm-${role}-reasoning"><option value="auto" disabled>${trReasoning('未设置', 'Not set')}</option>${[
    ['none', '关闭', 'Off'],
    ['low', '低', 'Low'],
    ['medium', '中', 'Medium'],
    ['high', '高', 'High'],
    ['xhigh', '极高', 'Very high'],
  ]
    .map(
      ([value, zh, en]) =>
        `<option value="${value}">${trReasoning(zh!, en!)}</option>`,
    )
    .join(
      '',
    )}</select><button type="button" class="text-button" data-reasoning-reset="${role}" aria-label="${trReasoning('清除推理设置', 'Clear reasoning setting')}">${trReasoning('清除', 'Clear')}</button></div></div>`;
}
function modelAssignment(role: 'general' | 'advanced' | 'decision') {
  const title =
    role === 'general'
      ? t('llm.general')
      : role === 'advanced'
        ? t('llm.advancedModel')
        : trReasoning('决策模型', 'Decision model');
  const hint =
    role === 'general'
      ? trReasoning('常规处理与日常对话', 'Routine work and conversations')
      : role === 'advanced'
        ? trReasoning('复杂分析与多步推理', 'Complex analysis and reasoning')
        : trReasoning(
            '轻量判断与流程分支；配置后才可选用',
            'Lightweight decisions; available after setup',
          );
  const selectId = role === 'general' ? 'llm-general' : `llm-routing-${role}`;
  const content = `<div class="llm-assignment-heading"><div><h3>${title}</h3><p>${hint}</p></div></div><div class="llm-assignment-fields"><div class="llm-field"><label for="${selectId}">${t('llm.providerLabel')}</label><select id="${selectId}" aria-label="${title} · ${t('llm.providerLabel')}"></select></div><div class="llm-field llm-model-picker"><label for="llm-${role}-model">${role === 'general' ? t('llm.generalModelId') : role === 'advanced' ? t('llm.advancedModelId') : trReasoning('使用的模型', 'Model')}</label><div class="llm-model-field"><input id="llm-${role}-model" maxlength="200" autocomplete="off" placeholder="${t('llm.pickModelHint')}"/><button type="button" class="llm-model-browse" data-model-browse aria-label="${trReasoning('浏览模型列表', 'Browse models')}" tabindex="-1">⌄</button></div></div>${reasoningSelect(role)}</div><div class="llm-assignment-footer"><div><p data-catalog-status="${role}" class="settings-hint"></p><p id="llm-${role}-status" class="settings-hint" aria-live="polite" hidden></p></div><div class="llm-assignment-actions"><button type="button" class="text-button llm-catalog-refresh" data-refresh-role="${role}" aria-label="${trReasoning('刷新模型列表', 'Refresh model list')}">${icon('refresh')}${trReasoning('刷新模型列表', 'Refresh model list')}</button><button class="button secondary llm-model-test" type="button" data-test-role="${role}">${t('llm.verifyAssigned')}</button></div></div>`;
  return role === 'decision'
    ? `<details id="llm-decision-details" class="llm-optional"><summary><span>${trReasoning('决策模型', 'Decision model')} <small>${trReasoning('可选', 'Optional')}</small></span><span data-decision-summary>${trReasoning('未启用 · 点击配置', 'Not configured · Set up')}</span></summary><section class="llm-assignment">${content}</section></details>`
    : `<section class="llm-assignment">${content}</section>`;
}
function trReasoning(zh: string, en: string) {
  return activeLanguage() === 'en' ? en : zh;
}
import { activeTheme, setTheme } from './theme';

setLanguage(localStorage.getItem('ui_language') === 'en' ? 'en' : 'zh');
document.title = t('app.title');
document
  .querySelector('meta[name="description"]')
  ?.setAttribute('content', t('app.description'));

const icons: Record<string, string> = {
  sparkles:
    '<path d="M12 2l1.7 6.3L20 10l-6.3 1.7L12 18l-1.7-6.3L4 10l6.3-1.7L12 2ZM20 15v6m-3-3h6M4 3v4M2 5h4"/>',
  flow: '<rect x="9" y="3" width="6" height="5" rx="1"/><rect x="3" y="16" width="6" height="5" rx="1"/><rect x="15" y="16" width="6" height="5" rx="1"/><path d="M12 8v4m-6 4v-4h12v4"/>',
  edit: '<path d="m13.5 6.5 4 4M4 20l4.5-1 11-11a2.8 2.8 0 0 0-4-4l-11 11L4 20Z"/>',
  back: '<path d="M20 12H4m0 0 6-6m-6 6 6 6"/>',
  send: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
  moon: '<path d="M20.9 13a9 9 0 0 1-9.9-9.9A9 9 0 1 0 20.9 13Z"/>',
  collapse:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-12-3 4 3 4"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  layers:
    '<path d="m12 3 10 5-10 5L2 8l10-5Zm-10 9 10 5 10-5M2 16l10 5 10-5"/>',
  refresh:
    '<path d="M20 7v5h-5M4 17v-5h5M6.1 6.1a8 8 0 0 1 13.3 3.2M4.6 14.7a8 8 0 0 0 13.3 3.2"/>',
  arrow: '<path d="M7 17 17 7M7 7h10v10"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  play: '<path d="m8 5 11 7-11 7V5Z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  file: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Zm0 0v6h6M8 13h8M8 17h5"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  activity: '<path d="M2 12h4l3-8 6 16 3-8h4"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M17 6l2 2M15 8l2 2"/>',
  trash: '<path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13M10 11v5M14 11v5"/>',
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
  chat: '<path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v8Z"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4v-.2a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.6v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z"/>',
};
const icon = (name: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] ?? icons.file}</svg>`;
const escape = (value: unknown) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]!,
  );
const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const locale = () => (activeLanguage() === 'en' ? 'en-US' : 'zh-CN');
const number = (value: number) => value.toLocaleString(locale());
const time = (value: string | null | undefined, short = false) =>
  value
    ? new Date(value).toLocaleString(locale(), {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        ...(short ? {} : { second: '2-digit' }),
        hour12: false,
      })
    : '—';
const collectionRunDuration = (run: CollectionRun) => {
  const start = Date.parse(run.startedAt);
  if (run.finishedAt) {
    const end = Date.parse(run.finishedAt);
    return Number.isFinite(start) && Number.isFinite(end)
      ? t('runs.seconds', { seconds: Math.max(0, (end - start) / 1000).toFixed(1) })
      : '—';
  }
  if (run.status !== 'running') return '—';
  // Match the observed server snapshot rather than the browser's wall clock.
  // The existing collection refresh updates this value without another timer.
  const snapshot = Date.parse(state.updatedAt);
  if (!Number.isFinite(start) || !Number.isFinite(snapshot) || snapshot < start)
    return t('runs.inProgress');
  const seconds = Math.floor((snapshot - start) / 1000);
  const duration = seconds < 60
    ? t('runs.seconds', { seconds })
    : seconds < 3600
      ? t('runs.minutes', { minutes: number(Math.floor(seconds / 60)) })
      : t('runs.hoursMinutes', {
          hours: number(Math.floor(seconds / 3600)),
          minutes: number(Math.floor((seconds % 3600) / 60)),
        });
  return t('runs.elapsed', { duration });
};
const publicationTime = (item: StoredItem, short = false) =>
  item.extra?.datePrecision === 'day'
    ? item.publishedAt?.slice(0, 10) || '—'
    : time(item.publishedAt, short);
const urlSafe = (value: unknown) => {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
};
const statusNames = {
  running: t('badge.collecting'),
  succeeded: t('status.succeeded'),
  failed: t('status.failed'),
  interrupted: t('status.interrupted'),
};
type SourceView = SourceCatalogEntry &
  Partial<Pick<SourceSummary, 'itemCount' | 'recentItemCount'>>;
const state = {
  sources: [] as SourceView[],
  selected: '',
  items: [] as StoredItem[],
  itemsUnavailable: false,
  itemsMayHaveMore: false,
  runs: [] as CollectionRun[],
  repairs: [] as RepairRecord[],
  repairsMayHaveMore: false,
  tab: 'items' as 'items' | 'runs' | 'repairs' | 'deleted' | `biz_${string}`,
  filter: '',
  sourceAction: undefined as
    { id: string; kind: 'collect' | 'delete' | 'update' } | undefined,
  repairingSource: '',
  loading: false,
  online: false,
  overviewLoaded: false,
  statistics: 'loading' as 'loading' | 'ready' | 'unavailable',
  updatedAt: '',
  sourceQuery: '',
  statusFilter: 'all',
  typeFilter: 'all',
  requestId: 0,
};
type DeletedRecord = { externalId: string; deletedAt: string };
let deletedRecordsRequest:
  { sourceId: string; controller: AbortController } | undefined;
interface RepairRecord extends RepairResult {
  id: string;
  sourceId: string;
  status:
    | 'running'
    | 'succeeded'
    | 'no_change'
    | 'maintenance'
    | 'needs_user'
    | 'unfixable'
    | 'failed';
  failureCode: string | null;
  failureMessage: string | null;
  diagnosis: string | null;
  model: string | null;
  startedAt: string;
  finishedAt: string | null;
  committed: boolean;
  sourceUpdatedAt: string | null;
  runId: string | null;
  conversationId: string | null;
  createdAt: string;
}
interface LlmProfile {
  adapterKey?: string | null;
  id: string;
  name: string;
  endpoint: string;
  model: string;
  hasApiKey: boolean;
  useProxy?: boolean;
  protocol?: 'chat-completions' | 'responses';
  /** Operator override; 0 = auto (matched model metadata). */
  contextTokens: number;
  timeoutSeconds: number;
}
interface LlmRouting {
  decisionProfileId?: string | null;
  decisionModel?: string;
  generalReasoning?: string;
  advancedReasoning?: string;
  decisionReasoning?: string;
  advancedProfileId: string | null;
  generalModel?: string;
  advancedModel?: string;
  rules: Array<{ usage: string; selection: string }>;
}
interface LlmSettings {
  defaultAdapters?: Partial<Record<'chat-completions'|'responses',string>>;
  adapters?: Array<{key:string;name:string;revision:string}>;
  routing?: LlmRouting;
  activeProfileId: string | null;
  profiles: LlmProfile[];
  enabled: boolean;
  backgroundEnabled?: boolean;
  autoRepair: boolean;
  repairRetentionDays?: number;
}
type LlmModelInfo = {
  matchedId: string;
  contextTokens: number;
  maxOutputTokens?: number;
};
type LlmSettingsResult = {
  llm: LlmSettings;
  modelInfo: LlmModelInfo | null;
  savedProfileId?: string;
};
const llmState = {
  loading: false,
  loaded: false,
  saving: false,
  error: '',
  feedback: '',
  writeVersion: 0,
  editId: undefined as string | null | undefined,
  clearKey: false,
  settings: null as LlmSettings | null,
  modelInfo: null as LlmModelInfo | null,
};
interface ProxySettings {
  configured: boolean;
  url: string | null;
  hasCredentials: boolean;
  source: 'database' | 'environment' | null;
}
const proxyState = {
  loading: false,
  error: '',
  proxy: null as ProxySettings | null,
  writeVersion: 0,
};
let settingsLoadRequest = 0;
let privateNetworkWriteVersion = 0;
let translationWriteVersion = 0;
interface LoginInteraction {
  id: string;
  title: string;
  expiresAt: string;
  blocks: Array<Record<string, any>>;
  fields: Array<{
    name: string;
    label: string;
    control: 'text' | 'password' | 'textarea' | 'select' | 'checkbox';
    sensitive: boolean;
    required: boolean;
    inputMode?: string;
    autocomplete?: string;
    minLength?: number;
    maxLength?: number;
    options?: Array<{ value: string; label: string }>;
    help?: string;
  }>;
  actions: Array<{
    id: string;
    label: string;
    submitFields: string[];
    cooldownMs?: number;
  }>;
}
interface LoginView {
  sessionId: string;
  connectionId: string;
  driverKey: string;
  driverHash: string;
  method: string;
  createdAt: string;
  expiresAt: string;
  fallbackUrl: string;
  pollAfterMs: number;
  status:
    | 'waiting_user'
    | 'validating'
    | 'succeeded'
    | 'failed'
    | 'expired'
    | 'cancelled';
  interaction?: LoginInteraction;
  result?: {
    verification: 'verified' | 'unverified';
    identity: 'identified' | 'unknown';
    connectionId: string;
  };
  error?: { code: string; message: string };
}
const authState = {
  loading: false,
  error: '',
  items: [] as AuthConnection[],
  sites: [] as AuthSite[],
  busy: new Set<string>(),
  query: '',
  filter: 'all',
};
interface ChatMetadata {
  purpose?: 'topic';
  model?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    inputTokenDetails?: {
      noCacheTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    };
    outputTokenDetails?: {
      textTokens?: number;
      reasoningTokens?: number;
    };
  };
  contextBytes?: number;
  skills?: string[];
  status?: 'running' | 'completed' | 'aborted' | 'failed';
  error?: string;
}
type ChatMessage = UIMessage<ChatMetadata, ChatData>;
interface ChatConversation {
  purpose?: 'topic';
  id: string;
  kind: 'internal_chat' | 'auto_repair';
  status: 'running' | 'completed' | 'failed' | 'aborted';
  title: string;
  sourceId: string | null;
  sourceName?: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  executionStarted?: boolean;
  repairOutcome?: RepairOutcome;
}
interface RepairPrompt {
  system: string;
  user: string;
  tools: string[];
}
interface ChatHistoryRecord {
  id?: string;
  role: string;
  content: unknown;
}
type ChatHistoryReply = Partial<ChatConversation> & {
  messages: ChatHistoryRecord[];
};
interface ChatHistoryWindow {
  start: number;
  total: number;
  records: ChatHistoryRecord[];
  earlier?: 'loading' | 'loaded' | 'error';
  repairIds: Map<string, string>;
}
interface ChatSession {
  purpose?: 'topic';
  starter?: string;
  kind?: ChatConversation['kind'];
  title?: string;
  historyLoading?: boolean;
  historyError?: string;
  history?: ChatHistoryWindow;
  draft?: string;
  starterDraft?: { text: string; readOnly: boolean };
  taskContext?: TaskContext;
  researchContext?: ResearchContext;
  messages: ChatMessage[];
  busy: boolean;
  pending: boolean;
  streamingId: string | undefined;
  abort: AbortController | undefined;
  error: string;
  errorCode?: string;
  retryText: string | undefined;
  retryTurn?: ChatMessage;
  recovery?: 'checking' | 'following';
  loaded: boolean;
  followBottom: boolean;
  /** Prompt recorded by the repair service, when this is a repair session. */
  prompt: RepairPrompt | undefined;
}
/** Independent state per conversation so streams survive switching. */
const chatSessions = new Map<string, ChatSession>();
const draftChatKey = () => `draft:${createClientId()}`;
const storedConversation = localStorage.getItem('omniweaver.chatConversation');
const chatState = {
  conversationId: (storedConversation ?? undefined) as string | undefined,
  /** Active session key: the conversation id, or a local draft key. */
  sessionKey: storedConversation ?? draftChatKey(),
  conversations: [] as ChatConversation[],
  mode: 'internal_chat' as ChatConversation['kind'],
  starterCategory: 'featured' as StarterCategory,
  activityOpen: new Map<string, boolean>(),
  suppressScroll: false,
};
function activeSession(): ChatSession {
  let session = chatSessions.get(chatState.sessionKey);
  if (!session) {
    session = {
      purpose:
        localStorage.getItem(
          'omniweaver.chatPurpose:' + chatState.sessionKey,
        ) === 'topic'
          ? 'topic'
          : undefined,
      messages: [],
      busy: false,
      pending: false,
      streamingId: undefined,
      abort: undefined,
      error: '',
      retryText: undefined,
      loaded: false,
      followBottom: true,
      prompt: undefined,
    };
    chatSessions.set(chatState.sessionKey, session);
  }
  return session;
}
const loginState = {
  starting: false,
  closed: false,
  session: null as LoginView | null,
  generation: 0,
  submission: 0,
  label: '',
  siteKey: '',
  description: '',
  submitting: false,
  error: '',
  pollError: '',
};
let activeRefresh: Promise<void> | undefined;
let toastTimer: ReturnType<typeof setTimeout>;
let dialogTrigger: HTMLElement | null = null;
let dialogNativeReturn: Element | null = null;
const languageState = {
  saving: false,
  version: 0,
  remote: undefined as Lang | undefined,
  interacted: false,
  unconfirmed: undefined as Lang | undefined,
  checking: false,
  note: '' as
    | ''
    | 'language.applied'
    | 'language.reloadDeferred'
    | 'language.saveUnconfirmed'
    | 'language.checkUnconfirmed',
};

class ApiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

async function api<T>(
  path: string,
  method = 'GET',
  data?: unknown,
  signal?: AbortSignal,
  sourceRevision?: string,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    headers: { 'content-type': 'application/json', 'x-omniweaver-ui': '1', ...(sourceRevision && { 'if-match': JSON.stringify(sourceRevision) }) },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const result = await response
    .json()
    .catch(() => ({ error: t('errors.serviceUnavailable') }));
  if (!response.ok)
    throw new ApiError(
      ((path.startsWith('/applications') || path.startsWith('/services')) && applicationError(result.error)) ||
      (result.error === 'MEDIA_STORAGE_LOW'
        ? t('storage.writeFailed')
        : result.message) ||
        result.error ||
        t('errors.requestFailed', { status: response.status }),
      result.error,
    );
  return result as T;
}
function toast(message: string, error = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast visible ${error ? 'error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), 5000);
}
function current() {
  return state.sources.find((source) => source.id === state.selected);
}
function isCollecting(source: SourceCatalogEntry) {
  return (
    source.running ||
    (state.sourceAction?.id === source.id &&
      state.sourceAction.kind === 'collect')
  );
}
function isDeleting(source: SourceCatalogEntry) {
  return (
    state.sourceAction?.id === source.id && state.sourceAction.kind === 'delete'
  );
}
function waitingForAccounts(source: SourceCatalogEntry) {
  return !!source.auth && !applications.enabled('accounts');
}
function sourceStatus(source: SourceCatalogEntry) {
  if (isDeleting(source))
    return `<span class="badge neutral"><i class="pulse"></i>${t('detail.deleting')}</span>`;
  if (isCollecting(source))
    return `<span class="badge teal"><i class="pulse"></i>${t('badge.collecting')}</span>`;
  if (!source.enabled)
    return `<span class="badge neutral">${t('badge.paused')}</span>`;
  if (waitingForAccounts(source))
    return `<span class="badge amber">${trReasoning('账号应用未启用','Accounts inactive')}</span>`;
  if (source.lastRun?.status === 'failed')
    return source.persistentFailure
      ? `<span class="badge red">${t('badge.persistentFailure')}</span>`
      : `<span class="badge amber">${t('badge.observedFailure')}</span>`;
  if (source.lastRun?.status === 'interrupted')
    return `<span class="badge red">${t('status.interrupted')}</span>`;
  return `<span class="badge green"><i></i>${source.lastRun ? t('badge.running') : t('badge.waiting')}</span>`;
}
function nextRun(source: SourceCatalogEntry) {
  if (!source.enabled || waitingForAccounts(source)) return t('nextRun.paused');
  if (isCollecting(source)) return t('nextRun.fetching');
  const seconds = Math.ceil(
    (new Date(source.nextRunAt).valueOf() - Date.now()) / 1000,
  );
  return seconds <= 0
    ? t('nextRun.soon')
    : t('nextRun.later', { minutes: Math.ceil(seconds / 60) });
}

$('#app').innerHTML = `
  <aside class="sidebar">
    <div class="sidebar-head"><a class="brand" href="/" aria-label="OmniWeaver"><img src="/favicon.svg" alt=""/><div>OmniWeaver</div></a><button type="button" id="toggle-sidebar" class="sidebar-resize" aria-expanded="true" aria-label="${activeLanguage() === 'en' ? 'Collapse sidebar' : '收起侧栏'}" title="${activeLanguage() === 'en' ? 'Collapse sidebar' : '收起侧栏'}">${icon('collapse')}</button></div>
    <button type="button" class="workspace-find" data-workbench-find aria-label="${activeLanguage() === 'en' ? 'Quick find ⌘ K' : '快速查找 ⌘ K'}" aria-keyshortcuts="Meta+K Control+K" title="${activeLanguage() === 'en' ? 'Quick find (⌘/Ctrl K)' : '快速查找（⌘/Ctrl K）'}">${icon('search')}<span>${activeLanguage() === 'en' ? 'Quick find' : '快速查找'}</span><kbd>⌘ K</kbd></button>
    <section id="workspace-applications" aria-label="${trReasoning('我的应用','My applications')}" hidden></section>
    <section class="platform-topics" id="platform-topics"  aria-label="${activeLanguage() === 'en' ? 'Topics' : '专题'}"></section>
    <div class="nav-caption platform-nav-caption">${activeLanguage() === 'en' ? 'Platform' : '平台'}</div>
    <button class="nav-item" id="nav-all" aria-label="${t('nav.all')}" title="${t('nav.all')}">${icon('grid')}<span>${t('nav.all')}</span></button>
    <button class="nav-item" id="nav-research" aria-label="${t('nav.research')}">${icon('globe')}<span>${t('nav.research')}</span></button>
    <button class="nav-item" id="nav-tasks" aria-label="${activeLanguage() === 'en' ? 'Workflows' : '工作流'}">${icon('flow')}<span>${activeLanguage() === 'en' ? 'Workflows' : '工作流'}</span></button>
    <button class="nav-item" id="nav-chat" aria-label="${t('nav.chat')}" title="${t('nav.chat')}">${icon('chat')}<span>${t('nav.chat')}</span></button>
    <button class="nav-item" id="nav-applications" aria-label="${t('nav.applications')}" title="${t('nav.applications')}">${icon('layers')}<span>${t('nav.applications')}</span></button>
    <div class="sidebar-bottom"><button class="nav-item" id="nav-settings" aria-label="${t('nav.settings')}" title="${t('nav.settings')}">${icon('settings')}<span>${t('nav.settings')}</span></button>
    <button type="button" class="nav-item" id="toggle-theme"></button>
    <button type="button" id="storage-alert" aria-label="${t('storage.alertTitle')}" class="sidebar-storage-alert" hidden aria-live="polite"><strong>${t('storage.alertTitle')}</strong><span>${t('storage.alertPaused')}</span><small hidden></small></button>
    <div class="nav-caption">${t('lang.aria')}</div>
    <select id="nav-language" class="nav-item" aria-label="${t('lang.aria')}">${languages
      .map(
        (lang) =>
          `<option value="${lang}" ${lang === activeLanguage() ? 'selected' : ''}>${t(lang === 'zh' ? 'lang.zhLabel' : 'lang.enLabel')}</option>`,
      )
      .join('')}</select>
    <div class="service" title="${t('service.connecting')}"><span class="service-dot"></span><div id="connection">${t('service.connecting')}</div><span id="last-updated" class="service-updated">${t('overview.waiting')}</span></div></div>
  </aside>
  <div id="topic-management" role="main" class="topic-management" aria-label="${activeLanguage() === 'en' ? 'Topic management' : '专题管理'}" hidden></div>
  <a class="skip-to-content" href="#main-content">${activeLanguage() === 'en' ? 'Skip to content' : '跳到主内容'}</a>
  <main class="workspace" id="main-content" tabindex="-1">
    <div class="content">
      <button type="button" class="text-button topic-return" id="return-topic" hidden>‹ ${activeLanguage() === 'en' ? 'Back to topic' : '返回专题'}</button>
      <div id="collection-view">
      <section class="page-heading"><div class="collection-intro"><h1>${t('nav.all')}</h1></div><div class="page-actions"><button type="button" class="button primary" id="add-source">${icon('plus')}${activeLanguage() === 'en' ? 'Add source' : '添加数据源'}</button><button class="button secondary" id="add-report-source">${icon('plus')}${t('report.title')}</button><button class="button secondary" id="refresh">${icon('refresh')}${t('home.refresh')}</button></div></section>
      <div id="connection-error" class="connection-error" hidden><strong>${t('error.connectionTitle')}</strong><span>${t('error.connectionText')}</span><button id="retry">${t('error.reconnect')}</button></div>
      <details id="source-overview" class="source-overview" open><summary><span>${t('stats.aria')}</span><span id="source-overview-caption"></span></summary><section class="stats" aria-label="${t('stats.aria')}" id="stats" tabindex="-1"></section></details>
      <section class="collection-layout">
        <details class="source-panel panel" open><summary class="panel-title"><h2 id="source-heading">${t('source.heading')}</h2><span class="subtle" id="source-label"></span></summary><div class="source-tools"><label class="search source-search">${icon('search')}<input id="source-search" type="search" placeholder="${t('source.searchPlaceholder')}" aria-label="${t('source.searchPlaceholder')}"/></label><div class="source-filter-row"><select id="source-status-filter" class="source-filter" aria-label="${t('source.filterStatus')}">${[
          ['all', 'source.statusAll'],
          ['running', 'source.statusRunning'],
          ['normal', 'source.statusNormal'],
          ['observed', 'source.statusObserved'],
          ['persistent', 'source.statusPersistent'],
          ['paused', 'source.statusPaused'],
          ['idle', 'source.statusIdle'],
        ]
          .map(
            ([value, key]) =>
              `<option value="${value}" ${value === state.statusFilter ? 'selected' : ''}>${t(key)}</option>`,
          )
          .join(
            '',
          )}</select><select id="source-type-filter" class="source-filter" aria-label="${t('source.filterType')}">${[
          ['all', 'source.typeAll'],
          ['rss', 'source.typeRss'],
          ['web', 'source.typeWeb'],
          ['api', 'source.typeApi'],
          ['custom', 'source.typeCustom'],
          ['report', 'report.type'],
        ]
          .map(
            ([value, key]) =>
              `<option value="${value}" ${value === state.typeFilter ? 'selected' : ''}>${t(key)}</option>`,
          )
          .join(
            '',
          )}</select></div></div><p class="source-list-help" id="source-list-help" hidden>${t('source.keyboardHelp')}</p><div id="source-list" class="source-list" role="region" aria-label="${t('source.listAria')}"></div></details>
        <div class="data-panel panel" id="source-content-region" role="region" aria-labelledby="source-reading-title"><div id="source-detail"></div>
          <div class="tabs-row"><div class="tabs" role="tablist" aria-label="${t('tab.aria')}"><button id="tab-items" class="tab active" role="tab" aria-selected="true">${t('tab.items')} <span id="item-count">0</span></button><button id="tab-runs" class="tab" role="tab" aria-selected="false">${t('tab.runs')}</button><button id="tab-repairs" class="tab" role="tab" aria-selected="false">${t('tab.repairs')} <span id="repair-count">0</span></button><button id="tab-deleted" class="tab" role="tab" aria-controls="deleted-items-view" aria-selected="false">${t('itemDelete.history')}</button></div><label class="search">${icon('search')}<input id="filter" type="search" placeholder="${t('data.filter')}" aria-label="${t('data.filter')}"/></label></div>
          <div id="data-content" role="tabpanel" aria-labelledby="tab-items" aria-live="polite"></div><section id="deleted-items-view" role="tabpanel" aria-labelledby="tab-deleted" hidden></section><div id="data-footer" class="data-footer"></div>
        </div>
      </section>
      </div>
      <section id="tasks-page" class="tasks-page" hidden></section>
      <section id="topics-page" hidden></section>
      <section id="research-page" hidden></section>
      <section class="chat-page" id="chat-page" hidden>
        <div class="chat-layout">
          <aside class="chat-sidebar panel" aria-label="${t('conv.listAria')}">
            <div class="chat-sidebar-head">
              <h2>${chatCopy(['对话记录', 'Records'])}</h2>
              <button type="button" class="button primary" id="new-chat" aria-label="${t('chat.newChat')}">${icon('plus')}<span>${t('chat.newChat')}</span></button>
              <div class="chat-history-switch" role="group" aria-label="${t('conv.listAria')}">
                <button type="button" data-chat-mode="internal_chat" aria-controls="chat-history-panel" aria-pressed="true">${icon('clock')}<span>${t('conv.groupChat')}</span></button>
                <button type="button" data-chat-mode="auto_repair" aria-controls="chat-history-panel" aria-pressed="false">${icon('activity')}<span>${t('conv.groupRepair')}</span></button>
              </div>
              <button type="button" id="chat-history-toggle" class="chat-icon-button" aria-expanded="false" aria-controls="chat-history-panel" aria-label="${chatCopy(['展开记录列表', 'Expand record list'])}">${icon('chevron')}</button>
            </div>
            <div id="chat-history-panel">
              <div class="chat-history-filters">
                <label class="chat-history-search">${icon('search')}<input id="chat-history-search" type="search" maxlength="200" aria-label="${chatCopy(['搜索会话', 'Search chats'])}" placeholder="${chatCopy(['搜索会话', 'Search chats'])}"/></label>
                <select id="chat-repair-status" aria-label="${chatCopy(['修复状态', 'Repair status'])}" hidden>
                  <option value="">${chatCopy(['全部状态', 'All statuses'])}</option>
                  ${Object.entries(repairOutcomeLabels)
                    .map(
                      ([outcome, label]) =>
                        `<option value="${outcome}">${escape(t(label))}</option>`,
                    )
                    .join('')}
                </select>
              </div>
              <section id="chat-conversations" class="chat-conversations" aria-label="${t('conv.groupChat')}">
                <div class="chat-group-list" data-conversation-list></div>
              </section>
            </div>
            <div id="chat-conversation-menu" popover class="chat-conversation-menu">
              <button type="button" data-conversation-delete>${icon('trash')}<span>${t('conv.deleteAction')}</span></button>
              <small id="chat-menu-hint" hidden></small>
            </div>
          </aside>
          <div id="chat-shell-slot"><div class="chat-shell panel">
            <div class="chat-head"><div><p id="chat-heading-path"></p><h1 id="chat-heading-title" tabindex="-1">${t('nav.chat')}</h1></div><div class="chat-cost" id="chat-cost"></div></div>
            <div id="chat-prompt" class="chat-prompt-host" hidden></div>
            <span id="chat-history-status" class="sr-only" role="status"></span><div id="chat-messages" class="chat-messages" aria-live="polite"></div>
            <form id="chat-form" class="chat-form"><div id="research-context" class="research-context" hidden></div><textarea id="chat-input" rows="2" placeholder="${chatCopy(['给 OmniWeaver 发消息…', 'Message OmniWeaver…'])}" aria-label="${t('chat.inputAria')}"></textarea><div class="chat-actions"><button class="button primary" type="submit" id="chat-send">${icon('send')}${t('chat.send')}</button><button class="button secondary" type="button" id="chat-stop" hidden>${t('chat.stop')}</button></div></form>
            <div id="chat-note" class="settings-note"></div>
          </div></div>
        </div>
      </section>
      <section id="apps-page" class="platform-app-page" aria-labelledby="apps-heading" hidden>
        <div class="page-heading"><h1 id="apps-heading">${t('nav.applications')}</h1></div>
        <div class="app-tabs" role="tablist" aria-label="${t('nav.applications')}">
          <button type="button" role="tab" id="app-tab-marketplace" aria-selected="false" tabindex="-1" aria-controls="marketplace-page">${t('nav.marketplace')}</button>
          <button type="button" role="tab" id="app-tab-applications" aria-selected="true" tabindex="0" aria-controls="applications-page">${t('nav.installed')}</button>
        </div>
        <section id="marketplace-page" role="tabpanel" aria-labelledby="app-tab-marketplace" hidden>
          <div id="marketplace-content"></div>
        </section>
        <section id="applications-page" role="tabpanel" aria-labelledby="app-tab-applications" hidden>
          <div class="panel" id="application-manager"></div>
          <div id="translation-slot" hidden>
          <form id="translation-form" class="proxy-form">
            <label for="translation-task">${t('translation.task')}</label>
            <select id="translation-task" disabled><option value="">${t('translation.chooseTask')}</option></select>
            <label class="language-checkbox"><input id="article-translation" type="checkbox" disabled />${t('translation.enable')}</label>
            <p class="settings-hint">${t('translation.hint')}</p>
            <button class="button primary" type="submit" disabled>${t('translation.save')}</button>
            <div class="settings-error" id="translation-error" role="alert" hidden></div>
          </form>
          </div>
        </section>
      </section>
      <section class="settings-page" id="settings-page" hidden>
        <div class="page-heading"><div><h1>${t('settings.title')}</h1><p>${t('settings.sub')}</p></div></div>
        <nav class="settings-nav" role="tablist" aria-label="${t('settings.sections')}">${[
          ['auth', 'auth.title', 'user'],
          ['language', 'language.settings', 'globe'],
          ['reports', 'report.endpoints', 'globe'],
          ['llm', 'llm.title', 'chat'],
          ['ai-usage', 'usage.settingsTitle', 'activity'],
          ['repair', 'repair.cardTitle', 'activity'],
          ['proxy', 'proxy.title', 'globe'],
          ['storage', 'storage.title', 'layers'],
        ]
          .map(
            ([key, label, symbol]) =>
              `<button type="button" role="tab" id="settings-tab-${key}" data-settings-section="${key}" aria-controls="settings-${key}" aria-selected="${key === 'auth'}" tabindex="${key === 'auth' ? '0' : '-1'}">${icon(symbol)}<span>${t(label)}</span><span class="settings-draft" hidden aria-hidden="true"></span></button>`,
          )
          .join('')}</nav>
        <div class="settings-card panel" id="settings-ai-usage" role="tabpanel" aria-labelledby="settings-tab-ai-usage" hidden></div>
        <div class="settings-card panel" id="settings-storage" role="tabpanel" aria-labelledby="settings-tab-storage" hidden></div>
        <div class="settings-card panel" id="settings-language" role="tabpanel" aria-labelledby="settings-tab-language" hidden>
          <div class="panel-title"><h2>${t('language.settings')}</h2></div>
          <form id="language-form" class="proxy-form">
            <label for="default-language">${t('language.default')}</label>
            <select id="default-language" aria-describedby="language-default-hint"><option value="zh" lang="zh-CN">简体中文</option><option value="en" lang="en">English</option></select>
            <p class="settings-hint" id="language-default-hint">${t('language.defaultHint')}</p>
            <button class="button primary" type="submit">${t('language.save')}</button>
            <p id="language-note" class="settings-hint" role="status" hidden></p>
            <button class="button secondary" type="button" id="check-language" hidden>${t('language.check')}</button>
          </form>

        </div>
        <div class="settings-card panel" id="settings-proxy" role="tabpanel" aria-labelledby="settings-tab-proxy" hidden>
          <div class="panel-title"><h2>${t('proxy.title')}</h2><span id="proxy-status" class="subtle"></span></div>
          <form id="proxy-form" class="proxy-form">
            <label for="proxy-input">${t('proxy.label')}</label>
            <input id="proxy-input" type="text" autocomplete="off" spellcheck="false" placeholder="${t('proxy.enterPlaceholder')}" disabled/>
            <p class="settings-hint">${t('proxy.hint')}</p>
            <div class="settings-actions"><button class="button primary" type="submit" disabled>${icon('check')}${t('proxy.save')}</button><button class="button secondary" type="button" id="clear-proxy" disabled>${t('proxy.clear')}</button></div>
            <div id="proxy-note" class="settings-note"></div>
          </form>
          <form id="private-network-form" class="proxy-form"><label for="private-network-rules">${t('network.title')}</label><textarea id="private-network-rules" rows="5" spellcheck="false" placeholder="192.168.*.*&#10;10.0.0.0/8&#10;::1" disabled></textarea><p class="settings-hint">${t('network.hint')}</p><button class="button primary" type="submit" disabled>${t('network.save')}</button><div id="private-network-note" class="settings-note" aria-live="polite"></div></form>
        </div>
        <div class="settings-card panel" id="settings-llm" role="tabpanel" aria-labelledby="settings-tab-llm" hidden>
          <div class="panel-title llm-page-header">
            <h2>${t('llm.title')}</h2>
            <button id="llm-add" class="button primary" type="button" disabled>${icon('plus')}${t('llm.add')}</button>
          </div>
          <div id="llm-library" class="llm-library">
            <p id="llm-note" class="settings-error" hidden></p>
            <button class="button secondary" id="llm-retry" type="button" hidden>${t('llm.retry')}</button>
            <p id="llm-feedback" class="llm-test-result" aria-live="polite" hidden></p>
            <form id="llm-routing-form" class="proxy-form" hidden>
              <div class="llm-section-heading"><h3>${trReasoning('模型分配', 'Model assignments')}</h3><p>${trReasoning('为不同任务选择合适的模型；多个用途可共用一个来源。', 'Choose a model for each purpose. Assignments can share a provider.')}</p></div>
              <div class="llm-purpose-grid">${modelAssignment('general')}${modelAssignment('advanced')}${modelAssignment('decision')}</div>
              <p class="llm-compatibility-note">${trReasoning('并非所有模型或渠道都支持调整推理强度。未设置时不发送该参数；选择后可验证，不支持时清除设置即可。', 'Reasoning controls vary by model and channel. Unset sends no parameter; verify a selected level, or clear it if unsupported.')}</p><p id="llm-routing-catalog-note" class="settings-hint" hidden></p>
              <details id="llm-rules-details"><summary>${t('llm.routingRules')}</summary>
                <p class="settings-hint">${t('llm.rulesHint')}</p>
                <p id="llm-rules-empty" class="settings-hint">${t('llm.rulesEmpty')}</p><p id="llm-rule-load-error" class="settings-error" hidden></p><button id="llm-rule-retry" class="button secondary" type="button" hidden>${t('llm.retry')}</button><div id="llm-routing-rules"></div>
                <p class="settings-hint">${t('llm.taskSettingsLocation')}</p>
              </details>
              <div class="llm-save-bar"><span data-routing-dirty aria-live="polite"></span><button class="button primary" type="submit">${t('llm.saveRouting')}</button></div>
            </form>
            <section class="llm-provider-pane"><h3 class="llm-sources-title">${t('llm.sourcesTitle')}</h3><div id="llm-profiles"></div></section>
            <section class="proxy-form" aria-labelledby="background-model-label">
              <h3 id="background-model-label">${trReasoning('应用调用模型','Model access for applications')}</h3>
              <p class="settings-hint" id="background-model-note">${trReasoning('允许工作流、内容翻译和调研调用已配置的模型。不会开启 AI 修复，也不影响普通对话。','Allow workflows, translation and discovery to use configured models. Chat and AI repair have independent settings.')}</p>
              <button class="button secondary" id="background-model-toggle" type="button" aria-describedby="background-model-note" disabled></button>
            </section>
            <details id="mcp-clients"></details>
          </div>
          <form id="llm-form" class="proxy-form llm-setup" hidden>
            <div class="llm-editor-header">
              <button id="llm-back" class="text-button" type="button">← ${t('llm.backToList')}</button>
              <h3 id="llm-editor-title" tabindex="-1"></h3>
            </div>
            <div class="llm-name-field">
              <label for="llm-name">${t('llm.nameLabel')}</label>
              <input id="llm-name" type="text" maxlength="80" autocomplete="off" placeholder="${t('llm.namePlaceholder')}"/>
            </div>
            <section id="llm-connection" class="llm-disclosure">
              <h4 class="llm-connection-title">${t('llm.connectionTitle')}</h4><span id="llm-connection-summary" hidden></span>
              <div class="llm-disclosure-body">
              <label for="llm-endpoint">${t('llm.endpointLabel')}</label>
              <input id="llm-endpoint" type="url" autocomplete="off" spellcheck="false" placeholder="https://api.openai.com/v1" required/>
              <label for="llm-protocol">${t('llm.protocolLabel')}</label>
              <select id="llm-protocol">
                <option value="chat-completions">Chat Completions</option>
                <option value="responses">Responses</option>
              </select>
              <label id="llm-adapter-label" for="llm-adapter" hidden>${t('llm.adapter')}</label>
              <select id="llm-adapter" aria-describedby="llm-adapter-hint" hidden></select>
              <p id="llm-adapter-hint" class="settings-hint" hidden>${t('llm.adapterHint')}</p>
              <label for="llm-key">${t('llm.keyLabel')}</label>
              <div class="llm-field-actions">
                <input id="llm-key" type="password" autocomplete="off" aria-describedby="llm-key-hint"/>
                <button class="button secondary" type="button" id="clear-llm-key">${t('llm.clearKey')}</button>
              </div>
              <p class="settings-hint" id="llm-key-hint">${t('llm.keyHint')}</p>
              <label class="llm-checkbox"><input type="checkbox" id="llm-use-proxy"/>${t('llm.useProxyLabel')}</label>

              </div>
            </section>
            <details class="llm-disclosure" id="llm-advanced">
              <summary><span>${t('llm.advanced')}</span></summary>
              <div class="llm-disclosure-body">
                <label for="llm-timeout">${t('llm.timeoutLabel')}</label>
                <input id="llm-timeout" type="number" min="10" max="300" step="1" inputmode="numeric"/>
              </div>
            </details>
            <div class="settings-actions llm-actions llm-editor-actions">
              <button id="llm-save" class="button primary" type="submit">${t('llm.saveSource')}</button>

              <button class="text-button danger" type="button" id="llm-delete" hidden>${icon('trash')}${t('llm.delete')}</button>
            </div>
            <p id="llm-test-result" class="llm-test-result" aria-live="polite" hidden></p>
          </form>
        </div>
        <div class="settings-card panel" id="settings-repair" role="tabpanel" aria-labelledby="settings-tab-repair" hidden>
          <div class="panel-title"><h2>${t('repair.cardTitle')}</h2></div>
          <form id="repair-form" class="proxy-form">
            <div class="repair-settings-group">
            <div class="toggle-row">
              <label><input type="checkbox" id="llm-enabled"/>${t('llm.enableLabel')}</label>
              <label><input type="checkbox" id="llm-auto-repair"/>${t('llm.autoRepairLabel')}</label>
            </div>
            <p class="settings-hint">${t('repair.cardHint')}</p>
            </div>
            <div class="repair-settings-group">
            <label for="repair-retention-days">${t('repair.retentionDays')}</label>
            <input id="repair-retention-days" type="number" min="1" max="36500" step="1" required aria-describedby="repair-retention-hint"/>
            <p id="repair-retention-hint" class="settings-hint">${t('repair.retentionHint')}</p>
            </div>
            <div class="settings-actions"><button class="button primary" type="submit">${icon('check')}${t('llm.saveRepair')}</button></div>
          </form>
        </div>
        <div class="settings-card auth-panel" id="settings-auth" role="tabpanel" aria-labelledby="settings-tab-auth">
          <div class="auth-page-head"><div><h2>${t('auth.title')}</h2><p class="auth-intro">${t('auth.hint')}</p></div><span id="auth-summary" class="auth-summary"></span></div>
          <div class="auth-toolbar"><label class="auth-search">${icon('search')}<input id="auth-search" type="search" autocomplete="off" placeholder="${t('auth.searchShort')}" aria-label="${t('auth.searchPlaceholder')}"/></label><select id="auth-filter" aria-label="${t('auth.filterLabel')}"><option value="all">${t('auth.filterAll')}</option><option value="attention">${t('auth.filterAttention')}</option><option value="verified">${t('auth.loggedIn')}</option><option value="unverified">${t('auth.savedShort')}</option></select></div>
          <p id="auth-results" class="sr-only" role="status"></p>
          <div id="auth-list"><span class="subtle">${t('auth.reading')}</span></div>
        </div>
        <div class="report-workspace" id="settings-reports" role="tabpanel" aria-labelledby="settings-tab-reports" hidden></div>
      </section>

    </div>
  </main>
  <dialog id="article-dialog" aria-labelledby="article-dialog-label"><div id="article-content"></div></dialog>
  <dialog class="compact-dialog" id="chat-delete-dialog" aria-labelledby="chat-delete-title" aria-describedby="chat-delete-detail">
    <form method="dialog" class="config-form">
      <h2 id="chat-delete-title">${chatCopy(['删除这条记录？', 'Delete this record?'])}</h2>
      <p id="chat-delete-detail"></p>
      <div class="chat-dialog-actions">
        <button type="submit" value="cancel" class="button secondary" autofocus>${chatCopy(['取消', 'Cancel'])}</button>
        <button type="submit" value="delete" class="button danger">${chatCopy(['永久删除', 'Delete permanently'])}</button>
      </div>
    </form>
  </dialog>
  <dialog class="compact-dialog" id="chat-starter-dialog" aria-labelledby="chat-starter-dialog-title" aria-describedby="chat-starter-dialog-detail">
    <form method="dialog" class="config-form">
      <h2 id="chat-starter-dialog-title">${chatCopy(['替换当前草稿？', 'Replace the current draft?'])}</h2>
      <p id="chat-starter-dialog-detail" class="settings-hint">${chatCopy(['输入框里有你写过的内容。选择替换会把这条引导填入输入框。', 'The composer contains your edits. Replacing it fills the composer with this starter.'])}</p>
      <div class="chat-dialog-actions">
        <button type="submit" value="keep" class="button secondary" autofocus>${chatCopy(['保留草稿', 'Keep draft'])}</button>
        <button type="submit" value="replace" class="button primary">${chatCopy(['替换草稿', 'Replace draft'])}</button>
      </div>
    </form>
  </dialog>
  <dialog class="compact-dialog item-delete-dialog" id="item-delete-dialog" aria-labelledby="item-delete-title" aria-describedby="item-delete-hint"></dialog>
  <div id="item-actions-popover" class="item-actions-popover" popover="auto">
    <button type="button" id="item-action-delete" aria-haspopup="dialog">${icon('trash')}${t('itemDelete.action')}</button>
  </div>
  <dialog id="secrets-dialog" aria-labelledby="secrets-title"><div id="secrets-content"></div></dialog>
  <dialog id="source-config-dialog" aria-labelledby="source-config-title"><div id="source-config-content"></div></dialog>
  <dialog class="compact-dialog" id="account-dialog" aria-labelledby="account-title"><div id="account-content"></div></dialog>
  <dialog class="compact-dialog" id="account-delete-dialog" aria-labelledby="account-delete-title"><div id="account-delete-content"></div></dialog>
  <dialog class="compact-dialog" id="login-method-dialog" aria-labelledby="login-method-title"><div id="login-method-content"></div></dialog>
  <dialog class="compact-dialog" id="login-dialog" aria-labelledby="login-title"><div id="login-content"></div></dialog>
  <div id="toast" class="toast" role="status"></div>`;
mountMcpClients($<HTMLDetailsElement>('#mcp-clients'),api);
const dialog = $<HTMLDialogElement>('#article-dialog');
const itemDeleteDialog = $<HTMLDialogElement>('#item-delete-dialog');
const itemActionsPopover = $('#item-actions-popover');
let itemActionsTrigger: HTMLButtonElement | undefined;
const secretsDialog = $<HTMLDialogElement>('#secrets-dialog');
const sourceConfigDialog = $<HTMLDialogElement>('#source-config-dialog');
const loginDialog = $<HTMLDialogElement>('#login-dialog');
const filterInput = $<HTMLInputElement>('#filter');
const sourceSearch = $<HTMLInputElement>('#source-search');
// On narrow entry, finding a source should not displace its content.
$<HTMLDetailsElement>('.source-panel').open = innerWidth > 900;
$('.source-panel').addEventListener('toggle', () => {
  const panel = $<HTMLDetailsElement>('.source-panel');
  const summary = panel.querySelector<HTMLElement>('summary')!;
  if (panel.open || document.activeElement !== summary) return;
  const top =
    document
      .querySelector('.platform-mobile-navigation')
      ?.getBoundingClientRect().bottom ?? 0;
  const bounds = summary.getBoundingClientRect();
  if (bounds.bottom > top && bounds.top < innerHeight) return;
  // Collapsing the sticky browser can leave its focus above the reading area.
  const target = [
    ...document.querySelectorAll<HTMLElement>(
      '#data-content :is(button:not(:disabled), a[href], [tabindex="0"]), #deleted-items-view button:not(:disabled)',
    ),
  ].find((node) => {
    const rect = node.getBoundingClientRect();
    return (
      node.checkVisibility() && rect.top >= top && rect.bottom <= innerHeight
    );
  });
  target?.focus({ preventScroll: true });
});
const sourceOverview = $<HTMLDetailsElement>('#source-overview');
const sourceOverviewSummary =
  sourceOverview.querySelector<HTMLElement>('summary')!;
const compactOverview = matchMedia('(max-width: 900px)');
let compactOverviewOpen = false;
let overviewSummaryFocused = false;
document.addEventListener('focusin', (event) => {
  if (event.target !== document.body)
    overviewSummaryFocused = event.target === sourceOverviewSummary;
});
document.addEventListener('pointerdown', (event) => {
  if (!sourceOverview.contains(event.target as Node))
    overviewSummaryFocused = false;
});
const syncSourceOverview = () => {
  const summaryFocused =
    sourceOverviewSummary === document.activeElement ||
    (overviewSummaryFocused && document.activeElement === document.body);
  sourceOverview.open =
    !compactOverview.matches ||
    compactOverviewOpen ||
    sourceOverview.contains(document.activeElement);
  if (!compactOverview.matches && summaryFocused)
    $('#stats').focus({ preventScroll: true });
};
sourceOverviewSummary.addEventListener('click', () => {
  // A delayed native toggle from desktop layout is not a compact user choice.
  if (compactOverview.matches) compactOverviewOpen = !sourceOverview.open;
});
compactOverview.addEventListener('change', syncSourceOverview);
syncSourceOverview();
const syncSourceBrowser = mountSourceBrowser($('#source-list'));
const sourceStatusFilter = $<HTMLSelectElement>('#source-status-filter');
const sourceTypeFilter = $<HTMLSelectElement>('#source-type-filter');
sourceSearch.addEventListener('input', () => {
  state.sourceQuery = sourceSearch.value;
  renderOverview();
});
sourceStatusFilter.addEventListener('change', () => {
  state.statusFilter = sourceStatusFilter.value;
  renderOverview();
});
sourceTypeFilter.addEventListener('change', () => {
  state.typeFilter = sourceTypeFilter.value;
  renderOverview();
});

let renderedSourceList = '';
let renderedStats: string[] = [];
let renderedEmptySourceInventory = false;
let sourceCatalog: Map<string, SourceCatalogEntry> | undefined;
let sourceCatalogRead = false;
function sourceTitle(id: string) {
  return (
    state.sources.find((source) => source.id === id)?.name ??
    sourceCatalog?.get(id)?.name
  );
}
function renderConnectionStatus() {
  const read = state.overviewLoaded || sourceCatalogRead;
  $('#connection').textContent = !read
    ? t('service.connecting')
    : state.online
      ? t('service.connected')
      : t('service.offline');
  $('.service').title = $('#connection').textContent ?? '';
  $('.service-dot').classList.toggle('offline', read && !state.online);
}
function renderOverview() {
  const hasSources = state.sources.length > 0;
  const emptyInventory = state.overviewLoaded && state.online && !hasSources;
  if (emptyInventory && !renderedEmptySourceInventory)
    $<HTMLDetailsElement>('.source-panel').open = true;
  renderedEmptySourceInventory = emptyInventory;
  if (
    !hasSources &&
    ($('.source-tools').contains(document.activeElement) ||
      $('.data-panel').contains(document.activeElement) ||
      sourceOverview.contains(document.activeElement))
  )
    $('#add-source').focus();
  $('.source-tools').hidden = !hasSources;
  $('.data-panel').hidden = !hasSources && !workspaceLocation('sources')?.id;
  $('#source-label').hidden = !hasSources;
  sourceOverview.hidden = !hasSources;
  const total = state.sources.every(source => typeof source.itemCount === 'number')
    ? state.sources.reduce((sum, source) => sum + source.itemCount!, 0)
    : undefined;
  const recent = state.sources.every(source => typeof source.recentItemCount === 'number')
    ? state.sources.reduce((sum, source) => sum + source.recentItemCount!, 0)
    : undefined;
  const statisticsNote = state.statistics === 'ready' ? undefined :
    t(state.statistics === 'loading' ? 'stats.countsLoading' : 'stats.countsUnavailable');
  const enabled = state.sources.filter((source) => source.enabled).length;
  const failures = state.sources.filter(
    (source) => source.persistentFailure,
  ).length;
  $('#source-overview-caption').textContent = failures
    ? t('stats.attentionCount', { count: number(failures) })
    : t('stats.noAttention');
  $('#source-overview-caption').classList.toggle('attention', failures > 0);
  const statsMarkup = [
    [
      'layers',
      t('stats.sources'),
      number(state.sources.length),
      t('stats.sourcesNote', { count: enabled }),
      '',
    ],
    [
      'activity',
      t('source.statusPersistent'),
      number(failures),
      failures ? t('stats.attentionHint') : t('stats.noAttention'),
      failures ? 'attention' : '',
    ],
    ['file', t('stats.content'), total === undefined ? '—' : number(total), statisticsNote ?? t('stats.contentNote'), ''],
    [
      'clock',
      t('stats.recent'),
      recent === undefined ? '—' : `+${number(recent)}`,
      statisticsNote ?? t('stats.recentNote'),
      'teal',
    ],
  ]
    .map(([symbol, label, value, note, color], index) => {
      const tag = index === 1 && failures ? 'button' : 'div';
      return `<${tag} class="stat-card ${tag === 'button' ? 'stat-action' : ''}"${tag === 'button' ? ' type="button" id="show-failing-sources"' : ''}><div class="stat-top"><span>${label}</span><span class="stat-icon ${color}">${icon(symbol)}</span></div><strong class="${color}">${value}</strong><div class="stat-note">${note}</div></${tag}>`;
    });
  const stats = $('#stats');
  if (statsMarkup.some((markup, index) => markup !== renderedStats[index]) &&
    !stats.querySelector('button:active')) {
    const focused = document.activeElement?.id === 'show-failing-sources';
    const cards = [...stats.children];
    if (cards.length !== statsMarkup.length)
      stats.innerHTML = statsMarkup.join('');
    else
      statsMarkup.forEach((markup, index) => {
        if (markup === renderedStats[index]) return;
        const template = document.createElement('template');
        template.innerHTML = markup;
        const next = template.content.firstElementChild!;
        const card = cards[index];
        if (card.tagName === next.tagName && card.id === next.id) {
          card.className = next.className;
          card.innerHTML = next.innerHTML;
        } else card.replaceWith(next);
      });
    renderedStats = statsMarkup;
    if (focused) {
      const target =
        document.getElementById('show-failing-sources') ||
        (compactOverview.matches
          ? sourceOverview.querySelector<HTMLElement>('summary')!
          : $('#stats'));
      target.focus({ preventScroll: true });
    }
  }
  renderConnectionStatus();
  platformNavigation.update(state.sources);
  $('#connection-error').hidden = state.online || !state.overviewLoaded;
  $('#connection-error > span').textContent = t(
    state.updatedAt ? 'error.connectionText' : 'error.connectionInitialText',
  );
  $('#last-updated').textContent = state.updatedAt
    ? t('overview.lastSync', { time: time(state.updatedAt) })
    : t('overview.waiting');
  const query = state.sourceQuery.trim().toLowerCase();
  const sources = state.sources.filter((source) => {
    if (
      query &&
      !query
        .split(/\s+/)
        .every((word) =>
          `${source.name} ${source.url} ${source.type}`
            .toLowerCase()
            .includes(word),
        )
    )
      return false;
    if (state.typeFilter !== 'all' && source.type !== state.typeFilter)
      return false;
    switch (state.statusFilter) {
      case 'running':
        return isCollecting(source);
      case 'normal':
        return source.enabled && source.lastRun?.status === 'succeeded';
      case 'observed':
        return source.lastRun?.status === 'failed' && !source.persistentFailure;
      case 'persistent':
        return source.persistentFailure;
      case 'paused':
        return !source.enabled;
      case 'idle':
        return !source.lastRun;
      default:
        return true;
    }
  });
  $('#source-heading').textContent = t('source.heading');
  $('#source-label').textContent = t('source.filteredCount', {
    shown: sources.length,
    total: state.sources.length,
  });
  const cardFields = applications.sections('source.list') ?? ['sourceType', 'origin'];
  function cardDetails(source: SourceView) {
    const fields = recordSections(cardFields, {
      sourceType: () => escape(source.type.toUpperCase()),
      origin: () => source.type === 'report' ? t('report.type') : escape(sourceHostname(source.url) || ''),
      interval: () => source.type === 'report' ? '' : escape(t('detail.interval', { minutes: source.intervalSeconds / 60 })),
      itemCount: () => source.itemCount === undefined ? '' :
        escape(trReasoning(`${number(source.itemCount)} 条内容`, `${number(source.itemCount)} items`)),
    }, '<span>·</span>');
    return fields ? `<p>${fields}</p>` : '';
  }
  const listMarkup = sources.length
    ? sources
        .map(
          (
            source,
          ) => `<button class="source-card ${source.id === state.selected ? 'selected' : ''}" data-source="${source.id}" role="option" tabindex="-1" aria-selected="${source.id === state.selected}" aria-controls="source-content-region">
    ${siteIcon(source.name, `/api/sources/${source.id}/icon?discovery=2&v=${encodeURIComponent(source.updatedAt)}&proxy=${source.useProxy}`, 'source-avatar')}<div class="source-card-content"><div class="source-card-heading"><h3>${escape(source.name)}</h3>${isDeleting(source) || isCollecting(source) || !source.enabled || waitingForAccounts(source) || ['failed', 'interrupted'].includes(source.lastRun?.status ?? '') ? sourceStatus(source) : ''}</div>${cardDetails(source)}</div>
  </button>`,
        )
        .join('')
    : state.sources.length
      ? `<div class="empty small">${icon('search')}<strong>${t('empty.noMatch')}</strong><p>${t('empty.noMatchHint')}</p><button class="text-button" id="clear-source-filters">${t('source.clearFilters')}</button></div>`
      : !state.overviewLoaded
        ? `<div class="empty small" role="status">${t('source.loading')}</div>`
        : !state.online
          ? `<div class="empty small" role="status">${t('source.unavailable')}</div>`
          : `<div class="empty small">${icon('layers')}<strong>${t('empty.noSources')}</strong><p>${t('empty.noSourcesHint')}</p></div>`;
  if (listMarkup !== renderedSourceList) {
    const list = $('#source-list');
    const focusedSource = list.contains(document.activeElement)
      ? (document.activeElement as HTMLButtonElement).dataset.source
      : undefined;
    list.innerHTML = listMarkup;
    syncSourceBrowser(focusedSource);
    hydrateSiteIcons(list);
    if (focusedSource) {
      const replacement = list.querySelector<HTMLElement>(
        `[data-source="${CSS.escape(focusedSource)}"]`,
      );
      (replacement ?? $('#source-search')).focus({ preventScroll: true });
    }
    renderedSourceList = listMarkup;
  }
  renderDetail();
}
const sourceActionsView = sourceActions(api);
let renderedSourceDetail = '';
let renderedSourceId = '';
function renderDetail() {
  const source = current();
  const detail = $('#source-detail');
  if (!source) {
    sourceActionsView.clear();
    const direct = workspaceLocation('sources')?.id === state.selected;
    detail.innerHTML = direct
      ? `<div class="detail-heading"><div><h2 id="source-reading-title" tabindex="0">${!state.overviewLoaded ? trReasoning('正在读取数据源…', 'Loading source…') : trReasoning('数据源暂不可用', 'Source unavailable')}</h2><p role="status">${!state.overviewLoaded ? trReasoning('正在读取来源信息，请稍候。', 'Loading source information. Please wait.') : trReasoning('暂时无法读取这个数据源。请重试，或选择其他数据源。', 'This source could not be loaded. Retry, or choose another source.')}</p>${state.overviewLoaded ? `<button type="button" class="button secondary" id="retry-source-location">${trReasoning('重试', 'Retry')}</button>` : ''}</div></div>`
      : `<div class="detail-heading"><h2 id="source-reading-title" tabindex="0">${t('detail.emptyTitle')}</h2><p>${t('detail.emptyHint')}</p></div>`;
    renderedSourceDetail = '';
    renderedSourceId = '';
    return;
  }
  const sourceUrl = urlSafe(source.url);
  const collecting = isCollecting(source);
  const actionsLocked = Boolean(state.sourceAction) || source.running;
  const polling = source.type !== 'report';
  const markup = `<div class="detail-heading"><div class="source-identity"><div class="source-identity-name"><h2 id="source-reading-title" tabindex="0">${escape(source.name)}</h2>${sourceStatus(source)}<button type="button" class="text-button" id="find-data-source" aria-haspopup="dialog">${trReasoning('切换数据源', 'Switch source')}</button></div><p>${sourceUrl ? `<a href="${escape(sourceUrl)}" target="_blank" rel="noopener noreferrer">${t('detail.viewSource')} ${icon('arrow')}</a><span class="dot-divider">·</span>` : ''}${polling ? t('detail.interval', { minutes: source.intervalSeconds / 60 }) : t('report.type')}</p>${source.description ? `<p class="source-description">${escape(source.description)}</p>` : ''}</div>
    ${polling ? `<div class="source-actions">${nativeActions(applications.sourceEntries(),source,actionsLocked,state.repairingSource)}<button class="button secondary" id="toggle-source" title="${source.enabled ? t('detail.pauseTooltip') : t('detail.enableTooltip')}" aria-label="${source.enabled ? trReasoning('暂停定时', 'Pause schedule') : trReasoning('启用定时', 'Enable schedule')}" ${actionsLocked ? 'disabled' : ''}>${icon(source.enabled ? 'pause' : 'play')}${source.enabled ? trReasoning('暂停定时', 'Pause schedule') : trReasoning('启用定时', 'Enable schedule')}</button><button class="button primary" id="run-source" ${actionsLocked ? 'disabled' : ''}>${icon(collecting ? 'refresh' : 'play')}${collecting ? t('detail.collectingBusy') : t('detail.runNow')}</button></div>` : ''}</div>
    <div class="schedule-strip"><span>${icon('clock')}<span>${polling ? nextRun(source) : t('report.waiting')}</span></span><span class="schedule-last-success">${t('detail.lastSuccess')} <strong>${time(source.lastSuccessAt, true)}</strong></span>${polling && source.scheduleGroup ? `<span class="schedule-group">${t('detail.scheduleGroup')} <strong>${escape(source.scheduleGroup)}</strong></span>` : ''}</div>
    <div data-source-actions class="source-actions" hidden></div>
    <details class="source-management"><summary id="source-management-toggle">${trReasoning('管理来源', 'Manage source')}</summary><div class="source-management-actions">
      <button class="button secondary" id="source-config" ${actionsLocked ? 'disabled' : ''}>${icon('settings')}${t('detail.config')}</button>
      ${polling && applications.enabled('accounts') ? `<button class="button secondary" id="source-login" ${actionsLocked ? 'disabled' : ''}>${icon('key')}${t('auth.connection')} · ${source.auth?.connectionId ? trReasoning('已关联', 'Linked') : t('auth.unbound')}</button><button class="button secondary" id="manage-secrets" ${actionsLocked ? 'disabled' : ''}>${icon('key')}${t('detail.credentials')}</button><label class="proxy-toggle" title="${t('detail.proxyTitle')}"><input type="checkbox" id="use-proxy" ${source.useProxy ? 'checked' : ''} ${actionsLocked ? 'disabled' : ''}/>${t('detail.proxyLabel')}</label>` : ''}
      <button class="button secondary destructive" id="delete-source" ${actionsLocked ? 'disabled' : ''}>${icon('trash')}${t('detail.delete')}</button>
    </div></details>
    ${source.lastRun?.error ? `<div class="run-error"><strong>${t('detail.lastErrorTitle')}</strong><span>${escape(failureText(source.lastRun.error))}</span>${/^(HTTP_STATUS_401|SOURCE_AUTH_REQUIRED|AUTH_CONNECTION_REQUIRED)(:|$)/.test(source.lastRun.error) && applications.enabled('accounts') && !source.auth?.connectionId ? `<p>${trReasoning('此来源尚未关联登录账号。重新登录不会更新来源单独保存的旧凭据。', 'This source has no linked account. Signing in again does not update its separate credentials.')}</p><button class="button secondary" data-bind-source>${t('auth.chooseConnection')}</button>` : ''}${source.consecutiveFailures > 0 ? `<p class="run-streak">${escape(t(source.persistentFailure ? 'detail.failureStreakPersistent' : 'detail.failureStreakObserved', { count: source.consecutiveFailures }))}</p>` : ''}<button id="show-error-log">${t('detail.viewLog')} ${icon('chevron')}</button></div>` : ''}`;
  if (markup !== renderedSourceDetail || source.id !== renderedSourceId) {
    const sameSource = source.id === renderedSourceId;
    const expanded =
      sameSource &&
      Boolean(
        detail.querySelector<HTMLDetailsElement>('.source-management')?.open,
      );
    const focused =
      sameSource && detail.contains(document.activeElement)
        ? (document.activeElement as HTMLElement).id
        : '';
    detail.innerHTML = markup;
    sourceActionsView.mount(detail.querySelector<HTMLElement>('[data-source-actions]')!, source, applications.sourceOperations());
    detail.querySelector<HTMLDetailsElement>('.source-management')!.open =
      expanded;
    if (focused)
      detail
        .querySelector<HTMLElement>('#' + CSS.escape(focused))
        ?.focus({ preventScroll: true });
    renderedSourceDetail = markup;
    renderedSourceId = source.id;
  }
  $('#item-count').hidden = source.itemCount === undefined;
  $('#item-count').textContent = source.itemCount === undefined ? '' : number(source.itemCount);
  sourceActionsView.update(source);
  $('#repair-count').textContent = number(state.repairs.length);
}

function renderArticleRow(item: StoredItem) {
  const display = translatedDocument(item);
  const title = display.title?.trim();
  const preview = itemPreview(display) || (title ? '' : t('content.details'));
  const label = 'article-' + encodeURIComponent(item.id);
  const author = display.author || display.extra?.publisher;
  const summaryOnly =
    !display.content && !display.contentHtml && display.summary;
  const hasLocalVideo = display.attachments?.some(({ contentType }) =>
    contentType?.startsWith('video/'),
  );
  const hasMetadata =
    author || summaryOnly || hasLocalVideo || display.translation;
  const date = item.publishedAt || item.firstSeenAt;
  const dateValue =
    item.publishedAt && item.extra?.datePrecision === 'day'
      ? item.publishedAt.slice(0, 10)
      : date;
  const dateText = item.publishedAt
    ? `<span class="sr-only">${t('article.publishedAt', { time: '' })}</span>${publicationTime(item, true)}`
    : t('item.collectedAt', { time: time(item.firstSeenAt, true) });
  return `<div class="article-entry">
    <div class="article-row">
      <div class="article-text">
        <button class="article-open" type="button" data-item="${escape(item.id)}" aria-labelledby="${escape(label)}-${title ? 'title' : 'preview'} ${hasMetadata ? `${escape(label)}-meta ` : ''}${escape(label)}-time"${title && preview ? ` aria-describedby="${escape(label)}-preview"` : ''}>
          ${title ? `<span class="article-title" id="${escape(label)}-title">${escape(title)}</span>` : `<span class="article-preview" id="${escape(label)}-preview">${escape(preview)}</span>`}
        </button>
        ${title && preview ? `<span class="article-preview" id="${escape(label)}-preview">${escape(preview)}</span>` : ''}
        ${
          hasMetadata
            ? `<span class="article-meta" id="${escape(label)}-meta">
          ${author ? `<span>${escape(author)}</span>` : ''}
          ${summaryOnly ? `<span>${t('item.summaryTag')}</span>` : ''}
          ${hasLocalVideo ? `<span class="translation-label">${t('item.localVideo')}</span>` : ''}
          ${display.translation ? `<span class="translation-label">${t('translation.translated')}</span>` : ''}
        </span>`
            : ''
        }
      </div>
      <span class="article-time" id="${escape(label)}-time"><time datetime="${escape(dateValue)}">${dateText}</time></span>
    </div>
    ${renderItemActions(item)}
  </div>`;
}
function renderDataFooter(html: string) {
  const footer = $('#data-footer');
  const focused = document.activeElement;
  const ownsFocus = focused instanceof HTMLElement && footer.contains(focused);
  const controlId = ownsFocus ? focused.id : '';
  mountContent(footer, html, `${state.selected}:${state.tab}:footer`);
  const range = footer.querySelector<HTMLElement>(':scope > span');
  if (range) {
    range.id = 'source-content-range';
    range.tabIndex = -1;
  }
  if (ownsFocus && !focused.isConnected && document.activeElement === document.body) {
    const control = controlId ? document.getElementById(controlId) : null;
    const available = control?.checkVisibility() &&
      !(control instanceof HTMLButtonElement && control.disabled);
    (available ? control : range ?? document.getElementById('retry-items'))
      ?.focus({ preventScroll: true });
  }
}
function renderData() {
  closeItemActions();
  const source = current();
  const unavailable =
    !source && workspaceLocation('sources')?.id === state.selected;
  $('#collection-view .tabs-row').hidden = unavailable;
  const isItems = state.tab === 'items';
  const isRuns = state.tab === 'runs';
  const isRepairs = state.tab === 'repairs';
  const isDeleted = state.tab === 'deleted' && Boolean(source);
  const deletedTab = $<HTMLButtonElement>('#tab-deleted');
  deletedTab.disabled = !source;
  deletedTab.classList.toggle('active', isDeleted);
  deletedTab.setAttribute('aria-selected', String(isDeleted));
  $('#tab-items').classList.toggle('active', isItems);
  $('#tab-runs').classList.toggle('active', isRuns);
  $('#tab-repairs').classList.toggle('active', isRepairs);
  $('#tab-items').setAttribute('aria-selected', String(isItems));
  $('#tab-runs').setAttribute('aria-selected', String(isRuns));
  $('#tab-repairs').setAttribute('aria-selected', String(isRepairs));
  for (const tab of document.querySelectorAll<HTMLButtonElement>(
    '.tabs-row [role="tab"]',
  )) {
    if(tab.dataset.appHistory){
      const active=tab.dataset.appHistory===state.tab;
      tab.disabled=!source;
      tab.classList.toggle('active',active);
      tab.setAttribute('aria-selected',String(active));
    }
    tab.tabIndex = tab.getAttribute('aria-selected') === 'true' ? 0 : -1;
    tab.setAttribute(
      'aria-controls',
      tab.id === 'tab-deleted' ? 'deleted-items-view' : 'data-content',
    );
  }
  $('#data-content').setAttribute('aria-labelledby', 'tab-' + state.tab);
  filterInput.closest('label')!.hidden = !isItems || unavailable;
  $('#data-content').hidden = isDeleted || unavailable;
  $('#data-footer').hidden = isDeleted || unavailable;
  $('#deleted-items-view').hidden = !isDeleted || unavailable;
  if (unavailable) return;
  if(source && state.tab.startsWith('biz_')){
    $('#data-footer').hidden=true;
    histories.renderSource($('#data-content'),state.tab,source.id);
    return;
  }
  if (isDeleted && source) {
    showDeletedItems(source.id);
    return;
  }
  deletedRecordsRequest?.controller.abort();
  deletedRecordsRequest = undefined;
  if (
    state.loading &&
    !state.items.length &&
    !state.runs.length &&
    !state.repairs.length
  ) {
    $('#data-content').innerHTML =
      '<div class="skeleton-list"><div></div><div></div><div></div></div>';
    renderDataFooter('');
    return;
  }
  if (!source) {
    $('#data-content').innerHTML =
      `<div class="empty">${icon('layers')}<strong>${t('data.emptyTitle')}</strong><p>${t('data.emptyHint')}</p></div>`;
    renderDataFooter('');
    return;
  }
  if (isItems) {
    if (state.itemsUnavailable && !state.items.length) {
      $('#data-content').innerHTML =
        `<div class="empty"><strong>${t('data.itemsUnavailable')}</strong><button id="retry-items" type="button" class="button secondary" ${state.loading ? 'disabled' : ''}>${t(state.loading ? 'data.loading' : 'data.retry')}</button></div>`;
      renderDataFooter('');
      return;
    }
    const query = state.filter.toLowerCase();
    const entries = state.items.filter((item) =>
      [
        item.title,
        item.author,
        item.summary,
        item.content,
        item.translation?.title,
        item.translation?.summary,
        item.translation?.content,
      ]
        .join(' ')
        .toLowerCase()
        .includes(query),
    );
    const chat = source.contentKind === 'message';
    const loadMore =
      (source.itemCount === undefined ? state.itemsMayHaveMore : state.items.length < source.itemCount)
        ? `<button class="text-button" id="load-more" ${state.loading ? 'disabled' : ''}>${state.loading ? t('data.loading') : t(chat ? 'content.loadEarlier' : 'data.loadMore')} ${icon('chevron')}</button>`
        : '';
    const useContentFeed =
      source.contentKind === 'message' ||
      source.contentKind === 'record' ||
      entries.some(
        (item) => item.contentKind && item.contentKind !== 'document',
      );
    const contentHtml = entries.length
      ? useContentFeed
        ? renderContentItems(
            entries,
            source.contentKind,
            chat && loadMore
              ? `<div class="message-history">${loadMore}</div>`
              : '',
            renderItemActions,
          )
        : `<div class="list-caption"><span>${t('list.contentCaption')}</span><span>${t('list.timeCaption')}</span></div><div class="article-list">${entries
            .map(renderArticleRow)
            .join('')}</div>`
      : `<div class="empty">${icon('file')}<strong>${state.filter ? t('results.noneFiltered') : t('results.none')}</strong><p>${state.filter ? t('results.noneFilteredHint') : t('results.noneHint')}</p></div>`;
    mountContent(
      $('#data-content'),
      contentHtml,
      `${source.id}:${source.contentKind}:${state.filter}`,
    );
    renderDataFooter(
      `<span>${source.itemCount === undefined ? t('data.loadedCount', { loaded: number(state.items.length) }) : t('data.loadedOf', { loaded: number(state.items.length), total: number(source.itemCount) })}${state.filter ? t('data.matched', { count: entries.length }) : ''}</span>${loadMore ? (chat && entries.length ? '' : loadMore) : `<span class="subtle">${t('data.allShown')}</span>`}`,
    );
  } else if (isRuns) {
    const dataContent = $('#data-content');
    const openDetails = captureOpenDetails(dataContent);
    const focusedKey = dataContent.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).closest<HTMLDetailsElement>(
          'details[data-key]',
        )?.dataset.key
      : undefined;
    const logScroll = new Map(
      [
        ...dataContent.querySelectorAll<HTMLDetailsElement>(
          'details[data-key]',
        ),
      ].map((detail) => [
        detail.dataset.key,
        detail.querySelector('pre')?.scrollTop ?? 0,
      ]),
    );
    const runsHtml = state.runs.length
      ? `<div class="runs-table"><div class="run-row table-head"><span>${t('runs.ranAt')}</span><span>${t('runs.result')}</span><span>${t('runs.items')}</span><span>${t('runs.duration')}</span></div>${state.runs.map((run) => `<div class="run-entry" data-collection-run="${escape(run.id)}"><div class="run-row"><span>${time(run.startedAt)}</span><span class="badge ${run.status === 'succeeded' ? 'green' : run.status === 'running' ? 'teal' : 'red'}">${run.status === 'succeeded' ? icon('check') : ''}${statusNames[run.status]}</span><strong>${t('runs.fetched', { count: run.itemCount })}</strong><span>${escape(collectionRunDuration(run))}</span></div>${run.error ? `<p class="run-failure">${escape(failureText(run.error))}</p>` : ''}${run.logs ? `<details class="run-details" data-key="run-${escape(run.id)}"><summary>${t('runs.details')}</summary><pre class="run-log">${escape(run.logs)}</pre></details>` : ''}</div>`).join('')}</div>`
      : `<div class="empty">${icon('activity')}<strong>${t('runs.emptyTitle')}</strong><p>${t('runs.emptyHint')}</p></div>`;
    mountContent(dataContent, runsHtml, `${source.id}:runs`);
    restoreOpenDetails(dataContent, openDetails);
    for (const detail of dataContent.querySelectorAll<HTMLDetailsElement>(
      'details[data-key]',
    )) {
      const log = detail.querySelector('pre');
      if (log) log.scrollTop = logScroll.get(detail.dataset.key) ?? 0;
      if (detail.dataset.key === focusedKey)
        detail.querySelector('summary')?.focus({ preventScroll: true });
    }
    renderDataFooter(`<span>${t('runs.recentCount', { count: state.runs.length })}</span><span class="subtle">${t('runs.footerNote')}</span>`);
  } else {
    const dataContent = $('#data-content');
    const openDetails = captureOpenDetails(dataContent);
    dataContent.innerHTML = state.repairs.length
      ? `<div class="repair-list">${state.repairs.map((repair, index) => renderSourceRepair(repair, index === 0 ? source.lastRun : null)).join('')}</div>`
      : `<div class="empty">${icon('activity')}<strong>${t('repairs.emptyTitle')}</strong><p>${t('repairs.emptyHint')}</p>${source.lastRun?.error ? `<p class="subtle">${escape(t('repairs.current', { reason: failureText(source.lastRun.error) }))}</p>` : ''}<p class="subtle">${t('repairs.policyHint')}</p></div>`;
    restoreOpenDetails(dataContent, openDetails);
    renderDataFooter(state.repairsMayHaveMore
      ? `<span>${t('data.loadedCount',{loaded:number(state.repairs.length)})}</span><button class="text-button" id="load-more-repairs">${t('data.loadMore')}</button>`
      : `<span>${t('repairs.count', { count: state.repairs.length })}</span><span class="subtle">${t('repairs.footerNote')}</span>`);
  }
}
function renderSettings() {
  syncLanguageControls();
  const proxy = proxyState.proxy;
  $('#proxy-status').textContent = proxyState.loading
    ? t('status.reading')
    : proxy?.configured
      ? proxy.source === 'environment'
        ? t('proxy.env')
        : t('proxy.db')
      : t('proxy.unconfigured');
  const input = $<HTMLInputElement>('#proxy-input');
  if (document.activeElement !== input && !input.dataset.edited) {
    input.value = proxy?.url && !proxy.hasCredentials ? proxy.url : '';
    input.placeholder = proxy?.hasCredentials
      ? t('proxy.savedPlaceholder')
      : t('proxy.enterPlaceholder');
  }
  $('#proxy-note').innerHTML = proxyState.error
    ? `<span class="settings-error">${escape(proxyState.error)}</span><button type="button" class="button secondary" data-reload-settings>${t('auth.retry')}</button>`
    : !proxy
      ? `<span class="subtle">${t('proxy.reading')}</span>`
      : proxy.configured
        ? `<span>${t('proxy.current', { url: escape(proxy.url ?? '') })}${proxy.hasCredentials ? t('proxy.credKept') : ''}</span><span class="subtle">${proxy.source === 'environment' ? t('proxy.envNote') : t('proxy.overwriteNote')}</span>`
        : `<span>${t('proxy.noneNote')}</span>`;
  renderLlm();
}
function editedLlmProfile() {
  return llmState.settings?.profiles.find(
    (profile) => profile.id === llmState.editId,
  );
}

function llmProfileName(profile: LlmProfile) {
  return profile.name || profile.endpoint || t('llm.incompleteModel');
}

function renderLlmLibrary() {
  const settings = llmState.settings;
  const editing = llmState.editId !== undefined;
  $('#llm-library').hidden = editing;
  const editor = $<HTMLFormElement>('#llm-form');
  editor.hidden = !editing;
  editor.inert = llmState.saving;
  const add = $<HTMLButtonElement>('#llm-add');
  add.hidden = editing;
  add.disabled = !settings || llmState.saving;
  $('#llm-note').hidden = !llmState.error;
  $('#llm-note').textContent = llmState.error;
  $('#llm-retry').hidden = !llmState.error;
  const feedback = $('#llm-feedback');
  feedback.hidden = !llmState.feedback;
  feedback.textContent = llmState.feedback;
  if (!$('#settings-page').hidden && !$('#settings-llm').hidden)
    renderModelRouting(settings);
  const profiles = settings?.profiles ?? [];
  const active = profiles.find(
    (profile) => profile.id === settings?.activeProfileId,
  );
  const sorted = active
    ? [active, ...profiles.filter((profile) => profile !== active)]
    : profiles;
  const disabled = llmState.saving ? 'disabled' : '';
  const markup = !settings
    ? llmState.loading
      ? `<p class="subtle llm-library-state">${t('status.reading')}</p>`
      : ''
    : !sorted.length
      ? `<div class="llm-library-empty"><span class="llm-profile-symbol">${icon('chat')}</span><div><strong>${t('llm.modelEmpty')}</strong><p class="settings-hint">${t('llm.emptyHint')}</p></div></div>`
      : `<ul class="llm-profile-list" role="list">${sorted
          .map((profile) => {
            const configured = Boolean(profile.endpoint);
            const selected = profile === active && configured;
            const id = escape(profile.id);
            const name = escape(llmProfileName(profile));
            return `<li class="llm-profile${selected ? ' llm-profile-active' : ''}" data-profile="${id}">
            <span class="llm-profile-symbol" aria-hidden="true">${icon(selected ? 'check' : 'chat')}</span>
            <div class="llm-profile-details">
              <div class="llm-profile-heading"><strong title="${name}">${name}</strong>${selected ? `<span class="badge green">${t('llm.current')}</span>` : configured ? '' : `<span class="badge neutral">${t('llm.incomplete')}</span>`}</div>
              
              <div class="llm-profile-meta">
                ${profile.endpoint ? `<span title="${escape(profile.endpoint)}">${escape(profile.endpoint)}</span>` : ''}
                <span>${profile.protocol === 'responses' ? 'Responses' : 'Chat Completions'}${profile.adapterKey ? ` · ${escape(profile.adapterKey)}` : profile.adapterKey===undefined&&settings?.defaultAdapters?.[profile.protocol??'chat-completions']?` · ${escape(settings.defaultAdapters[profile.protocol??'chat-completions'])}`:''}${profile.useProxy ? ` · ${t('llm.proxyOn')}` : ''}</span>
              </div>
            </div>
            <div class="llm-profile-actions">

              <button class="button secondary" type="button" data-llm-edit="${id}" aria-label="${escape(t('llm.editNamed', { name: llmProfileName(profile) }))}" ${disabled}>${t('llm.edit')}</button>
            </div>
          </li>`;
          })
          .join('')}</ul>`;
  if (markup !== renderedLlmLibrary) {
    $('#llm-profiles').innerHTML = markup;
    renderedLlmLibrary = markup;
  }
}

let renderedRouting = '';
let routingDirty = false;
for (const type of ['input', 'change'])
  $('#llm-routing-form').addEventListener(type, () => {
    routingDirty = true;
    $('[data-routing-dirty]').textContent = trReasoning(
      '有未保存的修改',
      'Unsaved changes',
    );
  });
document
  .querySelectorAll<HTMLButtonElement>('[data-reasoning-reset]')
  .forEach((button) =>
    button.addEventListener('click', () => {
      const select = $<HTMLSelectElement>(
        `#llm-${button.dataset.reasoningReset}-reasoning`,
      );
      select.value = 'auto';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }),
  );
for (const role of ['general', 'advanced', 'decision']) {
  for (const field of [`#llm-${role}-model`, `#llm-${role}-reasoning`])
    $(field).addEventListener('change', () => {
      $(`#llm-${role}-status`).hidden = false;
      $(`#llm-${role}-status`).textContent = trReasoning(
        '配置已修改，可重新验证',
        'Configuration changed; verify again',
      );
    });
}
const modelPickers = Object.fromEntries(
  (['general', 'advanced', 'decision'] as const).map((role) => [
    role,
    mountModelPicker($<HTMLInputElement>(`#llm-${role}-model`)),
  ]),
);
const routingCatalogRequests = { general: 0, advanced: 0, decision: 0 };
async function loadRoutingModels(role: 'general' | 'advanced' | 'decision') {
  const select = $<HTMLSelectElement>(
    role === 'general' ? '#llm-general' : `#llm-routing-${role}`,
  );
  const profileId = select.value;
  const sequence = ++routingCatalogRequests[role];
  const picker = modelPickers[role]!;
  const status = $(`[data-catalog-status="${role}"]`);
  status.textContent = profileId
    ? t('llm.catalogLoading')
    : role === 'decision'
      ? trReasoning('未配置决策模型', 'Decision model is not configured')
      : trReasoning(
          '与日常模型共用模型和推理设置',
          'Uses everyday model and reasoning settings',
        );
  picker.close();
  picker.setCatalog([], profileId ? 'loading' : 'ready');
  if (!profileId) return;
  try {
    const result = await api<{ models: string[] }>(
      '/settings/llm/models',
      'POST',
      { profileId },
    );
    if (sequence !== routingCatalogRequests[role] || select.value !== profileId)
      return;
    status.textContent = result.models.length
      ? t('llm.catalogCount', { count: result.models.length })
      : t('llm.catalogManual');
    picker.setCatalog(result.models, 'ready');
  } catch {
    if (
      sequence === routingCatalogRequests[role] &&
      select.value === profileId
    ) {
      status.textContent = t('llm.routingCatalogManual');
      picker.setCatalog([], 'error');
    }
  }
}
function resetRoutingModel(
  role: 'general' | 'advanced' | 'decision',
  override?: string,
) {
  const id = $<HTMLSelectElement>(
    role === 'general' ? '#llm-general' : `#llm-routing-${role}`,
  ).value;
  const profile = llmState.settings?.profiles.find(
    (profile) => profile.id === id,
  );
  const input = $<HTMLInputElement>(`#llm-${role}-model`);
  input.value = override ?? profile?.model ?? '';
  input.disabled = !id || llmState.saving;
  input.required = Boolean(id);
  $(`#llm-${role}-status`).hidden = true;
  syncAssignmentState(role);
  void loadRoutingModels(role);
}
function syncAssignmentState(role: 'general' | 'advanced' | 'decision') {
  const id = $<HTMLSelectElement>(
    role === 'general' ? '#llm-general' : `#llm-routing-${role}`,
  ).value;
  const section = $(`#llm-${role}-model`).closest<HTMLElement>(
    '.llm-assignment',
  )!;
  const inherited = role === 'advanced' && !id;
  section.querySelector<HTMLElement>('.llm-model-picker')!.hidden = inherited;
  section.querySelector<HTMLElement>('.llm-reasoning-field')!.hidden =
    inherited;
  section.querySelector<HTMLButtonElement>('[data-test-role]')!.hidden =
    inherited;
  const refresh = section.querySelector<HTMLButtonElement>(
    '[data-refresh-role]',
  )!;
  refresh.hidden = inherited;
  refresh.disabled = !id || llmState.saving;
}
$('#llm-general').addEventListener('change', () =>
  resetRoutingModel('general'),
);
$('#llm-routing-advanced').addEventListener('change', () =>
  resetRoutingModel('advanced'),
);
$('#llm-routing-decision').addEventListener('change', () =>
  resetRoutingModel('decision'),
);

function routingOptions(selection: string, includePurposes = false) {
  const option = (value: string, label: string) =>
    `<option value="${escape(value)}" ${selection === value ? 'selected' : ''}>${escape(label)}</option>`;
  return (
    (includePurposes
      ? option('general', t('llm.general')) +
        option('advanced', t('llm.advancedModel')) +
        (llmState.settings?.routing?.decisionProfileId
          ? option('decision', trReasoning('决策模型', 'Decision model'))
          : '')
      : '') +
    (llmState.settings?.profiles ?? [])
      .filter((profile) => profile.endpoint)
      .map((profile) => option(profile.id, llmProfileName(profile)))
      .join('')
  );
}
type RuleTask = {
  id: string;
  name: string;
  description?: string;
  topic?: { id: string; name: string };
  scope?: 'platform' | 'other' | 'example';
};
let ruleTasks: RuleTask[] = [];
let ruleTaskLoad: Promise<void> | undefined;
const ruleFunctions = () => [
  { usage: 'chat', name: t('llm.targetChat') },
  { usage: 'research', name: t('llm.targetResearch') },
  { usage: 'repair', name: t('llm.targetRepair') },
  { usage: 'task', name: t('llm.targetAllTasks') },
];
function updateRuleEmpty() {
  $('#llm-rules-empty').hidden = Boolean(
    $('#llm-routing-rules').children.length,
  );
}
function describeRule(row: HTMLElement) {
  const target = row.querySelector<HTMLSelectElement>('.rule-target')!;
  const step = row.querySelector<HTMLSelectElement>('.rule-step')!;
  const model = row.querySelector<HTMLSelectElement>('.rule-model')!;
  const task = ruleTasks.find((task) => `task:${task.id}` === target.value);
  const purpose = row.querySelector<HTMLElement>('[data-rule-purpose]')!;
  purpose.textContent = task?.description ?? '';
  purpose.hidden = !purpose.textContent;
  row.querySelector('[data-rule-summary]')!.textContent = target.value
    ? `${target.selectedOptions[0]?.textContent}${step.value ? ' / ' + step.selectedOptions[0]?.textContent : ''} → ${model.selectedOptions[0]?.textContent}`
    : t('llm.ruleChooseHint');
}
function fillRuleTargets(row: HTMLElement) {
  const field = row.querySelector<HTMLSelectElement>('.rule-target')!;
  const saved = field.value || row.dataset.usage || '';
  const match = /^task:([^:]+)(?::node:(.+))?$/.exec(saved);
  const current = match ? `task:${match[1]}` : saved;
  const option = (value: string, name: string) =>
    `<option value="${escape(value)}">${escape(name)}</option>`;
  field.innerHTML =
    option('', t('llm.chooseTask')) +
    `<optgroup label="${t('llm.commonFunctions')}">${ruleFunctions()
      .map((item) => option(item.usage, item.name))
      .join('')}</optgroup>` +
    [
      ...new Set(
        ruleTasks.map((task) =>
          task.scope === 'platform'
            ? 'platform'
            : task.scope === 'example'
              ? 'example'
              : (task.topic?.id ?? 'other'),
        ),
      ),
    ]
      .map((group) => {
        const tasks = ruleTasks.filter(
          (task) =>
            (task.scope === 'platform'
              ? 'platform'
              : task.scope === 'example'
                ? 'example'
                : (task.topic?.id ?? 'other')) === group,
        );
        const label =
          group === 'platform'
            ? t('llm.platformWorkflows')
            : group === 'other'
              ? t('llm.otherWorkflows')
              : group === 'example'
                ? t('llm.exampleWorkflows')
                : t('llm.topicWorkflows', { name: tasks[0].topic!.name });
        return `<optgroup label="${escape(label)}">${tasks.map((task) => option(`task:${task.id}`, task.name)).join('')}</optgroup>`;
      })
      .join('');
  if (current && ![...field.options].some((item) => item.value === current))
    field.add(
      new Option(
        match ? t('llm.unavailableTask') : t('llm.aiManagedUsage'),
        current,
      ),
    );
  field.value = current;
  describeRule(row);
}
async function loadRuleTasks(force = false) {
  if (ruleTaskLoad && !force) return ruleTaskLoad;
  $('#llm-rule-load-error').hidden = true;
  $('#llm-rule-retry').hidden = true;
  ruleTaskLoad = (async () => {
    try {
      const result = await api<{ items: RuleTask[] }>('/tasks');
      if (!Array.isArray(result.items)) throw new Error('Invalid task list');
      ruleTasks = [
        ...new Map(result.items.map((task) => [task.id, task])).values(),
      ];
      for (const row of document.querySelectorAll<HTMLElement>(
        '.llm-routing-rule',
      ))
        fillRuleTargets(row);
    } catch {
      $('#llm-rule-load-error').textContent = t('llm.ruleLoadFailed');
      $('#llm-rule-load-error').hidden = false;
      $('#llm-rule-retry').hidden = false;
      ruleTaskLoad = undefined;
    }
  })();
  return ruleTaskLoad;
}
async function fillRuleSteps(row: HTMLElement, savedStep = '') {
  const target = row.querySelector<HTMLSelectElement>('.rule-target')!;
  const field = row.querySelector<HTMLSelectElement>('.rule-step')!;
  field.disabled = true;
  const usage = target.value;
  const taskId = usage.startsWith('task:') ? usage.slice(5) : '';
  field.replaceChildren(new Option(t('llm.wholeTask'), ''));
  row.querySelector<HTMLElement>('.rule-step-field')!.hidden = !taskId;
  if (!taskId) {
    describeRule(row);
    return;
  }
  if (savedStep) {
    field.add(new Option(t('llm.savedStep'), savedStep));
    field.value = savedStep;
  }
  try {
    const result = await api<{
      task: { definition: { nodes: Array<{ id: string; name: string }> } };
    }>(`/tasks/${encodeURIComponent(taskId)}`);
    if (!row.isConnected || target.value !== usage) return;
    const selected = field.value;
    field.replaceChildren(new Option(t('llm.wholeTask'), ''));
    for (const node of result.task.definition.nodes)
      field.add(new Option(node.name, node.id));
    if (
      selected &&
      ![...field.options].some((option) => option.value === selected)
    )
      field.add(new Option(t('llm.unavailableStep'), selected));
    field.value = selected;
  } catch {
    if (row.isConnected && target.value === usage)
      row.querySelector('[data-rule-summary]')!.textContent =
        t('llm.stepLoadFailed');
    return;
  }
  describeRule(row);
}
function appendRoutingRule(usage = '', selection = '') {
  const row = document.createElement('div');
  row.className = 'llm-routing-rule';
  row.dataset.usage = usage;
  const selectedProfile = llmState.settings?.profiles.find(
    (profile) => profile.id === selection,
  );
  row.innerHTML = `<div class="rule-fields"><label>${t('llm.ruleTask')}<select class="rule-target" required aria-label="${t('llm.ruleTask')}"></select></label><label class="rule-step-field" hidden>${t('llm.ruleStep')}<select class="rule-step" aria-label="${t('llm.ruleStep')}"></select></label><label>${t('llm.ruleModel')}<select class="rule-model" aria-label="${t('llm.ruleModel')}"><option value="">${t('llm.autoAssignment')}</option><option value="general">${t('llm.general')}</option><option value="advanced">${t('llm.advancedModel')}</option>${llmState.settings?.routing?.decisionProfileId ? '<option value="decision">' + trReasoning('决策模型', 'Decision model') + '</option>' : ''}${selection && selection !== 'general' && selection !== 'advanced' && selection !== 'decision' ? `<option value="${escape(selection)}">${escape(selectedProfile ? llmProfileName(selectedProfile) + (selectedProfile.model ? ' · ' + selectedProfile.model : '') : t('llm.savedModel'))}</option>` : ''}</select></label></div><p data-rule-purpose class="settings-hint" hidden></p><div class="rule-footer"><p data-rule-summary class="settings-hint"></p><button class="text-button" type="button">${t('llm.removeRule')}</button></div>`;
  $('#llm-routing-rules').append(row);
  row.querySelector<HTMLSelectElement>('.rule-model')!.value = selection;
  fillRuleTargets(row);
  row.querySelector<HTMLSelectElement>('.rule-target')!.disabled = true;
  const match = /^task:([^:]+):node:(.+)$/.exec(usage);
  if (usage.startsWith('task:')) void fillRuleSteps(row, match?.[2] ?? '');
  const target = row.querySelector<HTMLSelectElement>('.rule-target')!;
  const step = row.querySelector<HTMLSelectElement>('.rule-step')!;
  target.addEventListener('change', () => {
    row.dataset.usage = target.value;
    void fillRuleSteps(row);
  });
  step.addEventListener('change', () => {
    row.dataset.usage = step.value
      ? `${target.value}:node:${step.value}`
      : target.value;
    describeRule(row);
  });
  row
    .querySelector('.rule-model')!
    .addEventListener('change', () => describeRule(row));
  row.querySelector('button')!.addEventListener('click', () => {
    routingDirty = true;
    row.remove();
    updateRuleEmpty();
  });
  updateRuleEmpty();
}
$('#llm-rules-details').addEventListener('toggle', () => {
  if ($<HTMLDetailsElement>('#llm-rules-details').open) void loadRuleTasks();
});
$('#llm-rule-retry').addEventListener('click', () => void loadRuleTasks(true));
function renderModelRouting(settings: LlmSettings | null | undefined) {
  const form = $<HTMLFormElement>('#llm-routing-form');
  form.hidden = !settings?.profiles.some((profile) => profile.endpoint);
  if (!settings) return;
  const signature = JSON.stringify([
    settings.activeProfileId,
    settings.routing,
    settings.profiles,
  ]);
  if (signature !== renderedRouting) {
    const draft = routingDirty
      ? {
          decision: $<HTMLSelectElement>('#llm-routing-decision').value,
          decisionModel: $<HTMLInputElement>('#llm-decision-model').value,
          reasoning: ['general', 'advanced', 'decision'].map(
            (role) => $<HTMLSelectElement>(`#llm-${role}-reasoning`).value,
          ),
          general: $<HTMLSelectElement>('#llm-general').value,
          advanced: $<HTMLSelectElement>('#llm-routing-advanced').value,
          generalModel: $<HTMLInputElement>('#llm-general-model').value,
          advancedModel: $<HTMLInputElement>('#llm-advanced-model').value,
        }
      : null;
    renderedRouting = signature;
    $('#llm-general').innerHTML = routingOptions(
      settings.activeProfileId ?? '',
    );
    $('#llm-routing-advanced').innerHTML =
      `<option value="">${t('llm.followGeneral')}</option>` +
      routingOptions(settings.routing?.advancedProfileId ?? '');
    $('#llm-routing-decision').innerHTML =
      `<option value="">${trReasoning('不配置', 'Not configured')}</option>` +
      routingOptions(settings.routing?.decisionProfileId ?? '');
    resetRoutingModel('decision', settings.routing?.decisionModel);
    for (const role of ['general', 'advanced', 'decision'] as const)
      $<HTMLSelectElement>(`#llm-${role}-reasoning`).value =
        ({ minimal: 'low', max: 'xhigh' } as Record<string, string>)[
          settings.routing?.[`${role}Reasoning`] ?? ''
        ] ??
        settings.routing?.[`${role}Reasoning`] ??
        'auto';
    if (!routingDirty)
      $<HTMLDetailsElement>('#llm-decision-details').open = Boolean(
        settings.routing?.decisionProfileId,
      );
    $('[data-decision-summary]').textContent = settings.routing
      ?.decisionProfileId
      ? trReasoning('已启用', 'Configured')
      : trReasoning('未启用 · 点击配置', 'Not configured · Set up');
    $('#llm-routing-catalog-note').textContent = '';
    resetRoutingModel('general', settings.routing?.generalModel);
    resetRoutingModel('advanced', settings.routing?.advancedModel);
    if (
      draft &&
      settings.profiles.some((profile) => profile.id === draft.general)
    ) {
      $<HTMLSelectElement>('#llm-general').value = draft.general;
      $<HTMLSelectElement>('#llm-routing-advanced').value = draft.advanced;
      $<HTMLSelectElement>('#llm-routing-decision').value = draft.decision;
      $<HTMLInputElement>('#llm-decision-model').value = draft.decisionModel;
      ['general', 'advanced', 'decision'].forEach((role, i) => {
        $<HTMLSelectElement>(`#llm-${role}-reasoning`).value =
          draft.reasoning[i]!;
      });
      resetRoutingModel('general', draft.generalModel);
      resetRoutingModel('advanced', draft.advancedModel);
    }
    if (!routingDirty) {
      $('#llm-routing-rules').replaceChildren();
      for (const rule of settings.routing?.rules ?? [])
        appendRoutingRule(rule.usage, rule.selection);
      updateRuleEmpty();
    }
  }
  form
    .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
      'input,select,button',
    )
    .forEach(
      (input) =>
        (input.disabled =
          llmState.saving ||
          input.dataset.testing === '1' ||
          input.classList.contains('rule-target') ||
          input.classList.contains('rule-step') ||
          (input.id === 'llm-decision-model' &&
            !$<HTMLSelectElement>('#llm-routing-decision').value)),
    );
  $<HTMLInputElement>('#llm-advanced-model').disabled =
    llmState.saving || !$<HTMLSelectElement>('#llm-routing-advanced').value;
  for (const role of ['general', 'advanced', 'decision'] as const)
    syncAssignmentState(role);
}
document
  .querySelectorAll<HTMLButtonElement>('[data-test-role]')
  .forEach((button) =>
    button.addEventListener('click', async () => {
      if (button.dataset.testing === '1') return;
      const role = button.dataset.testRole as
        'general' | 'advanced' | 'decision';
      const select = $<HTMLSelectElement>(
        role === 'general' ? '#llm-general' : `#llm-routing-${role}`,
      );
      const input = $<HTMLInputElement>(`#llm-${role}-model`);
      const profileId = select.value,
        model = input.value.trim();
      const requestedReasoning = $<HTMLSelectElement>(
        `#llm-${role}-reasoning`,
      ).value;
      const status = $(`#llm-${role}-status`);
      status.hidden = false;
      if (!profileId || !model) {
        status.textContent = t('llm.selectBeforeTest');
        input.focus();
        return;
      }
      button.dataset.testing = '1';
      button.disabled = true;
      status.textContent = t('llm.testing');
      try {
        const result = await api<{ latencyMs: number; model: string }>(
          '/settings/llm/test',
          'POST',
          {
            profileId,
            model,
            ...(requestedReasoning !== 'auto'
              ? { reasoningEffort: requestedReasoning }
              : {}),
            mode: 'tools',
          },
        );
        if (
          select.value === profileId &&
          input.value.trim() === model &&
          $<HTMLSelectElement>(`#llm-${role}-reasoning`).value ===
            requestedReasoning
        )
          status.textContent = t('llm.testToolsSuccess', {
            model: result.model,
            latency: result.latencyMs,
          });
      } catch (error) {
        if (
          select.value === profileId &&
          input.value.trim() === model &&
          $<HTMLSelectElement>(`#llm-${role}-reasoning`).value ===
            requestedReasoning
        ) {
          status.textContent =
            (error instanceof Error ? error.message : t('toast.testFailed')) +
            ($<HTMLSelectElement>(`#llm-${role}-reasoning`).value !== 'auto'
              ? trReasoning(
                  '；若当前模型或渠道不支持此强度，可清除推理设置后重试。',
                  '; if this effort is unsupported, clear the reasoning setting and retry.',
                )
              : '');
        }
      } finally {
        delete button.dataset.testing;
        button.disabled = llmState.saving;
      }
    }),
  );
document
  .querySelectorAll<HTMLButtonElement>('[data-refresh-role]')
  .forEach((button) =>
    button.addEventListener(
      'click',
      () =>
        void loadRoutingModels(
          button.dataset.refreshRole as 'general' | 'advanced' | 'decision',
        ),
    ),
  );

$('#llm-routing-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const rules = [...document.querySelectorAll<HTMLElement>('.llm-routing-rule')]
    .map((row) => ({
      usage: row.dataset.usage ?? '',
      selection: row.querySelector<HTMLSelectElement>('.rule-model')!.value,
    }))
    .filter((rule) => rule.selection);
  if (new Set(rules.map((rule) => rule.usage)).size !== rules.length) {
    llmState.error = t('llm.duplicateRule');
    renderLlm();
    return;
  }
  const routing: LlmRouting = {
    ...($<HTMLSelectElement>('#llm-routing-decision').value
      ? {
          decisionProfileId: $<HTMLSelectElement>('#llm-routing-decision')
            .value,
        }
      : {}),
    ...Object.fromEntries(
      ['general', 'advanced', 'decision']
        .filter(
          (role) =>
            $<HTMLSelectElement>(`#llm-${role}-reasoning`).value !== 'auto',
        )
        .map((role) => [
          `${role}Reasoning`,
          $<HTMLSelectElement>(`#llm-${role}-reasoning`).value,
        ]),
    ),
    advancedProfileId:
      $<HTMLSelectElement>('#llm-routing-advanced').value || null,
    rules,
  };
  const general = $<HTMLSelectElement>('#llm-general').value;
  const generalModel = $<HTMLInputElement>('#llm-general-model').value.trim();
  const advancedModel = $<HTMLInputElement>('#llm-advanced-model').value.trim();
  const profiles = llmState.settings?.profiles ?? [];
  const decisionModel = $<HTMLInputElement>('#llm-decision-model').value.trim();
  if (routing.decisionProfileId && decisionModel)
    routing.decisionModel = decisionModel;
  if (
    generalModel &&
    generalModel !== profiles.find((profile) => profile.id === general)?.model
  )
    routing.generalModel = generalModel;
  if (
    routing.advancedProfileId &&
    advancedModel &&
    advancedModel !==
      profiles.find((profile) => profile.id === routing.advancedProfileId)
        ?.model
  )
    routing.advancedModel = advancedModel;
  try {
    // Save the assignment document atomically with its everyday selection.
    await writeLlmSettings(
      { action: 'routing', routing, generalProfileId: general },
      'profiles',
    );
    routingDirty = false;
    $('[data-routing-dirty]').textContent = trReasoning('已保存', 'Saved');
    renderedRouting = '';
    llmState.feedback = t('llm.routingSaved');
  } catch (error) {
    llmState.error =
      error instanceof Error ? error.message : t('toast.llmSaveFailed');
  }
  renderLlm();
});

let renderedLlmLibrary = '';

function renderLlm() {
  const settings = llmState.settings;
  renderLlmLibrary();
  const background = $<HTMLButtonElement>('#background-model-toggle');
  const allowed = settings?.backgroundEnabled ?? settings?.enabled ?? false;
  background.textContent = allowed ? trReasoning('关闭应用模型调用','Disable model access for apps')
    : trReasoning('允许应用调用模型','Allow apps to use models');
  background.disabled = !settings || llmState.saving;
  for (const [selector, checked] of [
    ['#llm-enabled', settings?.enabled],
    ['#llm-auto-repair', settings?.autoRepair],
  ] as const) {
    const field = $<HTMLInputElement>(selector);
    if (!field.dataset.edited) field.checked = Boolean(checked);
  }
  const retentionDays = $<HTMLInputElement>('#repair-retention-days');
  if (!retentionDays.dataset.edited)
    retentionDays.value = String(settings?.repairRetentionDays ?? 30);
  $<HTMLButtonElement>('#repair-form button[type="submit"]').disabled =
    !settings || llmState.saving;
  if (llmState.editId === undefined) return;

  const profile = editedLlmProfile();
  const name = $<HTMLInputElement>('#llm-name');
  $('#llm-editor-title').textContent = t(
    llmState.editId === null ? 'llm.add' : 'llm.editModel',
  );
  if (document.activeElement !== name && !name.dataset.edited)
    name.value = profile?.name ?? '';
  const endpoint = $<HTMLInputElement>('#llm-endpoint');
  const key = $<HTMLInputElement>('#llm-key');
  if (document.activeElement !== endpoint && !endpoint.dataset.edited)
    endpoint.value = profile?.endpoint ?? '';
  const timeout = $<HTMLInputElement>('#llm-timeout');
  const protocol = $<HTMLSelectElement>('#llm-protocol');
  if (!protocol.dataset.edited)
    protocol.value = profile?.protocol ?? 'chat-completions';
  const adapter = $<HTMLSelectElement>('#llm-adapter');
  const inherited =
    settings?.defaultAdapters?.[
      protocol.value as 'chat-completions' | 'responses'
    ];
  const selected = adapter.dataset.edited
    ? adapter.value
    : profile?.adapterKey === undefined
      ? '@default'
      : (profile.adapterKey ?? '');
  const choices = settings?.adapters ?? [];
  const missing =
    selected &&
    selected !== '@default' &&
    !choices.some((entry) => entry.key === selected);
  const markup = [
    `<option value="@default">${escape(t('llm.followAdapter'))}${inherited ? ' · ' + escape(inherited) : ''}</option>`,
    `<option value="">${escape(t('llm.noAdapter'))}</option>`,
    ...choices.map(
      ({ key, name }) =>
        `<option value="${escape(key)}">${escape(name)} · ${escape(key)}</option>`,
    ),
    ...(missing
      ? [
          `<option value="${escape(selected)}" disabled>${escape(selected)} · ${t('llm.adapterMissing')}</option>`,
        ]
      : []),
  ].join('');
  if (adapter.innerHTML !== markup) adapter.innerHTML = markup;
  adapter.value = selected;
  for (const el of [adapter, $('#llm-adapter-label'), $('#llm-adapter-hint')])
    el.hidden = !choices.length && !missing;
  if (document.activeElement !== timeout && !timeout.dataset.edited)
    timeout.value = String(profile?.timeoutSeconds ?? 300);
  const useProxy = $<HTMLInputElement>('#llm-use-proxy');
  if (!useProxy.dataset.edited) useProxy.checked = Boolean(profile?.useProxy);
  const origin = endpointOrigin(endpoint.value);
  const savedKeyApplies =
    profile?.hasApiKey && origin === endpointOrigin(profile.endpoint);
  key.placeholder = t(
    llmState.clearKey
      ? 'llm.keyRemovalPending'
      : savedKeyApplies
        ? 'llm.keyPlaceholderSaved'
        : 'llm.keyPlaceholderNew',
  );
  key.disabled = llmState.clearKey;
  const clear = $('#clear-llm-key');
  clear.hidden = !profile?.hasApiKey;
  clear.textContent = t(
    llmState.clearKey ? 'llm.undoKeyClear' : 'llm.clearKey',
  );
  $('#llm-key-hint').textContent = t(
    llmState.clearKey
      ? 'llm.keyClearHint'
      : profile?.hasApiKey
        ? 'llm.keyHint'
        : 'llm.keyOptional',
  );
  $('#llm-connection-summary').textContent = origin
    ? [
        new URL(origin).host,
        protocol.selectedOptions[0]?.textContent,
        adapter.value==='@default'?inherited:adapter.value,
        useProxy.checked ? t('llm.proxyOn') : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : t('llm.configureConnection');
  $('#llm-delete').hidden = !profile;
  const busy = llmState.saving;
  for (const id of ['llm-save', 'clear-llm-key', 'llm-delete'])
    $<HTMLButtonElement>(`#${id}`).disabled = busy;
  $<HTMLButtonElement>('#llm-back').disabled = llmState.saving;
}

function endpointOrigin(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    if (
      /^https?:$/.test(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search
    )
      return url.origin;
  } catch {
    return undefined;
  }
}

function llmConnectionDraft() {
  const endpoint = $<HTMLInputElement>('#llm-endpoint').value.trim();
  const apiKey = $<HTMLInputElement>('#llm-key').value.trim();
  return {
    endpoint,
    protocol: $<HTMLSelectElement>('#llm-protocol').value,
    ...($('#llm-adapter').dataset.edited ? { adapterKey: $<HTMLSelectElement>('#llm-adapter').value || null } : {}),
    useProxy: $<HTMLInputElement>('#llm-use-proxy').checked,
    ...(llmState.clearKey
      ? { apiKey: null }
      : apiKey &&
          (!llmKeyDraftOrigin || llmKeyDraftOrigin === endpointOrigin(endpoint))
        ? { apiKey }
        : {}),
  };
}

async function loadLlmSettings() {
  if (llmState.loading) return;
  llmState.loading = true;
  llmState.error = '';
  const version = llmState.writeVersion;
  renderLlm();
  try {
    const result = await api<LlmSettingsResult>('/settings/llm');
    if (version === llmState.writeVersion) acceptLlmSettings(result);
  } catch (error) {
    if (version === llmState.writeVersion)
      llmState.error =
        error instanceof Error ? error.message : t('errors.loadLlm');
  } finally {
    llmState.loading = false;
    llmState.loaded = true;
    renderLlm();
  }
}
let translationReadRequest = 0;
async function loadTranslationSettings() {
  const request = ++translationReadRequest;
  if (
    !applications.view('settings.translation') ||
    $('#apps-page').hidden ||
    $('#applications-page').hidden
  )
    return;
  const translationVersion = translationWriteVersion;
  const translation = $<HTMLInputElement>('#article-translation');
  const translationTask = $<HTMLSelectElement>('#translation-task');
  const translationButton = $<HTMLButtonElement>('#translation-form button');
  const translationError = $('#translation-error');
  const showError = (message: string) => {
    translationError.innerHTML = `<span>${escape(message)}</span> <button type="button" class="button secondary" data-reload-translation>${t('auth.retry')}</button>`;
    translationError.hidden = false;
  };
  translationError.hidden = true;
  try {
    const result = await api<{
      articleTranslation?: { enabled: boolean; taskId: string | null };
    }>('/settings');
    if (
      request !== translationReadRequest ||
      !applications.view('settings.translation')
    )
      return;
    if (
      translationVersion === translationWriteVersion &&
      !translation.dataset.edited
    )
      translation.checked = result.articleTranslation?.enabled ?? false;

    const savedTask = result.articleTranslation?.taskId;
    let tasks: {
      items: Array<{
        id: string;
        name: string;
        onCollection?: { contentKinds?: string[] };
      }>;
    };
    try {
      tasks = await api<{
        items: Array<{
          id: string;
          name: string;
          onCollection?: { contentKinds?: string[] };
        }>;
      }>('/tasks');
    } catch {
      if (request === translationReadRequest)
        showError(t('translation.tasksLoadFailed'));
      return;
    }
    if (
      request !== translationReadRequest ||
      !applications.view('settings.translation')
    )
      return;
    const selectedTask =
      translationTask.dataset.edited ||
      translationVersion !== translationWriteVersion
        ? translationTask.value
        : (savedTask ?? '');
    const choices = (Array.isArray(tasks.items) ? tasks.items : []).filter(
      (task) =>
        task.onCollection &&
        (task.onCollection.contentKinds ?? ['document']).includes('document'),
    );
    translationTask.replaceChildren(
      new Option(t('translation.chooseTask'), ''),
    );
    for (const task of choices)
      translationTask.add(new Option(task.name, task.id));
    if (selectedTask && !choices.some((task) => task.id === selectedTask))
      translationTask.add(
        new Option(t('translation.taskUnavailable'), selectedTask),
      );
    translationTask.value = selectedTask;
    translation.disabled =
      translationTask.disabled =
      translationButton.disabled =
        $('#translation-form').hasAttribute('aria-busy');
  } catch {
    if (
      request === translationReadRequest &&
      translationVersion === translationWriteVersion
    )
      showError(t('errors.loadSettings'));
  }
}
$('#translation-form').addEventListener('click', (event) => {
  if ((event.target as HTMLElement).closest('[data-reload-translation]'))
    void loadTranslationSettings();
});
async function loadSettings() {
  const request = ++settingsLoadRequest;
  const proxyVersion = proxyState.writeVersion;
  const networkVersion = privateNetworkWriteVersion;
  const languageVersion = languageState.version;
  const language = $<HTMLSelectElement>('#default-language');
  const network = $<HTMLTextAreaElement>('#private-network-rules');
  const showError = (element: HTMLElement, message: string) => {
    element.innerHTML = `<span>${escape(message)}</span> <button type="button" class="button secondary" data-reload-settings>${t('auth.retry')}</button>`;
    element.hidden = false;
  };
  proxyState.loading = true;
  proxyState.error = '';
  renderSettings();
  await Promise.all([
    (async () => {
      try {
        const result = await api<{
          proxy: ProxySettings;
          privateNetworkAllowlist?: string[];
          language?: Lang;
        }>('/settings');
        if (request !== settingsLoadRequest) return;
        if (proxyVersion === proxyState.writeVersion)
          proxyState.proxy = result.proxy;
        for (const control of $('#proxy-form').querySelectorAll<
          HTMLInputElement | HTMLButtonElement
        >('input,button'))
          control.disabled = $('#proxy-form').hasAttribute('aria-busy');
        if (
          networkVersion === privateNetworkWriteVersion &&
          !network.dataset.edited
        )
          network.value = (result.privateNetworkAllowlist ?? []).join('\n');
        network.disabled = $<HTMLButtonElement>(
          '#private-network-form button',
        ).disabled = $('#private-network-form').hasAttribute('aria-busy');
        if (
          networkVersion === privateNetworkWriteVersion &&
          !network.dataset.edited
        )
          $('#private-network-note').textContent = '';
        proxyState.loading = false;
        renderSettings();
        if (languageVersion === languageState.version) {
          if (result.language && languages.includes(result.language)) {
            languageState.remote = result.language;
          }
          if (!language.dataset.edited && document.activeElement !== language)
            language.value = result.language ?? activeLanguage();
        }
      } catch (error) {
        if (request !== settingsLoadRequest) return;
        if (proxyVersion === proxyState.writeVersion)
          proxyState.error =
            error instanceof Error ? error.message : t('errors.loadSettings');
        if (networkVersion === privateNetworkWriteVersion)
          showError($('#private-network-note'), t('errors.loadSettings'));
      } finally {
        if (request !== settingsLoadRequest) return;
        proxyState.loading = false;
        renderSettings();
      }
    })(),
    applications.view('settings.models') ? loadLlmSettings() : undefined,
    loadAuth(),
  ]);
}
let authReadRequest = 0;
async function loadAuth() {
  if (!applications.enabled('accounts')) return;
  const request = ++authReadRequest;
  const labelsAtStart = new Map(
    authState.items.map((item) => [item.id, item.label]),
  );
  authState.loading = true;
  authState.error = '';
  renderAuth();
  try {
    const result = await api<{
      items: AuthSite[];
    }>('/auth/sites');
    if (request !== authReadRequest) return;
    authState.sites = result.items.map((site) => ({
      ...site,
      accounts: site.accounts.map((item) => {
        const current = authState.items.find((saved) => saved.id === item.id);
        return current && current.label !== labelsAtStart.get(item.id)
          ? { ...item, label: current.label }
          : item;
      }),
    }));
    authState.items = authState.sites.flatMap((site) => site.accounts);
  } catch (error) {
    if (request !== authReadRequest) return;
    authState.error =
      error instanceof Error ? error.message : t('errors.loadAuth');
  } finally {
    if (request !== authReadRequest) return;
    authState.loading = false;
    renderAuth();
  }
}
/** `CODE: message` -> parts; unclassified text keeps its own single line. */
function failureParts(raw: string): { code: string; message: string } {
  const text = raw.trim();
  const match = /^([A-Z][A-Z0-9_]{2,})(?::\s*([\s\S]*))?$/.exec(text);
  return match
    ? {
        code: match[1],
        message: ((match[2] ?? '').split(/\r?\n/)[0] ?? '').trim(),
      }
    : { code: '', message: text };
}

const failureKeys: Array<[RegExp, string]> = [
  // Exact credential-status words come before the broad `BROWSER_`/`AUTH_` buckets.
  [/^CREDENTIALS_UNVERIFIED$/, 'authError.unverified'],
  [/^BROWSER_SESSION_INVALID$/, 'authError.cookieFormat'],
  [/^AUTH_CREDENTIAL_INVALID$/, 'authError.invalidFormat'],
  [/^AUTH_CREDENTIAL_MASKED$/, 'authError.masked'],
  [/^PROXY_NOT_CONFIGURED$/, 'runError.proxy'],
  [/^BROWSER_TIMEOUT$/, 'runError.browserTimeout'],
  [/^BROWSER_SESSION_LOST$/, 'runError.browserSessionLost'],
  [/^(HTTP_TIMEOUT|SANDBOX_TIMEOUT)$/, 'runError.timeout'],
  [
    /^(BROWSER_UNAVAILABLE|BROWSER_LAUNCH_FAILED|BROWSER_NOT_INSTALLED)$/,
    'runError.browser',
  ],
  [/^BROWSER_/, 'runError.browserOperation'],
  [/^NETWORK_DENIED$/, 'runError.domain'],
  [
    /^(HTTP_FAILED|HTTP_ABORTED|URL_LIMIT|REDIRECT_LIMIT|PROXY_)/,
    'runError.network',
  ],
  [
    /^(SOURCE_AUTH_REQUIRED|AUTH_REQUIRED|AUTH_EXPIRED|AUTH_REAUTH_REQUIRED|LOGIN_INVALID_CREDENTIALS|INVALID_CREDENTIALS|UNAUTHORIZED|HTTP_STATUS_401|HTTP_STATUS_403)$/,
    'runError.auth',
  ],
  [/^(SECRET_|CREDENTIAL_)/, 'runError.credentials'],
  [
    /^(SOURCE_SCHEMA_CHANGED|SOURCE_SELECTOR_MISSING|SOURCE_PARSE_FAILED|SOURCE_EMPTY_RESPONSE|OUTPUT_INVALID|RSS_PARSE_FAILED|INVALID_JSON)$/,
    'runError.source',
  ],
  [/^(SOURCE_RATE_LIMITED|HTTP_STATUS_429)$/, 'runError.rateLimit'],
  [/^SOURCE_UNKNOWN$/, 'runError.sourceUnknown'],
  [/^SOURCE_/, 'runError.source'],
  [/^SOURCE_NOT_FOUND$|^HTTP_STATUS_404$/, 'runError.notFound'],
  [/^SOURCE_ACCESS_DENIED$/, 'runError.denied'],
  [/^SOURCE_CAPTCHA_REQUIRED$/, 'runError.captcha'],
  [/^(SOURCE_UPSTREAM_ERROR|HTTP_STATUS_5\d\d)$/, 'runError.upstream'],
  [/^HTTP_STATUS_\d{3}$/, 'runError.http'],
  [/^SANDBOX_/, 'runError.code'],
  [
    /^(CALL_LIMIT|MESSAGE_LIMIT|OUTPUT_LIMIT|TYPE_ERROR|IMPORT_DENIED|ENTRY_INVALID|SOURCE_LIMIT)$/,
    'runError.code',
  ],
  [/^EXECUTION_CANCELLED$/, 'runError.cancelled'],
  [/^SERVICE_RESTARTED$/, 'runError.interrupted'],
  [/^MEDIA_STORAGE_LOW$/, 'storage.writeFailed'],
];

/** One sentence for every failure code; the source's own line is kept in brackets. */
function failureText(raw: string, fallback = 'runError.other'): string {
  const { code, message } = failureParts(raw);
  const key = failureKeys.find(([pattern]) => pattern.test(code))?.[1];
  if (!key) return message || t(fallback);
  const title = t(key);
  return message && message !== code
    ? `${title}（${message.slice(0, 120)}）`
    : title;
}
function authStatus(item: AuthConnection) {
  const statuses = {
    verified: ['auth.loggedIn', 'green'],
    unverified: ['auth.savedShort', 'neutral'],
    expired: ['auth.expired', 'red'],
    invalid: ['auth.invalid', 'red'],
    not_configured: ['auth.notLoggedIn', 'neutral'],
  } as const;
  const [label, tone] = statuses[item.verification];
  return `<span class="badge ${tone}">${t(label)}</span>`;
}
function accountIdentityStatus(item: AuthConnection) {
  if (!item.configured || item.identity === 'identified') return '';
  return `<span class="badge neutral auth-identity" title="${escape(t('auth.identityUnknownHint'))}">${t('auth.identityUnknown')}</span>`;
}
function accountTitle(item: AuthConnection, siteName?: string) {
  return (
    item.accountName ||
    (item.label !== siteName ? item.label : '') ||
    t(item.configured ? 'auth.unnamedAccount' : 'auth.pendingAccount')
  );
}
function accountCredentials(account: AuthConnection, showPreview = true) {
  return account.credentials.length
    ? account.credentials
        .map(
          (credential) =>
            `<div class="auth-credential"><span>${escape(credential.label)}</span>${showPreview ? `<code>${escape(credential.preview)}</code>` : ''}${credential.expiresAt ? `<span class="credential-expiry">${t('auth.expiresAt', { time: time(credential.expiresAt, true) })}</span>` : ''}</div>`,
        )
        .join('')
    : `<span class="auth-no-credentials">${t('auth.noCredentials')}</span>`;
}
function renderAuth() {
  const el = $('#auth-list');
  $('.auth-toolbar').hidden =
    Boolean(authState.error) || !authState.sites.length;
  $('#auth-summary').hidden =
    !authState.loading && (Boolean(authState.error) || !authState.sites.length);
  $('#auth-summary').textContent = authState.loading
    ? t('auth.checking')
    : t('auth.siteSummary', {
        sites: authState.sites.length,
        accounts: authState.items.length,
        verified: authState.items.filter(
          (item) => item.verification === 'verified',
        ).length,
      });
  el.setAttribute('aria-busy', String(authState.loading));
  if (authState.error) {
    el.innerHTML = `<div class="auth-empty-state" role="alert">${icon('globe')}<h3>${t('errors.loadAuth')}</h3><p>${escape(authState.error)}</p><button class="button secondary" id="retry-auth">${t('auth.retry')}</button></div>`;
    return;
  }
  if (authState.loading && !authState.sites.length) {
    el.innerHTML = `<div class="auth-skeleton" aria-label="${t('auth.reading')}"><div></div><div></div><div></div></div>`;
    return;
  }
  const query = authState.query.trim().toLocaleLowerCase();
  let shownAccounts = 0;
  const groups = authState.sites
    .map((site) => {
      const siteMatches = site.name.toLocaleLowerCase().includes(query);
      const accounts = site.accounts.filter((account) => {
        const matchesQuery =
          !query ||
          siteMatches ||
          [account.accountName, account.label, ...account.sourceNames]
            .join(' ')
            .toLocaleLowerCase()
            .includes(query);
        const matchesStatus =
          authState.filter === 'all' ||
          (authState.filter === 'attention'
            ? ['expired', 'invalid', 'not_configured'].includes(
                account.verification,
              )
            : account.verification === authState.filter);
        return matchesQuery && matchesStatus;
      });
      if (
        !accounts.length &&
        (site.accounts.length ||
          (query && !siteMatches) ||
          authState.filter !== 'all')
      )
        return '';
      shownAccounts += accounts.length;
      const methods = site.methods.filter((method) => method.available);
      const disabled =
        authState.loading ||
        ((!site.canLogin || !methods.length) && !site.canSetup);
      return `<section class="auth-site" data-auth-site="${escape(site.key)}" aria-label="${escape(site.name)}"><header class="auth-site-head">${siteIcon(site.name, `/api/auth/sites/${encodeURIComponent(site.key)}/icon`, 'auth-site-icon')}<div class="auth-site-name"><h3>${escape(site.name)}</h3>${!site.canLogin || !methods.length ? `<p class="auth-site-hint">${t(site.canSetup ? 'auth.setupFirst' : 'auth.setupRequired')}</p>` : ''}</div><button class="button auth-add" data-auth-new="${escape(site.key)}" ${disabled ? 'disabled' : ''}>${icon('plus')}${t('auth.addLogin')}</button></header>
      ${site.unboundSourceCount ? `<p class="auth-requirement">${t('auth.requirementHint', { count: site.unboundSourceCount })}</p>` : ''}
      <div class="auth-accounts">${
        accounts
          .map((account) => {
            const busy = authState.busy.has(account.id) || authState.loading;
            const title = accountTitle(account, site.name);
            const sameName = site.accounts.some(
              (other) =>
                other.id !== account.id &&
                accountTitle(other, site.name) === title,
            );
            const remark =
              account.accountName &&
              account.label !== site.name &&
              account.label !== account.accountName
                ? account.label
                : '';
            return `<article class="auth-account" data-auth-connection="${escape(account.id)}" aria-label="${escape(title)}">
          <div class="auth-account-main"><div class="auth-head"><strong>${escape(title)}</strong><div class="auth-account-state">${authStatus(account)}${accountIdentityStatus(account)}${remark ? `<span class="auth-remark">${t('auth.remark')}${escape(remark)}</span>` : ''}</div></div>
            <div class="auth-credentials">${accountCredentials(account, sameName)}</div>
            <div class="auth-account-meta">${account.sourceIds.length ? `<button class="auth-source-link" data-auth-manage="${escape(account.id)}">${icon('layers')}${t('auth.sourceCount', { count: account.sourceIds.length })}</button>` : `<span>${t('auth.noSources')}</span>`}</div>
            ${account.lastError || account.error ? `<p class="settings-error">${escape(account.error?.message || failureText(account.lastError!, 'authError.lastFailed'))}</p>` : ''}
          </div>
          <div class="auth-account-actions"><button class="button secondary auth-login${account.configured ? ' auth-relogin' : ''}" data-auth-login="${escape(account.id)}" ${busy || !account.methods.some((method) => method.available) ? 'disabled' : ''}>${account.configured ? t('auth.relogin') : t('auth.signIn')}</button><button class="button auth-manage" data-auth-manage="${escape(account.id)}" aria-label="${escape(t('auth.manageAccount', { name: title }))}" ${busy ? 'disabled' : ''}><span>${t('auth.manage')}</span></button></div>
        </article>`;
          })
          .join('') || `<p class="auth-empty">${t('auth.noAccounts')}</p>`
      }</div>
    </section>`;
    })
    .join('');
  $('#auth-results').textContent = t('auth.resultCount', {
    count: shownAccounts,
  });
  const active = document.activeElement;
  const action =
    active instanceof HTMLElement && el.contains(active)
      ? ['data-auth-login', 'data-auth-manage', 'data-auth-new'].find((name) =>
          active.hasAttribute(name),
        )
      : undefined;
  const focusSelector =
    action && active instanceof HTMLElement
      ? `button[${action}="${CSS.escape(active.getAttribute(action)!)}"]${active.classList.contains('auth-source-link') ? '.auth-source-link' : ':not(.auth-source-link)'}`
      : undefined;
  el.innerHTML =
    (groups
      ? `<div class="auth-directory-columns" aria-hidden="true"><span>${t('auth.columnSite')}</span><div class="auth-directory-account-columns"><div class="auth-directory-main-columns"><span>${t('auth.columnAccount')}</span><span>${t('auth.columnCredentials')}</span><span>${t('auth.columnSources')}</span></div><span>${t('auth.columnActions')}</span></div></div>${groups}`
      : '') ||
    `<div class="auth-empty-state">${icon(query || authState.filter !== 'all' ? 'search' : 'key')}<h3>${t(authState.sites.length ? 'auth.noResults' : 'auth.emptyTitle')}</h3><p>${t(authState.sites.length ? 'auth.noResultsHint' : 'auth.empty')}</p>${authState.sites.length ? `<button class="button secondary" id="clear-auth-filters">${t('auth.clearFilters')}</button>` : `<button type="button" class="button secondary" id="connect-site-chat">${t('auth.connectSite')}</button>`}</div>`;
  hydrateSiteIcons(el);
  if (focusSelector)
    el.querySelector<HTMLElement>(focusSelector)?.focus({
      preventScroll: true,
    });
}
let accountFocusId = '';
let accountFocusSite = '';
let accountFocusAction = '.auth-manage';
let accountRead: AbortController | undefined;
let accountDismissedFocus: Element | null = null;
function closeAccountDialog() {
  const dialog = $<HTMLDialogElement>('#account-dialog');
  if (!dialog.open) return;
  dialog.close();
  accountDismissedFocus = document.activeElement;
}
function restoreAccountFocus(id: string) {
  const row = Array.from(
    document.querySelectorAll<HTMLElement>('[data-auth-connection]'),
  ).find((element) => element.dataset.authConnection === id);
  const siteKey =
    authState.items.find((item) => item.id === id)?.driverKey ||
    accountFocusSite;
  const addLogin = Array.from(
    document.querySelectorAll<HTMLElement>('[data-auth-new]'),
  ).find((button) => button.dataset.authNew === siteKey);
  (
    row?.querySelector<HTMLElement>(
      `${accountFocusAction}[data-auth-manage]:not(:disabled)`,
    ) ??
    row?.querySelector<HTMLElement>('.auth-manage:not(:disabled)') ??
    addLogin ??
    document.querySelector<HTMLElement>('[data-auth-new]') ??
    $('#auth-search')
  ).focus();
}

interface LoginRequest {
  key: string;
  method: string;
  newAccount: boolean;
  templateConnectionId?: string;
  requestId?: string;
  retry?: boolean;
}
let loginRequest: LoginRequest | undefined;
const loginStops = new Map<string, Promise<void>>();
let loginStarting: { requestId: string; done: Promise<void> } | undefined;
function loginChoices(
  key: string,
  newAccount: boolean,
  templateConnectionId?: string,
) {
  const account = authState.items.find((item) => item.id === key);
  const site = authState.sites.find(
    (item) => item.key === (newAccount ? key : account?.driverKey),
  );
  const methods = newAccount
    ? (authState.items.find((a) => a.id === templateConnectionId)?.methods ??
      site?.methods)
    : account?.methods;
  if (!site || !methods) return;
  return { account, site, methods };
}
function chooseLogin(
  key: string,
  newAccount: boolean,
  templateConnectionId?: string,
) {
  const choices = loginChoices(key, newAccount, templateConnectionId);
  if (!choices) return;
  const { account, site, methods } = choices;
  const switching = loginDialog.open && loginRequest?.key === key;
  const available = methods.filter((method) => method.available);
  const preferred =
    (switching
      ? available.find((method) => method.id === loginRequest?.method)
      : undefined) ??
    available.find((method) => method.id === account?.lastCompletedMethod) ??
    available.find((method) => method.id === site.defaultMethod) ??
    available[0];
  if (!preferred) return;
  if (methods.length === 1) {
    void startLogin({
      key,
      method: preferred.id,
      newAccount,
      templateConnectionId,
    });
    return;
  }
  const dialog = $<HTMLDialogElement>('#login-method-dialog');
  $('#login-method-content').innerHTML =
    `<form class="login-panel"><div class="modal-heading"><div><span class="modal-eyebrow">${escape(site.name)}</span><h2 id="login-method-title">${t(newAccount ? 'auth.addLogin' : 'auth.relogin')}</h2></div><button class="button icon-button" type="button" data-cancel aria-label="${t('login.closeAria')}">${icon('close')}</button></div><p class="modal-description">${t('auth.chooseMethodHint')}</p><fieldset class="login-methods"><legend class="sr-only">${t('auth.method')}</legend>${methods.map((method) => `<label class="login-method-option ${method.available ? '' : 'unavailable'}"><input type="radio" name="method" value="${escape(method.id)}" ${method.id === preferred.id ? 'checked' : ''} ${method.available ? '' : 'disabled'}/><span><strong>${escape(method.label)}</strong>${method.description || !method.available ? `<small>${escape(method.available ? method.description : method.unavailableReason || t('auth.unavailable'))}</small>` : ''}</span>${!method.available ? `<span class="badge neutral">${t('auth.unavailable')}</span>` : ''}</label>`).join('')}</fieldset><div class="modal-actions"><button class="button secondary" type="button" data-cancel>${t('cancel')}</button><button class="button primary" type="submit">${t('auth.continue')}</button></div></form>`;
  dialog
    .querySelectorAll('[data-cancel]')
    .forEach((button) =>
      button.addEventListener('click', () => dialog.close()),
    );
  dialog.querySelector('form')!.addEventListener('submit', (event) => {
    event.preventDefault();
    const method = new FormData(event.target as HTMLFormElement).get(
      'method',
    ) as string;
    dialog.close();
    if (switching) {
      if (method !== loginRequest?.method) void restartLogin(method);
    } else void startLogin({ key, method, newAccount, templateConnectionId });
  });
  dialog.showModal();
}

function syncLoginControls() {
  const busy =
    loginState.starting ||
    loginState.submitting ||
    loginState.session?.status === 'validating';
  $('#login-content').setAttribute('aria-busy', String(busy));
  document
    .querySelectorAll<HTMLButtonElement>('[data-login-action]')
    .forEach((button) => {
      button.disabled = busy;
    });
  const changeMethod = document.querySelector<HTMLButtonElement>(
    '#change-login-method',
  );
  if (changeMethod) changeMethod.disabled = busy;
  const error = document.querySelector<HTMLElement>('#login-error');
  if (error) {
    const sessionMessage =
      loginState.session?.status === 'waiting_user'
        ? loginState.session.error?.message
        : undefined;
    const message =
      loginState.error || loginState.pollError || sessionMessage || '';
    if (error.textContent !== message) error.textContent = message;
    error.hidden = !message;
  }
  const restart = document.querySelector<HTMLButtonElement>('#restart-login');
  if (restart) restart.disabled = loginState.starting || loginState.submitting;
  const progress = document.querySelector<HTMLElement>('#login-progress');
  if (progress) {
    const message = busy ? t('login.validating') : '';
    if (progress.textContent !== message) progress.textContent = message;
    progress.hidden = !busy;
  }
}
function renderLogin() {
  const el = $('#login-content');
  const session = loginState.session;
  const interaction = session?.interaction;
  const waiting =
    session &&
    interaction &&
    ['waiting_user', 'validating'].includes(session.status);
  const viewKey = waiting
    ? `${session.sessionId}:${interaction.id}`
    : `${session?.sessionId ?? ''}:${session?.status ?? (loginState.starting ? 'opening' : 'start-failed')}`;
  // A poll of the same step must not replace focused fields, QR images or input.
  // Sensitive input stays only in the live DOM until this step is left.
  if (el.dataset.viewKey === viewKey) {
    syncLoginControls();
    return;
  }
  el.dataset.viewKey = viewKey;
  const header = `<div class="drawer-top"><span>${loginState.siteKey ? siteIcon(loginState.label, `/api/auth/sites/${encodeURIComponent(loginState.siteKey)}/icon`, 'login-site-icon') : icon('key')}${escape(loginState.label || t('login.label'))}</span><button class="icon-button button" id="close-login" aria-label="${t('login.closeAria')}">${icon('close')}</button></div>`;
  if (!session) {
    el.innerHTML = loginState.starting
      ? `${header}<div class="login-panel"><h2 id="login-title" tabindex="-1">${t('login.opening')}</h2><p class="settings-hint">${t('login.openingHint')}</p></div>`
      : `${header}<div class="login-panel"><h2 id="login-title" tabindex="-1">${t(loginRequest?.requestId ? 'login.startUnconfirmedTitle' : 'login.startFailed')}</h2><p class="settings-error" role="alert">${escape(loginState.error)}</p>${loginRequest?.requestId ? `<p class="settings-hint">${t('login.startUnconfirmed')}</p>` : ''}<div class="modal-actions"><button class="button secondary" id="close-login-done">${t('cancel')}</button><button class="button primary" id="retry-login">${t(loginRequest?.requestId ? 'login.recoverStart' : 'login.startFresh')}</button></div></div>`;
    hydrateSiteIcons(el);
    el.querySelector<HTMLElement>('#login-title')?.focus({
      preventScroll: true,
    });
    return;
  }
  const sessionControls = ['waiting_user', 'validating'].includes(
    session.status,
  )
    ? `<details class="login-recovery"><summary>${t('login.recovery')}</summary><p class="settings-hint">${t('login.activeSession', { time: time(session.createdAt) })}</p><button type="button" class="button secondary" id="${loginRequest ? 'restart-login' : 'stop-login'}" ${loginState.starting || loginState.submitting ? 'disabled' : ''}>${t(loginRequest ? 'login.restartSession' : 'login.stopSession')}</button></details>`
    : '';
  if (!waiting) {
    const done = ['failed', 'expired', 'cancelled'].includes(session.status);
    el.innerHTML = `${header}<div class="login-panel"><h2 id="login-title" tabindex="-1">${escape(loginState.label || t('login.label'))}</h2>
      <p class="${session.status === 'validating' ? 'login-text' : 'settings-error'}">${escape(
        session.status === 'validating'
          ? t('login.validating')
          : session.error?.message || t('login.incomplete'),
      )}</p>
      <p id="login-error" class="settings-error" role="alert" hidden></p>
      ${sessionControls}
      ${done ? `<div class="modal-actions">${loginRequest ? `<button class="button secondary" id="retry-login">${t('login.retry')}</button>` : ''}<button class="button primary" id="close-login-done">${t('login.return')}</button></div>` : ''}</div>`;
    syncLoginControls();
    hydrateSiteIcons(el);
    el.querySelector<HTMLElement>('#login-title')?.focus({
      preventScroll: true,
    });
    return;
  }
  const fields = interaction.fields
    .map((field, index) => {
      const fieldId = `login-field-${index}`;
      const common = `id="${fieldId}" aria-label="${escape(field.label)}" aria-required="${field.required}" ${field.help ? `aria-describedby="login-help-${index}"` : ''} data-login-field="${escape(field.name)}" ${field.maxLength ? `maxlength="${field.maxLength}"` : ''} ${field.minLength ? `minlength="${field.minLength}"` : ''} ${field.inputMode ? `inputmode="${escape(field.inputMode)}"` : ''} autocomplete="${escape(field.autocomplete || 'off')}"`;
      const help = field.help
        ? `<small id="login-help-${index}">${escape(field.help)}</small>`
        : '';
      if (field.control === 'textarea')
        return `<label>${escape(field.label)}${help}<textarea ${common} spellcheck="false"></textarea></label>`;
      if (field.control === 'select')
        return `<label>${escape(field.label)}${help}<select ${common}>${(field.options ?? []).map((option) => `<option value="${escape(option.value)}">${escape(option.label)}</option>`).join('')}</select></label>`;
      if (field.control === 'checkbox')
        return `<label class="login-checkbox"><input type="checkbox" ${common}/><span>${escape(field.label)}${help}</span></label>`;
      return `<div class="login-field"><label for="${fieldId}">${escape(field.label)}${help}</label><span class="login-secret-field"><input type="${field.sensitive || field.control === 'password' ? 'password' : 'text'}" ${common}/>${field.sensitive || field.control === 'password' ? `<button class="button" type="button" data-login-reveal aria-controls="${fieldId}" aria-label="${t('login.showCredential')}" aria-pressed="false">${t('login.showCredential')}</button>` : ''}</span></div>`;
    })
    .join('');
  const blocks = interaction.blocks
    .map((block, index) => {
      if (block.type === 'text')
        return `<p class="login-text">${escape(block.text)}</p>`;
      if (block.type === 'image') {
        const temporary = String(block.image?.resourceUri ?? '').includes(
          '/temporary/',
        );
        const src = temporary
          ? `/api/assets/temporary/${escape(block.image?.assetId)}`
          : `/api/assets/${escape(block.image?.assetId)}`;
        return `<img class="login-image" src="${src}" alt="${escape(block.alt || t('login.qrAlt'))}"/>`;
      }
      if (block.type === 'code')
        return `<div class="login-code"><span>${escape(block.label)}</span><code id="login-code-${index}" tabindex="0">${escape(block.text)}</code>${block.copyable ? `<button type="button" class="button secondary" data-login-copy="login-code-${index}" aria-label="${t('login.copyCode')} · ${escape(block.label)}">${t('login.copyCode')}</button><span data-login-copy-note role="status"></span>` : ''}</div>`;
      if (block.type === 'link')
        return `<a class="${block.purpose === 'help' ? 'login-help-link' : 'button primary login-authorize-link'}" href="${escape(urlSafe(block.href))}" target="_blank" rel="noopener noreferrer">${escape(block.label)} ${icon('arrow')}</a>`;
      return '';
    })
    .join('');
  const choices =
    loginRequest &&
    loginChoices(
      loginRequest.key,
      loginRequest.newAccount,
      loginRequest.templateConnectionId,
    );
  const method = choices?.methods.find(
    (item) => item.id === loginRequest?.method,
  );
  el.innerHTML = `${header}<form id="login-form" class="login-panel" novalidate>
    <div class="login-heading"><h2 id="login-title" tabindex="-1">${escape(interaction.title)}</h2>${method && choices && choices.methods.length > 1 ? `<button type="button" class="text-button" id="change-login-method" aria-haspopup="dialog">${t('login.changeMethod')}</button>` : ''}</div>
    ${method && method.label.trim() !== interaction.title.trim() ? `<p class="login-method-context">${escape(method.label)}</p>` : ''}
    ${!interaction.blocks.some((block) => block.type === 'text' && block.text.trim()) && loginState.description ? `<p class="login-text login-instructions">${escape(loginState.description)}</p>` : ''}
    <div class="login-blocks">${blocks}</div><div class="login-fields">${fields}</div>
    <p id="login-error" class="settings-error" role="alert" hidden></p>
    <p id="login-progress" class="settings-hint" role="status" hidden></p>
    <div class="settings-actions">${interaction.actions.map((action, index) => `<button type="submit" class="button ${index === 0 ? 'primary' : 'secondary'}" data-login-action="${escape(action.id)}">${escape(action.label)}</button>`).join('')}</div>
    ${sessionControls}
    <div class="login-security-note">${icon('key')}<p>${t('login.securityNote')}</p></div></form>`;
  syncLoginControls();
  hydrateSiteIcons(el);
  (
    (interaction.blocks.some(
      (block) => block.type === 'link' && block.purpose === 'help',
    )
      ? el.querySelector<HTMLElement>('#login-title')
      : undefined) ??
    el.querySelector<HTMLElement>('[data-login-field]') ??
    el.querySelector<HTMLElement>('#login-title')
  )?.focus({ preventScroll: true });
}
function loginActive(generation: number) {
  return !loginState.closed && loginState.generation === generation;
}
function receiveLogin(next: LoginView, generation: number) {
  if (!loginActive(generation)) return;
  const previous = loginState.session;
  loginState.session =
    next.status === 'validating' && !next.interaction && previous?.interaction
      ? { ...next, interaction: previous.interaction }
      : next;
  if (next.status === 'succeeded') {
    cancelLogin();
    const message =
      next.result?.verification === 'verified'
        ? t('login.verified')
        : t('login.savedResult');
    const completedMessage =
      next.result?.identity === 'unknown'
        ? `${message} ${t('login.identityUnknown')}`
        : message;
    toast(completedMessage);
    const closedGeneration = loginState.generation;
    void loadAuth().then(() => {
      if (!authState.error && next.result?.connectionId) {
        const account = authState.items.find(
          (item) => item.id === next.result?.connectionId,
        );
        if (account && loginState.generation === closedGeneration)
          toast(
            `${completedMessage} ${trReasoning(`${account.sourceIds.length} 个关联来源将共用此凭据。未关联来源需要先选择账号。`, `${account.sourceIds.length} linked sources will use these credentials. Unlinked sources need an account selection.`)}`,
          );
      }
      if (
        loginState.generation === closedGeneration &&
        document.activeElement === document.body &&
        !$('#settings-page').hidden &&
        settingsSection === 'auth'
      )
        focusLoginTrigger();
    });
    return;
  }
  renderLogin();
}
function requestLogin(request: LoginRequest) {
  return api<LoginView>(
    request.newAccount
      ? `/auth/sites/${request.key}/login`
      : `/auth/connections/${request.key}/login`,
    'POST',
    {
      method: request.method,
      requestId: request.requestId,
      ...(request.retry ? { retry: true } : {}),
      ...(request.newAccount && request.templateConnectionId
        ? { templateConnectionId: request.templateConnectionId }
        : {}),
    },
  );
}
async function startLogin(input: LoginRequest) {
  if (loginState.starting) return;
  const request = { ...input, requestId: input.requestId ?? createClientId() };
  const { key, method, newAccount } = request;
  cancelLogin(request.requestId);
  loginRequest = request;
  const generation = loginState.generation;
  loginState.closed = false;
  loginState.starting = true;
  const existing = newAccount
    ? undefined
    : authState.items.find((item) => item.id === key);
  const site = authState.sites.find(
    (item) => item.key === (newAccount ? key : existing?.driverKey),
  );
  loginState.siteKey = site?.key || '';
  loginState.label =
    existing && (existing.accountName || existing.label !== site?.name)
      ? [site?.name, accountTitle(existing, site?.name)]
          .filter(Boolean)
          .join(' · ')
      : site?.name || t('login.label');
  loginState.description =
    (newAccount ? site?.methods : existing?.methods)?.find(
      (item) => item.id === method,
    )?.description || '';
  loginDialog.showModal();
  renderLogin();
  let completeStarting!: () => void;
  const done = new Promise<void>((resolve) => {
    completeStarting = resolve;
  });
  const owner = { requestId: request.requestId, done };
  loginStarting = owner;
  try {
    // Existing-connection starts resume an active session. Finish this UI's
    // earlier stop before another window can adopt that same session.
    if (!newAccount) await loginStops.get(key);
    if (!loginActive(generation)) return;
    const started = await requestLogin(request);
    if (!loginActive(generation)) {
      const stopped = await api<LoginView>(
        `/auth/sessions/${started.sessionId}`,
        'DELETE',
      ).catch(() => undefined);
      if ((stopped ?? started).status === 'succeeded') void loadAuth();
      return;
    }
    loginState.starting = false;
    receiveLogin(started, generation);
    void pollLogin(started.sessionId, generation);
  } catch (error) {
    if (!loginActive(generation)) return;
    loginState.starting = false;
    const definitive =
      error instanceof ApiError &&
      [
        'LOGIN_SESSION_UNAVAILABLE',
        'INPUT_CONFLICT',
        'INVALID_ARGUMENT',
        'AUTH_LIMIT',
        'AUTH_NOT_FOUND',
        'AUTH_CONNECTION_INVALID',
        'AUTH_DRIVER_MISMATCH',
        'AUTH_METHOD_NOT_FOUND',
        'AUTH_SDK_UNSUPPORTED',
        'AUTH_SETUP_INVALID',
      ].includes(error.code ?? '');
    loginRequest = definitive
      ? { ...request, requestId: undefined, retry: undefined }
      : { ...request, retry: true };
    loginState.error =
      error instanceof ApiError && error.code === 'LOGIN_SESSION_UNAVAILABLE'
        ? t('login.startUnavailable')
        : error instanceof Error
          ? error.message
          : t('toast.loginStartFailed');
    renderLogin();
  } finally {
    completeStarting();
    if (loginStarting === owner) loginStarting = undefined;
  }
}
async function restartLogin(method = loginRequest?.method) {
  const request = loginRequest,
    session = loginState.session,
    generation = loginState.generation;
  if (
    !request ||
    !session ||
    !method ||
    loginState.starting ||
    loginState.submitting
  )
    return;
  loginState.submitting = true;
  syncLoginControls();
  try {
    const stopped = await api<LoginView>(
      `/auth/sessions/${session.sessionId}`,
      'DELETE',
    );
    if (!loginActive(generation)) return;
    if (stopped.status === 'succeeded') {
      receiveLogin(stopped, generation);
      return;
    }
    loginState.session = stopped;
    loginState.submitting = false;
    await startLogin({
      key: request.key,
      method,
      newAccount: request.newAccount,
      templateConnectionId: request.templateConnectionId,
    });
  } catch (error) {
    if (!loginActive(generation)) return;
    loginState.submitting = false;
    loginState.error =
      error instanceof Error ? error.message : t('toast.loginStartFailed');
    renderLogin();
  }
}
async function submitLogin(actionId: string) {
  const session = loginState.session;
  if (
    session?.status !== 'waiting_user' ||
    !session.interaction ||
    loginState.submitting
  )
    return;
  const action = session.interaction.actions.find(
    (item) => item.id === actionId,
  );
  if (!action) return;
  const values: Record<string, string | boolean> = {};
  for (const name of action.submitFields) {
    const definition = session.interaction.fields.find(
      (field) => field.name === name,
    );
    const field = Array.from(
      document.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
      >('[data-login-field]'),
    ).find((field) => field.dataset.loginField === name);
    if (!field || !definition) return;
    field.required = definition.required;
    if (!field.reportValidity()) return;
    values[name] =
      field instanceof HTMLInputElement && field.type === 'checkbox'
        ? field.checked
        : field.value;
  }
  const generation = loginState.generation;
  loginState.submission++;
  loginState.submitting = true;
  loginState.error = '';
  syncLoginControls();
  try {
    const next = await api<LoginView>(
      `/auth/sessions/${session.sessionId}/submit`,
      'POST',
      {
        interactionId: session.interaction.id,
        actionId,
        submissionId: createClientId(),
        values,
      },
    );
    if (loginActive(generation)) receiveLogin(next, generation);
  } catch (error) {
    if (
      loginActive(generation) &&
      error instanceof ApiError &&
      error.code === 'INTERACTION_STALE'
    ) {
      try {
        const current = await api<LoginView>(
          `/auth/sessions/${session.sessionId}`,
        );
        if (loginActive(generation)) {
          const expired =
            current.status === 'waiting_user' &&
            Date.parse(current.interaction?.expiresAt ?? '') <= Date.now();
          receiveLogin(
            expired
              ? {
                  ...current,
                  status: 'expired',
                  error: {
                    code: 'INTERACTION_STALE',
                    message: t('login.sessionUnavailable'),
                  },
                }
              : current,
            generation,
          );
          loginState.error =
            !expired && current.status === 'waiting_user'
              ? t('login.interactionUpdated')
              : '';
        }
      } catch (refreshError) {
        if (loginActive(generation)) {
          if (
            refreshError instanceof ApiError &&
            refreshError.code === 'LOGIN_SESSION_UNAVAILABLE'
          )
            receiveLogin(
              {
                ...session,
                status: 'expired',
                error: {
                  code: refreshError.code,
                  message: t('login.sessionUnavailable'),
                },
              },
              generation,
            );
          else loginState.error = t('login.pollFailed');
        }
      }
      return;
    }
    if (loginActive(generation))
      loginState.error =
        error instanceof Error ? error.message : t('toast.submitFailed');
  } finally {
    if (loginActive(generation)) {
      loginState.submitting = false;
      syncLoginControls();
    }
  }
}
async function pollLogin(
  sessionId: string,
  generation = loginState.generation,
) {
  while (
    loginActive(generation) &&
    loginState.session?.sessionId === sessionId &&
    ['waiting_user', 'validating'].includes(loginState.session.status)
  ) {
    const delay = loginState.session.pollAfterMs;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(500, Math.min(10_000, delay || 2000))),
    );
    if (!loginActive(generation)) return;
    if (loginState.submitting) continue;
    const submission = loginState.submission;
    try {
      const current = await api<LoginView>(`/auth/sessions/${sessionId}`);
      if (!loginActive(generation)) return;
      // A submit owns the next transition; a poll already in flight must not
      // restore its older interaction or overwrite the submitted result.
      if (loginState.submitting || submission !== loginState.submission)
        continue;
      loginState.pollError = '';
      receiveLogin(current, generation);
    } catch (error) {
      if (!loginActive(generation)) return;
      if (loginState.submitting || submission !== loginState.submission)
        continue;
      if (
        error instanceof ApiError &&
        error.code === 'LOGIN_SESSION_UNAVAILABLE'
      ) {
        receiveLogin(
          {
            ...loginState.session,
            status: 'expired',
            error: { code: error.code, message: t('login.sessionUnavailable') },
          },
          generation,
        );
        return;
      }
      loginState.pollError = t('login.pollFailed');
      syncLoginControls();
    }
  }
}
function focusLoginTrigger() {
  const request = loginRequest;
  const selector = request?.newAccount
    ? '[data-auth-new]'
    : '[data-auth-login]';
  const trigger = Array.from(
    document.querySelectorAll<HTMLElement>(selector),
  ).find(
    (element) =>
      element.dataset[request?.newAccount ? 'authNew' : 'authLogin'] ===
      request?.key,
  );
  (trigger ?? $('#auth-search')).focus();
}
function cancelLogin(preserveRequestId?: string) {
  const session = loginState.session;
  const request = loginRequest;
  const starting =
    request?.requestId === loginStarting?.requestId ? loginStarting : undefined;
  let stopping: Promise<LoginView | undefined> | undefined;
  if (
    !session &&
    request?.requestId &&
    request.requestId !== preserveRequestId
  ) {
    // Lookup-only recovery cannot start another authorization. A late commit
    // stays committed; only a still-active session is stopped.
    stopping = requestLogin({ ...request, retry: true }).then((view) => {
      if (['waiting_user', 'validating'].includes(view.status))
        return api<LoginView>(`/auth/sessions/${view.sessionId}`, 'DELETE');
      return view;
    });
  }
  if (request && request.requestId !== preserveRequestId)
    loginRequest = { ...request, requestId: undefined, retry: undefined };
  if (session && ['waiting_user', 'validating'].includes(session.status))
    stopping = api<LoginView>(`/auth/sessions/${session.sessionId}`, 'DELETE');
  if (stopping || starting) {
    const done = stopping?.then(
      (view) => {
        // Cancellation cannot undo a credential commit already in progress.
        // Refresh its actual outcome without taking over a newer login window.
        if (view?.status === 'succeeded') void loadAuth();
      },
      () => undefined,
    );
    const key = request?.newAccount
      ? undefined
      : (request?.key ?? session?.connectionId);
    if (key) {
      const pending = Promise.all([
        loginStops.get(key),
        done,
        starting?.done,
      ]).then(() => undefined);
      loginStops.set(key, pending);
      void pending.then(() => {
        if (loginStops.get(key) === pending) loginStops.delete(key);
      });
    }
  }
  loginState.generation++;
  loginState.closed = true;
  loginState.starting = false;
  loginState.submitting = false;
  loginState.session = null;
  loginState.error = '';
  loginState.pollError = '';
  const wasOpen = loginDialog.open;
  loginDialog.close();
  if (wasOpen) $<HTMLDialogElement>('#login-method-dialog').close();
  if (session) leaveLoginLink(session.sessionId);
  if (wasOpen) focusLoginTrigger();
  $('#login-content').replaceChildren();
  delete $('#login-content').dataset.viewKey;
}
function confirmDeleteAccount(id: string) {
  const account = authState.items.find((item) => item.id === id);
  if (!account || account.sourceIds.length || authState.busy.has(id)) return;
  const dialog = $<HTMLDialogElement>('#account-delete-dialog');
  $('#account-delete-content').innerHTML =
    `<div class="login-panel"><h2 id="account-delete-title">${t('auth.deleteAccount')}</h2><p class="modal-description">${escape(t('auth.confirmDelete', { name: accountTitle(account) }))}</p><div class="account-delete-preview"><strong>${escape(accountTitle(account))}</strong>${accountCredentials(account)}</div><p class="settings-error" role="alert" hidden></p><div class="modal-actions"><button type="button" class="button secondary" data-cancel autofocus>${t('cancel')}</button><button type="button" class="button destructive" data-confirm>${t('auth.deleteAccount')}</button></div></div>`;
  dialog
    .querySelector('[data-cancel]')!
    .addEventListener('click', () => dialog.close());
  dialog
    .querySelector('[data-confirm]')!
    .addEventListener('click', async () => {
      const button = dialog.querySelector<HTMLButtonElement>('[data-confirm]')!;
      button.disabled = true;
      button.textContent = t('auth.deleting');
      dialog.setAttribute('aria-busy', 'true');
      dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.disabled = true;
      authState.busy.add(id);
      try {
        await api(`/auth/connections/${id}`, 'DELETE');
        dialog.close();
        closeAccountDialog();
        await loadAuth();
        restoreAccountFocus(id);
        toast(t('auth.deleted'));
      } catch (error) {
        const note = dialog.querySelector<HTMLElement>('[role=alert]')!;
        note.textContent =
          error instanceof Error ? error.message : t('errors.loadAuth');
        note.hidden = false;
      } finally {
        authState.busy.delete(id);
        button.disabled = false;
        button.textContent = t('auth.deleteAccount');
        dialog.removeAttribute('aria-busy');
        dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.disabled =
          false;
      }
    });
  dialog.showModal();
}
function manageAccount(id: string, trigger: HTMLElement) {
  const account = authState.items.find((item) => item.id === id);
  if (!account) return;
  const site = authState.sites.find((site) => site.key === account.driverKey);
  const dialog = $<HTMLDialogElement>('#account-dialog');
  accountRead?.abort();
  accountRead = undefined;
  accountFocusId = id;
  accountFocusSite = account.driverKey;
  accountFocusAction = trigger.matches('.auth-source-link')
    ? '.auth-source-link'
    : '.auth-manage';
  $('#account-content').innerHTML =
    `<div class="drawer-top"><span data-account-context title="${escape((site?.name || t('auth.title')) + ' · ' + accountTitle(account, site?.name))}">${escape(site?.name || t('auth.title'))} · ${escape(accountTitle(account, site?.name))}</span><button type="button" class="button icon-button" data-close-account aria-label="${t('login.closeAria')}">${icon('close')}</button></div><div class="login-panel"><div class="modal-heading"><h2 id="account-title">${escape(accountTitle(account, site?.name))}</h2></div><div class="account-detail-status">${authStatus(account)}${accountIdentityStatus(account)}${account.accountName ? `<span>${t('auth.verifiedUsername')}${escape(account.accountName)}</span>` : ''}</div><div class="auth-account-meta">${account.configured && account.identity === 'unknown' && account.createdAt ? `<span>${t('auth.addedAt', { time: time(account.createdAt, true) })}</span>` : ''}${account.lastCheckedAt ? `<span>${t('auth.checkedAt', { time: time(account.lastCheckedAt, true) })}</span>` : ''}</div><div class="account-detail-credentials">${accountCredentials(account)}</div>
    ${account.oauthProfiles?.length ? `<section class="account-application"><h3>${t('auth.linkedApplication')}</h3>${account.oauthProfiles.map((profile) => `<code>${escape(profile.clientId)}</code>`).join('')}<p class="settings-hint">${t('auth.accountApplicationHint')}</p></section>` : ''}
    <form id="account-remark-form"><label class="account-rename-label">${t('auth.remarkLabel')}<input name="label" value="${escape(account.label)}" required maxlength="200" autocomplete="off"/></label><p class="settings-hint">${t('auth.remarkHint')}</p><p class="settings-error" role="alert" hidden></p><div class="settings-actions"><button class="button secondary" type="submit">${t('auth.saveRemark')}</button><button class="button secondary" type="button" data-check-remark hidden>${t('auth.checkRemark')}</button><span class="account-saved" role="status" tabindex="-1"></span></div></form>
    <section class="account-source-section"><h3>${t('auth.linkedSources', { count: account.sourceIds.length })}</h3>${account.sourceIds.length ? `<p class="settings-hint">${t('auth.sourcesHint')}</p><div class="account-source-list">${account.sourceIds.map((sourceId, index) => `<button type="button" data-account-source="${escape(sourceId)}">${icon('layers')}<span>${escape(account.sourceNames[index] || sourceId)}</span>${icon('chevron')}</button>`).join('')}</div>` : `<p class="settings-hint">${t('auth.noSources')}</p>`}</section>
    <div class="account-danger-zone"><div><h3>${t('auth.deleteAccount')}</h3><p class="settings-hint">${t(account.sourceIds.length ? 'auth.deleteHint' : 'auth.deleteLocalHint')}</p></div><button class="button danger-outline" type="button" data-delete ${account.sourceIds.length ? 'disabled' : ''}>${icon('trash')}${t('auth.deleteAccount')}</button></div></div>`;
  const form = dialog.querySelector<HTMLFormElement>('#account-remark-form')!;
  const input = form.elements.namedItem('label') as HTMLInputElement;
  const save = form.querySelector<HTMLButtonElement>('[type=submit]')!;
  const check = form.querySelector<HTMLButtonElement>('[data-check-remark]')!;
  const note = form.querySelector<HTMLElement>('[role=alert]')!;
  const feedback = form.querySelector<HTMLElement>('[role=status]')!;
  const deleteButton =
    dialog.querySelector<HTMLButtonElement>('[data-delete]')!;
  let baseline = account.label,
    saving = false,
    reading = false;
  let unconfirmed: string | undefined;
  const ownsForm = () =>
    dialog.open && form.isConnected && dialog.contains(form);
  const canLeave = () =>
    saving
      ? window.confirm(t('auth.pendingRemarkClose'))
      : unconfirmed !== undefined
        ? window.confirm(t('auth.unconfirmedRemarkClose'))
        : input.value === baseline || window.confirm(t('auth.discardRemark'));
  const close = () => {
    if (canLeave()) closeAccountDialog();
  };
  dialog.oncancel = (event) => {
    event.preventDefault();
    close();
  };
  const lock = () => {
    save.disabled = saving || reading;
    check.disabled = saving || reading;
    input.readOnly = saving;
    deleteButton.disabled =
      saving || reading || Boolean(account.sourceIds.length);
  };
  const progress = (message: string) => {
    feedback.textContent = message;
    feedback.scrollIntoView({ block: 'nearest' });
    feedback.focus({ preventScroll: true });
  };
  const adopt = (label: string) => {
    authState.error = '';
    authState.items = authState.items.map((item) =>
      item.id === id ? { ...item, label } : item,
    );
    authState.sites = authState.sites.map((site) => ({
      ...site,
      accounts: site.accounts.map((item) =>
        item.id === id ? { ...item, label } : item,
      ),
    }));
    renderAuth();
    if (ownsForm()) {
      baseline = label;
      const updated = authState.items.find((item) => item.id === id);
      if (updated) {
        dialog.querySelector<HTMLElement>('#account-title')!.textContent =
          accountTitle(updated, site?.name);
        const context = dialog.querySelector<HTMLElement>('[data-account-context]')!;
        context.textContent = (site?.name || t('auth.title')) + ' · ' + accountTitle(updated, site?.name);
        context.title = context.textContent;
      }
    }
  };
  dialog
    .querySelector('[data-close-account]')!
    .addEventListener('click', close);
  dialog.querySelector('[data-delete]')!.addEventListener('click', (event) => {
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    confirmDeleteAccount(id);
  });
  dialog
    .querySelectorAll<HTMLElement>('[data-account-source]')
    .forEach((button) =>
      button.addEventListener('click', () => {
        if (!canLeave()) return;
        closeAccountDialog();
        navigatePlatform('sources');
        select(button.dataset.accountSource!);
        const management = document.querySelector<HTMLDetailsElement>(
          '#source-detail .source-management',
        );
        if (management) management.open = true;
        document.querySelector<HTMLElement>('#source-login')?.focus();
      }),
    );
  form.addEventListener('input', () => {
    if (!saving && !reading) feedback.textContent = '';
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving || reading) return;
    if (!input.value.trim()) {
      input.value = '';
      input.reportValidity();
      return;
    }
    const submitted = input.value.trim();
    saving = true;
    authState.busy.add(id);
    lock();
    renderAuth();
    save.textContent = t('auth.saving');
    note.hidden = true;
    progress(t('auth.saving'));
    try {
      const updated = await api<Pick<AuthConnection, 'id' | 'label'>>(
        `/auth/connections/${id}`,
        'PATCH',
        {
          label: submitted,
        },
      );
      if (!updated || updated.id !== id || updated.label !== submitted)
        throw new TypeError(t('auth.remarkUnconfirmed'));
      unconfirmed = undefined;
      adopt(updated.label);
      if (!ownsForm()) return;
      input.value = updated.label;
      check.hidden = true;
      feedback.textContent = t('auth.remarkSaved');
    } catch (error) {
      if (
        !(error instanceof ApiError) ||
        !['AUTH_BUSY', 'AUTH_NOT_FOUND'].includes(error.code ?? '')
      )
        unconfirmed = submitted;
      if (!ownsForm()) return;
      feedback.textContent = '';
      note.textContent =
        unconfirmed !== undefined
          ? t('auth.remarkUnconfirmed')
          : error instanceof Error
            ? error.message
            : t('errors.loadAuth');
      note.hidden = false;
      check.hidden = false;
      if (document.activeElement === feedback) {
        note.tabIndex = -1;
        note.scrollIntoView({ block: 'nearest' });
        note.focus({ preventScroll: true });
      }
    } finally {
      saving = false;
      authState.busy.delete(id);
      renderAuth();
      save.textContent = t('auth.saveRemark');
      lock();
    }
  });
  check.addEventListener('click', async () => {
    if (saving || reading) return;
    const controller = new AbortController();
    accountRead = controller;
    reading = true;
    lock();
    progress(t('auth.checkingRemark'));
    try {
      const saved = await api<Pick<AuthConnection, 'id' | 'label'>>(
        `/auth/connections/${id}`,
        'GET',
        undefined,
        controller.signal,
      );
      if (!ownsForm() || controller.signal.aborted) return;
      if (!saved || saved.id !== id || typeof saved.label !== 'string')
        throw new Error(t('auth.remarkReadFailed'));
      adopt(saved.label);
      if (saved.label === unconfirmed) unconfirmed = undefined;
      note.hidden = unconfirmed === undefined;
      check.hidden = unconfirmed === undefined;
      feedback.textContent = t('auth.checkedRemark', { label: saved.label });
    } catch {
      if (!ownsForm() || controller.signal.aborted) return;
      feedback.textContent = '';
      note.textContent =
        unconfirmed !== undefined
          ? t('auth.remarkUnconfirmed')
          : t('auth.remarkReadFailed');
      note.hidden = false;
      if (document.activeElement === feedback) {
        note.tabIndex = -1;
        note.scrollIntoView({ block: 'nearest' });
        note.focus({ preventScroll: true });
      }
    } finally {
      if (accountRead === controller) accountRead = undefined;
      reading = false;
      lock();
    }
  });
  dialog.showModal();
  if (trigger.matches('.auth-source-link')) {
    const heading = dialog.querySelector<HTMLElement>('.account-source-section h3')!;
    heading.tabIndex = -1;
    heading.focus();
    heading.scrollIntoView({ block: 'center' });
  }
}

let sourceConfigRequest = 0;
let sourceConfigSourceId = '';
let sourceConfigRevision = '';
let sourceConfigRead: AbortController | undefined;
let sourceConfigFooter: ResizeObserver | undefined;
let sourceConfigBaseline = '';
let sourceConfigClosed: { id: string; focus: Element | null } | undefined;
type SourceConfigRecord = Pick<
  Source,
  | 'id'
  | 'name'
  | 'type'
  | 'description'
  | 'config'
  | 'dependencies'
  | 'contentKind'
  | 'browserProvider'
  | 'scheduleGroup'
  | 'updatedAt'
> &
  Partial<Pick<Source, 'nextRunAt'>>;
function isSourceConfigRecord(
  value: unknown,
  id: string,
): value is SourceConfigRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  const object = (v: unknown) =>
    Boolean(v && typeof v === 'object' && !Array.isArray(v));
  return (
    record.id === id &&
    typeof record.name === 'string' &&
    typeof record.description === 'string' &&
    ['rss', 'web', 'api', 'custom', 'report'].includes(String(record.type)) &&
    ['document', 'message', 'record'].includes(String(record.contentKind)) &&
    object(record.config) &&
    object(record.dependencies) &&
    Object.values(record.dependencies as Record<string, unknown>).every(
      (value) => typeof value === 'string',
    ) &&
    typeof record.updatedAt === 'string' &&
    Number.isFinite(Date.parse(record.updatedAt)) &&
    (record.nextRunAt === undefined ||
      (typeof record.nextRunAt === 'string' &&
        Number.isFinite(Date.parse(record.nextRunAt)))) &&
    (record.browserProvider == null ||
      record.browserProvider === 'chrome' ||
      record.browserProvider === 'obscura') &&
    (record.scheduleGroup == null || typeof record.scheduleGroup === 'string')
  );
}
function sourceConfigFields(source: SourceConfigRecord) {
  return {
    name: source.name,
    type: source.type,
    description: source.description,
    contentKind: source.contentKind,
    config: source.config,
    dependencies: source.dependencies,
    browserProvider: source.browserProvider,
    scheduleGroup: source.scheduleGroup,
    updatedAt: source.updatedAt,
  };
}
function sourceConfigDraft(form: HTMLFormElement) {
  return JSON.stringify(
    Array.from(
      form.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
      >('input,textarea,select'),
      (field) => field.value,
    ),
  );
}
function closeSourceConfig() {
  if (!sourceConfigDialog.open) return;
  const id = sourceConfigSourceId;
  sourceConfigRead?.abort();
  sourceConfigRead = undefined;
  sourceConfigFooter?.disconnect();
  sourceConfigFooter = undefined;
  sourceConfigDialog.style.removeProperty('scroll-padding-bottom');
  sourceConfigRequest++;
  sourceConfigSourceId = '';
  sourceConfigBaseline = '';
  sourceConfigDialog.close();
  sourceConfigClosed = { id, focus: document.activeElement };
}
function requestCloseSourceConfig() {
  const form =
    sourceConfigDialog.querySelector<HTMLFormElement>('.config-form');
  const message = form?.dataset.saving
    ? t('config.pendingClose')
    : form?.dataset.unconfirmed
      ? t('config.unconfirmedClose')
      : form && sourceConfigDraft(form) !== sourceConfigBaseline
        ? t('config.discard')
        : '';
  if (!message || window.confirm(message)) closeSourceConfig();
}
sourceConfigDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  requestCloseSourceConfig();
});
sourceConfigDialog.addEventListener('close', () => {
  const closed = sourceConfigClosed;
  if (
    !closed ||
    sourceConfigDialog.open ||
    current()?.id !== closed.id ||
    $('#collection-view').hidden
  )
    return;
  const active = document.activeElement;
  if (
    active === document.body ||
    active === closed.focus ||
    sourceConfigDialog.contains(active)
  )
    document
      .querySelector<HTMLElement>('#source-config')
      ?.focus({ preventScroll: true });
});
async function openSourceConfig(id = current()?.id) {
  const source = state.sources.find((source) => source.id === id);
  if (!source) return;
  sourceConfigRead?.abort();
  sourceConfigFooter?.disconnect();
  sourceConfigFooter = undefined;
  sourceConfigDialog.style.removeProperty('scroll-padding-bottom');
  const controller = new AbortController();
  sourceConfigRead = controller;
  const request = ++sourceConfigRequest;
  sourceConfigSourceId = source.id;
  sourceConfigBaseline = '';
  $('#source-config-content').innerHTML =
    `<div class="drawer-top"><span>${icon('settings')}${t('detail.config')}</span><button class="icon-button button" type="button" id="close-source-config" aria-label="${t('config.closeAria')}">${icon('close')}</button></div><div data-source-config-body class="config-body"><h2 id="source-config-title">${escape(source.name)}</h2><p role="status">${t('data.loading')}</p></div>`;
  $('#close-source-config').addEventListener('click', requestCloseSourceConfig);
  if (!sourceConfigDialog.open) sourceConfigDialog.showModal();
  try {
    const full = await api<SourceConfigRecord>(
      `/sources/${source.id}`,
      'GET',
      undefined,
      controller.signal,
    );
    if (request !== sourceConfigRequest || !sourceConfigDialog.open) return;
    if (!isSourceConfigRecord(full, source.id))
      throw new Error(t('errors.loadFailed'));
    sourceConfigRevision = full.updatedAt;
    const config = (full.config ?? {}) as Record<string, unknown>;
    const browsers = [
      { value: '', label: t('config.browserUnselected') },
      { value: 'obscura', label: 'Obscura' },
      { value: 'chrome', label: 'Google Chrome' },
    ];
    const browserField =
      full.type === 'report'
        ? ''
        : `<label>${t('config.browser')}<select id="source-browser-provider">${browsers.map(({ value, label }) => `<option value="${value}" ${value === (full.browserProvider ?? '') ? 'selected' : ''}>${label}</option>`).join('')}</select></label>`;
    const scheduleGroup =
      full.type === 'report'
        ? ''
        : `<label>${t('config.scheduleGroup')}<input id="source-schedule-group" maxlength="80" aria-describedby="source-schedule-group-hint" value="${escape(full.scheduleGroup ?? '')}"></label><p class="settings-hint" id="source-schedule-group-hint">${t('config.scheduleGroupHint')}</p>`;
    $('[data-source-config-body]').innerHTML =
      `<form class="config-form"><h2 id="source-config-title">${escape(full.name)}</h2>
      <label>${t('content.defaultKind')}<select id="source-content-kind">${(['document', 'message', 'record'] as const).map((kind) => `<option value="${kind}" ${kind === (full.contentKind ?? 'document') ? 'selected' : ''}>${t(`content.${kind}`)}</option>`).join('')}</select></label>
      <label>${t('report.description')}<textarea id="source-description" maxlength="4000" rows="2">${escape(full.description)}</textarea></label>
      ${scheduleGroup}
      <details class="config-advanced"><summary>${trReasoning('高级配置', 'Advanced configuration')}</summary><p class="settings-hint">${t('config.hint')}</p>${browserField}<label class="config-json-label">${t('runtime.dependencies')}<textarea id="source-dependencies" spellcheck="false">${escape(JSON.stringify(full.dependencies ?? {}, null, 2))}</textarea></label><label class="config-json-label">${t('config.jsonLabel')}<textarea id="source-config-json" spellcheck="false">${escape(JSON.stringify(config, null, 2))}</textarea></label></details>
      <p class="settings-error" data-config-error role="alert" hidden></p>
      <p data-config-status role="status" tabindex="-1" hidden></p>
      <a class="text-button" data-config-review href="${workspaceHref('sources', source.id)}" target="_blank" rel="noopener" hidden>${t('config.reviewSaved')}</a>
      <div class="settings-actions"><button class="button primary" type="submit">${icon('check')}${t('config.save')}</button><button class="button secondary" type="button" id="close-source-config-bottom">${t('cancel')}</button></div></form>`;
    const form =
      sourceConfigDialog.querySelector<HTMLFormElement>('.config-form')!;
    sourceConfigBaseline = sourceConfigDraft(form);
    const footer = form.querySelector<HTMLElement>('.settings-actions')!;
    const updateFooterSpace = () => {
      if (request !== sourceConfigRequest || !sourceConfigDialog.open) return;
      const padding =
        parseFloat(
          getComputedStyle(form.closest<HTMLElement>('.config-body')!)
            .paddingBottom,
        ) || 0;
      sourceConfigDialog.style.scrollPaddingBottom = `${footer.getBoundingClientRect().height + padding}px`;
    };
    updateFooterSpace();
    sourceConfigFooter = new ResizeObserver(updateFooterSpace);
    sourceConfigFooter.observe(footer);
    $('#close-source-config-bottom').addEventListener(
      'click',
      requestCloseSourceConfig,
    );
  } catch {
    if (request !== sourceConfigRequest || !sourceConfigDialog.open) return;
    $('[data-source-config-body]').innerHTML =
      `<h2 id="source-config-title">${escape(source.name)}</h2><p role="alert" class="settings-error">${t('config.readFailed')}</p><button type="button" class="button secondary" data-config-retry>${t('llm.retry')}</button>`;
    $('[data-config-retry]').addEventListener(
      'click',
      () => void openSourceConfig(source.id),
    );
  } finally {
    if (sourceConfigRead === controller) sourceConfigRead = undefined;
  }
}
async function saveSourceConfig() {
  const sourceId = sourceConfigSourceId;
  const request = sourceConfigRequest;
  const form =
    sourceConfigDialog.querySelector<HTMLFormElement>('.config-form');
  if (!sourceId || !form || form.dataset.saving) return;
  const button = form.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  )!;
  const feedback = form.querySelector<HTMLElement>('[data-config-error]')!;
  const status = form.querySelector<HTMLElement>('[data-config-status]')!;
  const review = form.querySelector<HTMLAnchorElement>('[data-config-review]')!;
  const ownsForm = () =>
    request === sourceConfigRequest &&
    sourceConfigDialog.open &&
    form.isConnected;
  const showError = (message: string, focus?: HTMLElement) => {
    feedback.textContent = message;
    feedback.hidden = false;
    if (focus) {
      focus.scrollIntoView({ block: 'nearest' });
      focus.focus({ preventScroll: true });
    } else if (document.activeElement === status) {
      feedback.tabIndex = -1;
      feedback.scrollIntoView({ block: 'nearest' });
      feedback.focus({ preventScroll: true });
    }
  };
  feedback.hidden = true;
  status.hidden = true;
  const browser = form.querySelector<HTMLSelectElement>(
    '#source-browser-provider',
  );
  const scheduleGroup = form.querySelector<HTMLInputElement>(
    '#source-schedule-group',
  );
  let config: unknown, dependencies: unknown;
  for (const selector of ['#source-config-json', '#source-dependencies']) {
    const field = form.querySelector<HTMLTextAreaElement>(selector)!;
    try {
      const value: unknown = JSON.parse(field.value);
      const object =
        value && typeof value === 'object' && !Array.isArray(value);
      if (
        !object ||
        (selector === '#source-dependencies' &&
          Object.values(value).some((version) => typeof version !== 'string'))
      ) {
        form.querySelector<HTMLDetailsElement>('.config-advanced')!.open = true;
        showError(
          t(
            selector === '#source-dependencies'
              ? 'config.dependenciesInvalid'
              : 'config.objectRequired',
          ),
          field,
        );
        return;
      }
      if (selector === '#source-config-json') config = value;
      else dependencies = value;
    } catch {
      form.querySelector<HTMLDetailsElement>('.config-advanced')!.open = true;
      showError(
        trReasoning(
          '高级配置中的 JSON 格式不正确，请检查后再保存。',
          'Check the JSON syntax in Advanced configuration before saving.',
        ),
        field,
      );
      return;
    }
  }
  const payload = {
    config,
    ...(browser ? { browserProvider: browser.value || null } : {}),
    ...(scheduleGroup
      ? { scheduleGroup: scheduleGroup.value.trim() || null }
      : {}),
    description: form.querySelector<HTMLTextAreaElement>('#source-description')!
      .value,
    contentKind: form.querySelector<HTMLSelectElement>('#source-content-kind')!
      .value,
    dependencies,
  };
  const lock = (locked: boolean) => {
    button.disabled = locked;
    for (const field of form.querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement
    >('input,textarea'))
      field.readOnly = locked;
    for (const field of form.querySelectorAll<HTMLSelectElement>('select'))
      field.disabled = locked;
    form.setAttribute('aria-busy', String(locked));
  };
  form.dataset.saving = 'true';
  lock(true);
  status.textContent = t('config.saving');
  status.hidden = false;
  status.scrollIntoView({ block: 'nearest' });
  status.focus({ preventScroll: true });
  try {
    const saved = await api<SourceConfigRecord>(
      `/sources/${sourceId}`,
      'PUT',
      payload, undefined, sourceConfigRevision,
    );
    if (!isSourceConfigRecord(saved, sourceId))
      throw new TypeError(t('config.unconfirmed'));
    delete form.dataset.unconfirmed;
    state.sources = state.sources.map((source) =>
      source.id === saved.id &&
      Date.parse(source.updatedAt) <= Date.parse(saved.updatedAt)
        ? {
            ...source,
            ...sourceConfigFields(saved),
            ...(saved.nextRunAt ? { nextRunAt: saved.nextRunAt } : {}),
          }
        : source,
    );
    renderOverview();
    if (ownsForm()) closeSourceConfig();
    toast(t('toast.configSaved', { name: saved.name }));
    await refresh();
    if (!state.online)
      toast(t('config.savedRefreshFailed', { name: saved.name }));
  } catch (error) {
    if (!ownsForm()) return;
    const knownBusy =
      error instanceof ApiError &&
      ['SOURCE_BUSY', 'REPAIR_BUSY'].includes(error.code ?? '');
    const missing =
      error instanceof ApiError && error.code === 'SOURCE_NOT_FOUND';
    const invalid =
      error instanceof ApiError &&
      ['INVALID_SOURCE', 'INVALID_ARGUMENT', 'BODY_TOO_LARGE'].includes(
        error.code ?? '',
      );
    if (!knownBusy && !missing && !invalid) form.dataset.unconfirmed = 'true';
    review.hidden = !form.dataset.unconfirmed;
    showError(
      form.dataset.unconfirmed
        ? t('config.unconfirmed')
        : t(
            knownBusy
              ? 'config.busy'
              : missing
                ? 'config.notFound'
                : error instanceof ApiError && error.code === 'BODY_TOO_LARGE'
                  ? 'config.tooLarge'
                  : 'config.invalid',
          ),
    );
    status.hidden = true;
  } finally {
    delete form.dataset.saving;
    lock(false);
  }
}

function showChat(show: boolean) {
  if (show && !applications.view('chat.workspace')) {
    navigatePlatform('applications');
    return;
  }
  leaveTopicWorkspace();
  leaveTaskWorkspace();
  leaveResearchWorkspace();
  $('#tasks-page').hidden = true;
  $('#nav-tasks').classList.remove('active');
  $('#collection-view').hidden = show;
  $('#settings-page').hidden = true;
  $('#chat-page').hidden = !show;
  $('#nav-chat').classList.toggle('active', show);
  $('#nav-settings').classList.remove('active');
  $('#nav-all').classList.toggle('active', !show);
  platformNavigation.setPage(
    show ? 'chat' : 'sources',
    show ? t('nav.chat') : t('nav.all'),
  );

  if (show) {
    void loadConversations().then(() => loadChatHistory());
    renderChat();
  } else if (!state.overviewLoaded) {
    void refresh();
  }
}
const conversationKinds = ['internal_chat', 'auto_repair'] as const;
const historyPageSize = 40;

function createConversationList() {
  return {
    items: [] as ChatConversation[],
    query: '',
    status: '',
    loading: false,
    loaded: false,
    more: false,
    error: false,
    request: 0,
    scroll: 0,
    searchTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  };
}
const conversationLists = {
  internal_chat: createConversationList(),
  auto_repair: createConversationList(),
};
const deletingConversations = new Set<string>();
let chatBeforeRepairs:
  { conversationId?: string; sessionKey: string } | undefined;
let lastRepairId: string | undefined;
let lastConversationMarkup = '';

function rememberConversation(item: ChatConversation) {
  const index = chatState.conversations.findIndex(({ id }) => item.id === id);
  if (index === -1) chatState.conversations.push(item);
  else chatState.conversations[index] = item;
  const session = chatSessions.get(item.id);
  if (session) {
    session.kind = item.kind;
    session.title = conversationTitle(item);
    if (item.purpose === 'topic') session.purpose = 'topic';
  }
}

async function loadConversationList(
  kind: ChatConversation['kind'],
  append = false,
) {
  if (kind==='auto_repair' && !applications.view('chat.repairs')) return;
  const list = conversationLists[kind];
  if (list.loading) return;
  const request = ++list.request;
  const offset = append ? list.items.length : 0;
  const limit = append
    ? historyPageSize
    : Math.max(historyPageSize, list.items.length);
  const params = new URLSearchParams({ kind });
  if (list.query) params.set('q', list.query);
  if (list.status) params.set('repairOutcome', list.status);
  list.loading = true;
  list.error = false;
  renderConversations();
  try {
    // Refresh the loaded range in place so polling keeps both scroll and older pages.
    const items: ChatConversation[] = [];
    let more = false;
    do {
      const size = Math.min(200, limit + 1 - items.length);
      params.set('limit', String(size));
      params.set('offset', String(offset + items.length));
      const page = await api<{ items: ChatConversation[] }>(
        `/agent/conversations?${params}`,
      );
      if (request !== list.request) return;
      items.push(...page.items);
      more = page.items.length === size;
    } while (more && items.length <= limit);
    const matched = items.slice(0, limit).filter((item) => item.kind === kind);
    list.items = [
      ...new Map(
        [...(append ? list.items : []), ...matched].map((item) => [
          item.id,
          item,
        ]),
      ).values(),
    ];
    list.loaded = true;
    list.more = items.length > limit;
    for (const item of matched) rememberConversation(item);
    if (
      kind === 'auto_repair' &&
      applications.view('chat.repairs') &&
      !taskWorkspaceActive &&
      matched.some(({ id }) => id === chatState.conversationId)
    )
      chatState.mode = 'auto_repair';
  } catch {
    if (request === list.request) list.error = true;
  } finally {
    if (request === list.request) {
      list.loading = false;
      renderConversations();
      syncChatNote();
      syncChatControls();
    }
  }
}

async function loadConversations() {
  if (!applications.view('chat.workspace')) return;
  await Promise.all(
    conversationKinds.map((kind) => loadConversationList(kind)),
  );
}

function conversationTitle(item: ChatConversation) {
  const title = item.title || t('conv.untitled');
  if (item.kind !== 'auto_repair') return title;
  const name = item.sourceName?.trim();
  // Older repair titles embed the raw source id instead of its name.
  return name && item.sourceId ? title.replace(item.sourceId, name) : title;
}

function conversationStatusLabel(item: ChatConversation, status = item.status) {
  const labels = {
    running: ['进行中', 'In progress'],
    completed: ['已结束', 'Finished'],
    failed: ['未成功', 'Unsuccessful'],
    aborted: ['已中止', 'Stopped'],
  } as const;
  return chatCopy(labels[status]);
}

function conversationPeriod(value: string) {
  const date = new Date(value);
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === now.toDateString())
    return chatCopy(['今天', 'Today']);
  if (date.toDateString() === yesterday.toDateString())
    return chatCopy(['昨天', 'Yesterday']);
  if (Number.isNaN(date.getTime())) return chatCopy(['更早', 'Earlier']);
  return new Intl.DateTimeFormat(locale(), {
    month: 'long',
    ...(now.getFullYear() === date.getFullYear() ? {} : { year: 'numeric' }),
  }).format(date);
}

function renderConversations() {
  const kind = chatState.mode;
  const data = conversationLists[kind];
  const repairs = kind === 'auto_repair';
  const panel = $('#chat-conversations');
  panel.setAttribute(
    'aria-label',
    repairs ? applications.entryTitle('chat.repairs')??t('conv.groupRepair') : t('conv.groupChat'),
  );
  for (const button of document.querySelectorAll<HTMLElement>(
    '[data-chat-mode]',
  ))
    button.setAttribute(
      'aria-pressed',
      String(!histories.chatActive() && button.dataset.chatMode === kind),
    );
  const search = $<HTMLInputElement>('#chat-history-search');
  const searchLabel = repairs
    ? chatCopy(['搜索修复或来源', 'Search repairs or sources'])
    : chatCopy(['搜索会话', 'Search chats']);
  search.placeholder = searchLabel;
  search.setAttribute('aria-label', searchLabel);
  if (search.value.trim() !== data.query) search.value = data.query;
  const status = $<HTMLSelectElement>('#chat-repair-status');
  status.hidden = !repairs;
  status.value = conversationLists.auto_repair.status;

  const list = $('[data-conversation-list]');
  const previousKind = list.dataset.kind as
    ChatConversation['kind'] | undefined;
  if (previousKind && previousKind !== kind)
    conversationLists[previousKind].scroll = list.scrollTop;
  let period = '';
  const dateTime = new Intl.DateTimeFormat(locale(), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const clock = new Intl.DateTimeFormat(locale(), {
    hour: '2-digit',
    minute: '2-digit',
  });
  const titles = new Map<string, number>();
  for (const item of data.items) {
    const title = conversationTitle(item);
    titles.set(title, (titles.get(title) ?? 0) + 1);
  }
  const html = data.items
    .map((item) => {
      const group = conversationPeriod(item.createdAt ?? item.updatedAt);
      const heading =
        group === period
          ? ''
          : `<h3 class="chat-history-period">${escape(group)}</h3>`;
      period = group;
      const active = item.id === chatState.conversationId;
      const status = chatSessions.get(item.id)?.busy ? 'running' : item.status;
      const outcome =
        item.repairOutcome ??
        (status === 'failed' && item.executionStarted === false
          ? 'not_started'
          : undefined);
      const label = outcome
        ? t(repairOutcomeLabels[outcome])
        : conversationStatusLabel(item, status);
      const title = conversationTitle(item);
      const repeatedTitle = (titles.get(title) ?? 0) > 1;
      const records = repeatedTitle
        ? t('conv.recordCount', { count: number(item.messageCount) })
        : '';
      const timestamp = new Date(item.updatedAt);
      const fullDate = Number.isNaN(timestamp.getTime())
        ? ''
        : timestamp.toLocaleString(locale(), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const subtitle = Number.isNaN(timestamp.getTime())
        ? ''
        : (timestamp.toDateString() ===
            new Date(item.createdAt ?? item.updatedAt).toDateString() &&
          (group === chatCopy(['今天', 'Today']) ||
            group === chatCopy(['昨天', 'Yesterday']))
            ? clock
            : dateTime
          ).format(timestamp);
      return (
        heading +
        `<div class="chat-conv-row${active ? ' active' : ''}">
      <button type="button" class="chat-conv" data-conversation="${escape(item.id)}"${active ? ' aria-current="true"' : ''} title="${escape([title, fullDate, records].filter(Boolean).join(' · '))}">
        <span class="chat-conv-title">${escape(title)}</span>
        <span class="chat-conv-meta">
          ${repairs || status !== 'completed' ? `<span class="chat-repair-status" data-status="${escape(outcome ?? status)}">${escape(label)}</span>` : ''}
          ${repairs && item.sourceName && !title.includes(item.sourceName) ? `<span>${escape(item.sourceName)}</span>` : ''}
          <time datetime="${escape(item.updatedAt)}" title="${escape(fullDate)}">${escape(subtitle)}</time>
          ${records ? `<span>${escape(records)}</span>` : ''}
        </span>
      </button>
      <button type="button" class="chat-icon-button chat-conv-more" data-conversation-menu="${escape(item.id)}" aria-controls="chat-conversation-menu" aria-expanded="false" aria-label="${escape(chatCopy(['更多操作', 'More actions']) + ' · ' + title)}">${icon('more')}</button>
    </div>`
      );
    })
    .join('');
  const empty =
    !html && !data.error
      ? `<p class="chat-conv-empty" role="status">${data.loading || !data.loaded ? chatCopy(['正在加载记录…', 'Loading records…']) : data.query || data.status ? chatCopy(['没有匹配的记录', 'No matching records']) : t(repairs ? 'conv.emptyRepair' : 'conv.empty')}</p>`
      : '';
  const footer = data.error
    ? `<div class="chat-history-footer"><p role="status">${chatCopy(['暂时无法加载记录', 'Could not load records'])}</p><button type="button" data-chat-list-refresh>${t('chat.retry')}</button></div>`
    : data.more
      ? `<div class="chat-history-footer"><button type="button" data-chat-list-more aria-disabled="${data.loading}">${data.loading ? chatCopy(['正在加载…', 'Loading…']) : chatCopy(['加载更多', 'Load more'])}</button></div>`
      : '';
  const markup = html + empty + footer;
  if (previousKind === kind && lastConversationMarkup === markup) return;
  const popover = $('#chat-conversation-menu');
  const focused = popover.contains(document.activeElement)
    ? menuTrigger
    : (document.activeElement as HTMLElement | null);
  const row = focused?.closest<HTMLElement>('.chat-conv-row');
  const focusedId = row?.querySelector<HTMLElement>('[data-conversation]')
    ?.dataset.conversation;
  const scroll = previousKind === kind ? list.scrollTop : data.scroll;
  const previousIds = new Set(
    [...list.querySelectorAll<HTMLElement>('[data-conversation]')].map(
      (button) => button.dataset.conversation,
    ),
  );
  if (popover.matches(':popover-open')) popover.hidePopover();
  list.dataset.kind = kind;
  lastConversationMarkup = markup;
  list.innerHTML = markup;
  list.scrollTop = scroll;
  if (focusedId) {
    const escaped = CSS.escape(focusedId);
    list
      .querySelector<HTMLElement>(
        focused?.classList.contains('chat-conv-more')
          ? `[data-conversation-menu="${escaped}"]`
          : `[data-conversation="${escaped}"]`,
      )
      ?.focus({ preventScroll: true });
  } else if (
    focused?.matches('[data-chat-list-more], [data-chat-list-refresh]')
  ) {
    const next = [
      ...list.querySelectorAll<HTMLElement>('[data-conversation]'),
    ].find((button) => !previousIds.has(button.dataset.conversation));
    if (next && !data.loading) next.focus();
    else
      (
        list.querySelector<HTMLElement>(
          '[data-chat-list-more], [data-chat-list-refresh]',
        ) ?? list.querySelector<HTMLElement>('[data-conversation]')
      )?.focus({ preventScroll: true });
  }
}

function syncChatHistoryToggle() {
  const sidebar = $('.chat-sidebar');
  const open = matchMedia('(max-width: 900px)').matches
    ? sidebar.hasAttribute('data-history-open')
    : !sidebar.hasAttribute('data-history-collapsed');
  const toggle = $('#chat-history-toggle');
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute(
    'aria-label',
    open
      ? chatCopy(['收起记录列表', 'Collapse record list'])
      : chatCopy(['展开记录列表', 'Expand record list']),
  );
  if (!open && $('#chat-history-panel').contains(document.activeElement))
    toggle.focus({ preventScroll: true });
}
function setDesktopHistoryCollapsed(collapsed: boolean) {
  const list = $('#chat-messages');
  const restore = chatReadingAnchor(list, true);
  const followBottom =
    list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  activeSession().followBottom = followBottom;
  $('.chat-sidebar').toggleAttribute('data-history-collapsed', collapsed);
  syncChatHistoryToggle();
  if (followBottom) list.scrollTop = list.scrollHeight;
  else restore();
  syncChatJump();
}
function setChatHistoryOpen(open: boolean) {
  $('.chat-sidebar').toggleAttribute('data-history-open', open);
  if (open && !matchMedia('(max-width: 900px)').matches)
    setDesktopHistoryCollapsed(false);
  syncChatHistoryToggle();
}

function openChatMode(kind: ChatConversation['kind']) {
  histories.resetChat();
  if (kind !== chatState.mode) {
    const from = chatState.mode;
    if (from === 'internal_chat') {
      activeSession().draft = $<HTMLTextAreaElement>('#chat-input').value;
      chatBeforeRepairs = {
        conversationId: chatState.conversationId,
        sessionKey: chatState.sessionKey,
      };
    } else lastRepairId = chatState.conversationId;
    chatState.mode = kind;
    nextRepairListRefresh = Date.now() + 10_000;
    const id =
      kind === 'auto_repair' ? lastRepairId : chatBeforeRepairs?.conversationId;
    chatState.conversationId = id;
    chatState.sessionKey =
      id ??
      (kind === 'internal_chat' ? chatBeforeRepairs?.sessionKey : undefined) ??
      draftChatKey();
    if (id) localStorage.setItem('omniweaver.chatConversation', id);
    else localStorage.removeItem('omniweaver.chatConversation');
    $('#chat-messages').replaceChildren();
    restoreChatDraft();
    renderChat();
    if (id) void loadChatHistory();
  }
  setChatHistoryOpen(true);
  renderConversations();
  void loadConversationList(kind);
}

function changeHistoryFilters() {
  const kind = chatState.mode;
  const list = conversationLists[kind];
  const query = $<HTMLInputElement>('#chat-history-search').value.trim();
  const status =
    kind === 'auto_repair'
      ? $<HTMLSelectElement>('#chat-repair-status').value
      : '';
  if (query === list.query && status === list.status) return;
  const delay = query !== list.query;
  Object.assign(list, {
    query,
    status,
    items: [],
    loaded: false,
    loading: false,
    more: false,
    error: false,
  });
  ++list.request;
  renderConversations();
  $('[data-conversation-list]').scrollTop = 0;
  clearTimeout(list.searchTimer);
  if (delay)
    list.searchTimer = setTimeout(() => void loadConversationList(kind), 220);
  else void loadConversationList(kind);
}

function repairPromptOf(content: unknown): RepairPrompt | undefined {
  if (!content || typeof content !== 'object' || !('repairPrompt' in content))
    return undefined;
  const value = (content as { repairPrompt?: unknown }).repairPrompt;
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const system = typeof record.system === 'string' ? record.system : '';
  const user = typeof record.user === 'string' ? record.user : '';
  if (!system && !user) return undefined;
  return {
    system,
    user,
    tools: Array.isArray(record.tools)
      ? record.tools.filter((tool): tool is string => typeof tool === 'string')
      : [],
  };
}
function storedChatMessage(
  role: string,
  content: unknown,
  id: string,
): ChatMessage | undefined {
  if (content && typeof content === 'object' && 'uiMessage' in content) {
    const candidate = (content as { uiMessage?: unknown }).uiMessage;
    if (
      candidate &&
      typeof candidate === 'object' &&
      typeof (candidate as { id?: unknown }).id === 'string' &&
      ((candidate as { role?: unknown }).role === 'user' ||
        (candidate as { role?: unknown }).role === 'assistant') &&
      Array.isArray((candidate as { parts?: unknown }).parts)
    )
      return candidate as ChatMessage;
  }
  if (role !== 'user' && role !== 'assistant') return undefined;
  const text = storedText(role, content);
  const model =
    content &&
    typeof content === 'object' &&
    typeof (content as { model?: unknown }).model === 'string'
      ? (content as { model: string }).model
      : undefined;
  return {
    id,
    role,
    parts: text ? [{ type: 'text', text }] : [],
    ...(model ? { metadata: { model } } : {}),
  };
}
/** Render legacy repair records alongside the current UIMessage traces. */
function storedText(role: 'user' | 'assistant', content: unknown): string {
  const record =
    content && typeof content === 'object' && !Array.isArray(content)
      ? (content as Record<string, unknown>)
      : undefined;
  if (record && typeof record.text === 'string') return record.text;
  if (
    record &&
    (role === 'assistant'
      ? 'outcome' in record || 'diagnosis' in record
      : 'failureCode' in record || 'failureMessage' in record)
  ) {
    const lines: string[] = [];
    if (role === 'user') {
      const code =
        typeof record.failureCode === 'string' ? record.failureCode : '';
      const message =
        typeof record.failureMessage === 'string' ? record.failureMessage : '';
      lines.push(`**${t('conv.repairFailure')}**${code ? ` \`${code}\`` : ''}`);
      if (message) lines.push(message);
    } else {
      const outcome =
        typeof record.outcome === 'string'
          ? record.outcome
          : typeof record.status === 'string'
            ? record.status
            : '';
      const diagnosis =
        typeof record.diagnosis === 'string' ? record.diagnosis : '';
      const meaning =
        outcome === 'candidate'
          ? t('conv.repairOutcomeCandidate')
          : outcome === 'needs_user'
            ? t('conv.repairOutcomeNeedsUser')
            : outcome === 'unfixable'
              ? t('conv.repairOutcomeUnfixable')
              : outcome === 'succeeded'
                ? t('status.succeeded')
                : outcome === 'failed'
                  ? t('status.failed')
                  : '';
      lines.push(
        `**${t('conv.repairOutcome')}**${outcome ? ` \`${outcome}\`${meaning ? ` ${meaning}` : ''}` : ''}`,
      );
      if (diagnosis)
        lines.push(`**${t('conv.repairDiagnosis')}**\n\n${diagnosis}`);
      if (typeof record.code === 'string')
        lines.push(`\`\`\`ts\n${record.code}\n\`\`\``);
      if (typeof record.committed === 'boolean')
        lines.push(
          t(record.committed ? 'conv.repairSaved' : 'conv.repairNotSaved'),
        );
      if (typeof record.runId === 'string')
        lines.push(`${t('conv.repairRun')}：\`${record.runId}\``);
    }
    return lines.join('\n\n');
  }
  if (record && typeof record.content === 'string') return record.content;
  return typeof content === 'string' ? content : '';
}
function applyChatHistory(
  session: ChatSession,
  value: ChatHistoryReply,
  conversationId: string,
) {
  if (value.purpose === 'topic') session.purpose = 'topic';
  if (value.id && value.kind && value.status) {
    const { messages: _messages, ...summary } = value;
    rememberConversation(summary as ChatConversation);
  } else if (value.kind) session.kind = value.kind;
  if (
    !taskWorkspaceActive &&
    activeSession() === session &&
    session.kind === 'auto_repair' && applications.view('chat.repairs')
  ) {
    chatState.mode = 'auto_repair';
    renderConversations();
  }
  const messages: ChatMessage[] = [];
  let prompt: RepairPrompt | undefined;
  for (const [index, message] of session.history!.records.entries()) {
    const recorded = repairPromptOf(message.content);
    if (recorded) {
      prompt = recorded;
      continue;
    }
    const converted = storedChatMessage(
      message.role,
      message.content,
      message.id ?? `${conversationId}:${index}`,
    );
    if (converted) messages.push(converted);
  }
  const conversation = value.kind
    ? value
    : chatState.conversations.find((item) => item.id === conversationId);
  session.messages =
    conversation?.kind === 'auto_repair'
      ? repairTurns<ChatMetadata>(
          session.history!.records,
          {
            id: conversationId,
            sourceId: conversation.sourceId,
            status: conversation.status ?? 'completed',
            executionStarted: conversation.executionStarted,
            historyComplete: session.history!.start === 0,
          },
          (content, role) =>
            storedText(role === 'user' ? 'user' : 'assistant', content),
          session.history!.repairIds,
        )
      : messages;
  session.prompt = prompt;
  if (
    session.errorCode === 'CONVERSATION_TURN_RECORDED' &&
    messages.some((message) => message.id === session.retryTurn?.id)
  ) {
    session.error = '';
    session.errorCode = undefined;
    session.retryText = undefined;
    session.retryTurn = messages.find(
      (message) => message.id === session.retryTurn?.id,
    );
  }
  if (
    session.recovery === 'following' &&
    value.status &&
    value.status !== 'running'
  )
    session.recovery = undefined;
  session.loaded = true;
}
async function loadChatHistory(refreshRepair = false) {
  if (!applications.view('chat.workspace')) return;
  const session = activeSession();
  const recoveryTrigger =
    document.activeElement instanceof HTMLElement &&
    document.activeElement.matches('[data-chat-history-retry]')
      ? document.activeElement
      : undefined;
  // A live stream owns its messages; reloading would drop in-flight parts.
  // Repair records are read-only and keep growing, so always refetch them.
  const reload =
    !session.loaded ||
    refreshRepair ||
    isRepairConversation() ||
    session.messages.some(
      (message) => message.metadata?.status === 'running',
    ) ||
    chatState.conversations.find((item) => item.id === chatState.conversationId)
      ?.status === 'running';
  if (!session.busy && !session.historyLoading && reload) {
    if (!chatState.conversationId) {
      session.messages = [];
      session.prompt = undefined;
      session.loaded = true;
    } else {
      const conversationId = chatState.conversationId;
      session.historyLoading = true;
      session.historyError = undefined;
      if (!session.loaded) renderChat();
      try {
        const signal = AbortSignal.timeout(15_000);
        let value = await api<ChatHistoryReply>(
          `/agent/conversations/${conversationId}`,
          'GET',
          undefined,
          signal,
        );
        if (value.id && value.id !== conversationId)
          throw new Error('Conversation identity mismatch');
        const total = value.messageCount ?? value.messages.length;
        const previous = session.history;
        const retain =
          previous && total >= previous.start + previous.records.length;
        const running = retain
          ? previous.records.findIndex((record) => {
              const content = record.content as {
                uiMessage?: { metadata?: { status?: string } };
              } | null;
              return content?.uiMessage?.metadata?.status === 'running';
            })
          : -1;
        const start = retain
          ? Math.max(
              previous.start,
              Math.min(
                previous.start + previous.records.length - 1,
                Math.max(0, total - 200),
                running >= 0 ? previous.start + running : total,
              ),
            )
          : Math.max(0, total - 200);
        const fresh: ChatHistoryRecord[] = [];
        if (start === 0 && value.messages.length >= total)
          fresh.push(...value.messages.slice(0, total));
        else
          for (let offset = start; offset < total; offset += 200) {
            value = await api<ChatHistoryReply>(
              `/agent/conversations/${conversationId}?limit=${Math.min(200, total - offset)}&offset=${offset}`,
              'GET',
              undefined,
              signal,
            );
            if (value.id && value.id !== conversationId)
              throw new Error('Conversation identity mismatch');
            const records = value.messages.slice(
              0,
              Math.min(200, total - offset),
            );
            if (records.length !== Math.min(200, total - offset))
              throw new Error('Incomplete conversation page');
            fresh.push(...records);
          }
        if (chatSessions.get(conversationId) !== session) return;
        session.history = {
          start: retain ? previous.start : start,
          total: value.messageCount ?? total,
          records: [
            ...(retain
              ? previous.records.slice(0, start - previous.start)
              : []),
            ...fresh,
          ],
          earlier: retain ? previous.earlier : undefined,
          repairIds: previous?.repairIds ?? new Map(),
        };
        applyChatHistory(session, value, conversationId);
      } catch (error) {
        if (chatSessions.get(conversationId) !== session) return;
        if (
          error instanceof ApiError &&
          error.code === 'CONVERSATION_NOT_FOUND'
        ) {
          forgetConversation(conversationId);
          if (chatState.conversationId === conversationId) {
            chatState.conversationId = undefined;
            chatState.sessionKey = draftChatKey();
            localStorage.removeItem('omniweaver.chatConversation');
            restoreChatDraft();
            renderChat();
          }
          renderConversations();
        } else if (!session.loaded) {
          if (session.errorCode === 'CONVERSATION_TURN_RECORDED')
            session.error = t('chat.savedReadFailed');
          session.historyError = chatCopy([
            '暂时无法读取这条记录。',
            'This record could not be loaded.',
          ]);
        }
      } finally {
        session.historyLoading = false;
      }
    }
  }
  if (activeSession() === session) {
    renderChat();
    if (recoveryTrigger && document.activeElement === document.body)
      ($('#chat-messages [data-chat-history-retry]') ?? $('#chat-input')).focus(
        { preventScroll: true },
      );
  }
}
async function loadEarlierChatHistory(trigger: HTMLElement) {
  const session = activeSession();
  const conversationId = chatState.conversationId;
  const history = session.history;
  if (
    !conversationId ||
    !history?.start ||
    session.historyLoading ||
    session.busy
  )
    return;
  const list = $('#chat-messages');
  const start = Math.max(0, history.start - 200);
  const limit = history.start - start;
  session.historyLoading = true;
  history.earlier = 'loading';
  session.followBottom = false;
  const wasAtTop = list.scrollTop < 8;
  renderChat(true);
  if (wasAtTop) list.scrollTop = 0;
  try {
    const value = await api<ChatHistoryReply>(
      `/agent/conversations/${conversationId}?limit=${limit}&offset=${start}`,
      'GET',
      undefined,
      AbortSignal.timeout(15_000),
    );
    if (
      chatSessions.get(conversationId) !== session ||
      session.history !== history
    )
      return;
    if (
      (value.id && value.id !== conversationId) ||
      value.messages.length !== limit
    )
      throw new Error('Incomplete conversation page');
    history.records.unshift(...value.messages);
    history.start = start;
    history.total = value.messageCount ?? history.total;
    history.earlier = 'loaded';
    applyChatHistory(session, value, conversationId);
  } catch {
    if (
      chatSessions.get(conversationId) === session &&
      session.history === history
    )
      history.earlier = 'error';
  } finally {
    session.historyLoading = false;
    if (activeSession() === session) {
      const ownsFocus =
        document.activeElement === trigger ||
        document.activeElement === document.body;
      const staysAtTop = list.scrollTop < 8 && ownsFocus;
      renderChat(true);
      if (staysAtTop) list.scrollTop = 0;
      if (ownsFocus) {
        const first = list.querySelector<HTMLElement>('[data-message]');
        const next =
          list.querySelector<HTMLElement>(
            '[data-chat-earlier]:not([hidden])',
          ) ??
          first?.querySelector<HTMLElement>('.chat-text p') ??
          first?.querySelector<HTMLElement>('summary, .chat-role');
        if (next) {
          if (!next.matches('button, summary')) next.tabIndex = -1;
          next.focus({ preventScroll: true });
          if (staysAtTop) next.scrollIntoView({ block: 'nearest' });
        }
      }
    }
  }
}
async function selectConversation(id: string) {
  activeSession().draft = $<HTMLTextAreaElement>('#chat-input').value;
  setChatHistoryOpen(false);
  if (id === chatState.conversationId) {
    if (activeSession().historyError) await loadChatHistory();
    return;
  }
  chatState.conversationId = id;
  chatState.sessionKey = id;
  localStorage.setItem('omniweaver.chatConversation', id);
  const session = activeSession();
  const summary = chatState.conversations.find((item) => item.id === id);
  session.kind = summary?.kind ?? chatState.mode;
  session.title = summary && conversationTitle(summary);
  if (summary?.purpose === 'topic') session.purpose = 'topic';
  session.followBottom = true;
  $('#chat-messages').replaceChildren();
  restoreChatDraft();
  renderConversations();
  renderChat();
  if (matchMedia('(max-width: 900px)').matches)
    $('#chat-heading-title').focus({ preventScroll: true });
  await loadChatHistory();
}
const reportApi = <T>(path: string, options?: RequestInit) =>
  api<T>(
    path,
    options?.method ?? 'GET',
    options?.body ? JSON.parse(String(options.body)) : undefined,
    options?.signal ?? undefined,
    new Headers(options?.headers).get('if-match')?.slice(1,-1),
  );
const settingsSections = [
  'auth',
  'language',
  'reports',
  'llm',
  'ai-usage',
  'repair',
  'proxy',
  'storage',
];
let reportWorkspace: ReportWorkspace | undefined;
let storageWorkspace: StorageWorkspace | undefined;
let aiUsageWorkspace: AiUsageWorkspace | undefined;
let storageStatusLoading = false;
async function refreshStorageStatus() {
  if (document.hidden || storageStatusLoading || !applications.enabled('collection')) return;
  storageStatusLoading = true;
  const alert = $('#storage-alert');
  try {
    const result = await api<{ volume: { blocked: boolean } | null }>(
      '/storage/status',
    );
    if (result.volume) {
      alert.hidden = !result.volume.blocked;
      alert.querySelector('small')!.hidden = true;
    } else if (!alert.hidden) {
      alert.querySelector('small')!.hidden = false;
      alert.querySelector('small')!.textContent = t('storage.alertStale');
    }
  } catch {
    if (!alert.hidden) {
      alert.querySelector('small')!.hidden = false;
      alert.querySelector('small')!.textContent = t('storage.alertStale');
    }
  } finally {
    storageStatusLoading = false;
  }
}
let settingsSection =
  settingsSections.find(
    (key) => location.hash.replace(/^#settings[-/]/, '').split('?')[0] === key,
  ) || 'auth';
function revealSettingsSection() {
  if ($('#settings-page').hidden) return;
  const tab = $(`#settings-tab-${settingsSection}`);
  const nav = tab.parentElement!;
  const visible = nav.getBoundingClientRect();
  const selected = tab.getBoundingClientRect();
  if (selected.left < visible.left + 6)
    nav.scrollLeft += selected.left - visible.left - 6;
  else if (selected.right > visible.right - 6)
    nav.scrollLeft += selected.right - visible.right + 6;
}
window.addEventListener('resize', revealSettingsSection);
function selectSettingsSection(key: string, opening = false) {
  if (!settingsSections.includes(key)) return;
  if ($('#settings-tab-' + key).hidden) key = applications.view('settings.models') ? 'llm' : 'language';
  if (!opening && key === 'auth' && !authState.loading && !authState.sites.length && !authState.error)
    void loadAuth();
  if (key !== 'llm')
    Object.values(modelPickers).forEach((picker) => picker.close());
  settingsSection = key;
  document
    .querySelectorAll<HTMLButtonElement>('[data-settings-section]')
    .forEach((tab) => {
      const active = tab.dataset.settingsSection === key;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      $(`#settings-${tab.dataset.settingsSection}`).hidden = !active;
    });
  if (key !== 'reports' || !reportLocation())
    history.replaceState(null, '', `#settings/${key}`);
  revealSettingsSection();
  if (key === 'ai-usage') {
    aiUsageWorkspace ??= new AiUsageWorkspace(
      $('#settings-ai-usage'),
      api,
      escape,
    );
    void aiUsageWorkspace.refresh();
  }
  if (key === 'llm') {
    if (llmState.loaded) renderLlm();
  }
  if (key === 'reports') {
    reportWorkspace ??= new ReportWorkspace(
      $('#settings-reports'),
      reportApi,
      refresh,
      escape,
    );
    void reportWorkspace.show();
  }
  if (key === 'storage') {
    storageWorkspace ??= new StorageWorkspace(
      $('#settings-storage'),
      api,
      escape,
      async (id, trigger) => {
        try {
          const [item, preview] = await Promise.all([
            api<StoredItem>(`/items/${encodeURIComponent(id)}`),
            api<ItemDeletionPreview>(
              `/items/${encodeURIComponent(id)}/deletion-preview`,
            ),
          ]);
          if (
            trigger.isConnected &&
            !$('#settings-page').hidden &&
            settingsSection === 'storage'
          )
            confirmDeleteItem(item, trigger, preview);
        } catch (error) {
          toast(itemActionError(error), true);
        }
      },
    );
    void storageWorkspace.refresh(true);
  }
}
function syncSettingsDrafts() {
  for (const key of settingsSections) {
    const marker = document.querySelector<HTMLElement>(
      `#settings-tab-${key} .settings-draft`,
    );
    if (marker) {
      const unconfirmed = key === 'language' && languageState.unconfirmed !== undefined;
      marker.hidden = !unconfirmed && !document.querySelector(`#settings-${key} [data-edited]`);
      const tab = $(`#settings-tab-${key}`);
      if (marker.hidden) tab.removeAttribute('aria-description');
      else tab.setAttribute('aria-description', t(unconfirmed ? 'language.saveUnconfirmed' : 'settings.unsaved'));
    }
  }
}
function showSettings(show: boolean) {
  leaveTopicWorkspace();
  leaveTaskWorkspace();
  leaveResearchWorkspace();
  $('#tasks-page').hidden = true;
  $('#nav-tasks').classList.remove('active');
  $('#collection-view').hidden = show;
  $('#settings-page').hidden = !show;
  $('#chat-page').hidden = true;
  $('#nav-settings').classList.toggle('active', show);
  $('#nav-chat').classList.remove('active');
  $('#nav-all').classList.toggle('active', !show);
  platformNavigation.setPage(
    show ? 'settings' : 'sources',
    show ? t('settings.title') : t('nav.all'),
  );

  if (show) {
    selectSettingsSection(settingsSection, true);
    void loadSettings();
  } else if (/^#settings[-/]/.test(location.hash))
    history.replaceState(null, '', location.pathname + location.search);
}
let chatRenderFrame: number | undefined;
function scheduleChatRender() {
  if (chatRenderFrame !== undefined) return;
  chatRenderFrame = requestAnimationFrame(() => {
    chatRenderFrame = undefined;
    renderChat();
  });
}
function formatTokens(value: number | undefined) {
  if (!value) return '0';
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}
const sensitiveKey =
  /^(?:password|passwd|token|access_token|refresh_token|apiKey|api_key|authorization|cookie|cookies|secret|client_secret|device_code|code_verifier|otp|values|value)$/i;
function redactDisplay(value: unknown): unknown {
  if (typeof value === 'string')
    return value
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(
        /([?&](?:code|authcode|token|access_token|refresh_token|signature|x-amz-signature|key)=)[^&\s"'<>\)\]\\]+/gi,
        '$1[redacted]',
      )
      .replace(
        /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|cookie|authorization)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
        '$1[redacted]',
      );
  if (Array.isArray(value)) return value.map(redactDisplay);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        sensitiveKey.test(key) ? '[redacted]' : redactDisplay(item),
      ]),
    );
  return value;
}
function safeJson(value: unknown): string {
  if (value === undefined) return '';
  try {
    const redacted = redactDisplay(value);
    const text =
      typeof redacted === 'string'
        ? redacted
        : JSON.stringify(redacted, null, 2);
    return text.length > 6000
      ? `${text.slice(0, 6000)}\n${t('safeJson.truncated')}`
      : text;
  } catch {
    return String(value);
  }
}
function renderMarkdown(text: string, includeExternalMedia = true) {
  if (!includeExternalMedia) return managedMarkdown(text);
  const html = marked.parse(text, {
    async: false,
    gfm: true,
    breaks: true,
  }) as string;
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ['target', 'rel'],
    FORBID_TAGS: [
      'style',
      'iframe',
      'object',
      'embed',
      'form',
      'input',
      'button',
    ],
    FORBID_ATTR: ['style'],
  });
}
function isToolPart(part: ChatMessage['parts'][number]) {
  return part.type === 'dynamic-tool' || part.type.startsWith('tool-');
}
function isRepairObservation(part: ChatMessage['parts'][number]) {
  const tool = part as { type: string; toolName?: string; errorText?: string };
  return (
    isRepairConversation() &&
    applications.chatResult(tool.toolName ?? tool.type.slice(5)) === 'preview' &&
    Boolean(tool.errorText && repairCheckKind(tool.errorText) === 'diagnostic')
  );
}
function renderToolPart(part: ChatMessage['parts'][number]) {
  const value = part as unknown as {
    type: string;
    toolCallId?: string;
    toolName?: string;
    state?: string;
    input?: unknown;
    output?: unknown;
    errorText?: string;
    rawInput?: string;
  };
  const name =
    value.type === 'dynamic-tool'
      ? (value.toolName ?? 'tool')
      : value.type.slice('tool-'.length);
  const nestedName =
    name === 'platform_tool_call' &&
    value.input &&
    typeof value.input === 'object' &&
    typeof (value.input as { name?: unknown }).name === 'string'
      ? String((value.input as { name: string }).name)
      : name;
  const state = value.state ?? 'input-available';
  const status =
    state === 'output-available' || isRepairObservation(part)
      ? 'ok'
      : state === 'output-error' || state === 'output-denied'
        ? 'error'
        : 'running';
  const label = isRepairObservation(part)
    ? t('repair.observed')
    : status === 'ok'
      ? t('status.succeeded')
      : status === 'error'
        ? t('status.failed')
        : t('tool.running');
  const icon = status === 'ok' ? '✓' : status === 'error' ? '×' : '…';
  const input =
    value.input !== undefined
      ? safeJson(value.input)
      : value.rawInput !== undefined
        ? String(value.rawInput)
        : '';
  const output =
    state === 'output-available'
      ? safeJson(platformToolValue(value.output))
      : value.errorText
        ? String(value.errorText)
        : '';
  const translated = t(`tool.action.${nestedName}`);
  const title =
    translated === `tool.action.${nestedName}` ? nestedName : translated;
  let detail: unknown = platformToolValue(value.output);
  if (typeof detail === 'string') {
    try {
      detail = JSON.parse(detail);
    } catch {}
  }
  const record =
    detail && typeof detail === 'object'
      ? (detail as Record<string, unknown>)
      : {};
  const resultNote =
    typeof record.status === 'number'
      ? `HTTP ${record.status}`
      : Array.isArray(record.items)
        ? t('tool.returned', { count: record.items.length })
        : '';
  const images =
    value.output &&
    typeof value.output === 'object' &&
    'images' in value.output &&
    Array.isArray(value.output.images)
      ? value.output.images
          .flatMap((image) =>
            image &&
            typeof image.assetId === 'string' &&
            /^(?:[a-f0-9]{64}|[a-f0-9-]{36})$/.test(image.assetId)
              ? [
                  `<a href="/api/assets/${escape(image.assetId)}" target="_blank" rel="noreferrer"><img class="chat-tool-image" src="/api/assets/${escape(image.assetId)}" alt="${t('tool.image')}" loading="lazy"/></a>`,
                ]
              : [],
          )
          .join('')
      : '';
  return `<details class="chat-tool ${status}" data-key="tool:${escape(value.toolCallId ?? name)}"${status === 'error' ? ' open' : ''}><summary><span class="chat-tool-icon">${icon}</span><span class="chat-tool-name">${escape(title)}</span>${resultNote ? `<span class="chat-tool-result-note">${escape(resultNote)}</span>` : ''}<span class="chat-tool-state">${label}</span></summary><div class="chat-tool-body"><code class="chat-tool-code">${escape(nestedName)}</code>${input ? `<div class="chat-tool-section"><span>${t('tool.input')}</span><pre>${escape(input)}</pre></div>` : ''}${output ? `<div class="chat-tool-section"><span>${status === 'error' ? t('tool.error') : t('tool.output')}</span><pre>${escape(output)}</pre></div>` : ''}${images}</div></details>`;
}
function renderUsage(message: ChatMessage) {
  const usage = message.metadata?.usage;
  if (!usage) return '';
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cacheRead = usage.inputTokenDetails?.cacheReadTokens ?? 0;
  const cachePercent = input ? Math.round((cacheRead / input) * 100) : 0;
  return `<div class="chat-usage"><span title="${t('usage.inputTitle')}">↑ ${formatTokens(input)}</span><span title="${t('usage.outputTitle')}">↓ ${formatTokens(output)}</span><span title="${t('usage.cacheTitle')}">${t('usage.cache')} ${formatTokens(cacheRead)} (${cachePercent}%)</span>${message.metadata?.model ? `<span>${escape(message.metadata.model)}</span>` : ''}</div>`;
}
function latestSourceRun(id: string | null | undefined) {
  if (!id || (sourceCatalog && !sourceCatalog.has(id))) return undefined;
  const overviewRun = state.sources.find((source) => source.id === id)?.lastRun;
  const catalogRun = sourceCatalog?.get(id)?.lastRun;
  return !overviewRun ||
    (catalogRun &&
      Date.parse(catalogRun.startedAt) > Date.parse(overviewRun.startedAt))
    ? catalogRun
    : overviewRun;
}
function laterRepairRun(
  result: RepairResult,
  finishedAt: string | undefined | null,
  run: SourceSummary['lastRun'] | undefined,
) {
  if (
    !finishedAt ||
    !run ||
    run.id === result.runId ||
    !(Date.parse(run.startedAt) > Date.parse(finishedAt))
  )
    return undefined;
  const outcome = repairOutcome(result);
  const recovered = outcome === 'succeeded' || outcome === 'no_change';
  if (run.status === 'failed' || (run.status === 'succeeded' && !recovered))
    return run;
  return undefined;
}

function renderLaterRepairRun(run: NonNullable<SourceSummary['lastRun']>) {
  const recovered = run.status === 'succeeded';
  const raw =
    String(redactDisplay(run.error ?? ''))
      .trim()
      .split(/\r?\n/, 1)[0] ?? '';
  const { code, message } = failureParts(raw);
  const error = message && message !== code ? message : failureText(raw);
  return `<p class="subtle repair-current-${recovered ? 'recovery' : 'failure'}">${escape(
    t(recovered ? 'repair.currentRecovery' : 'repair.currentFailure', {
      at: time(run.finishedAt ?? run.startedAt),
      error: error.slice(0, 200),
    }),
  )}</p>`;
}

function repairSettingsLink(result: RepairRecord | RepairResult) {
  const outcome = repairOutcome(result);
  const section =
    outcome === 'model_interrupted' || outcome === 'model_unavailable'
      ? 'llm'
      : result.report?.reason === 'proxy' ||
          (!result.report &&
            outcome === 'needs_user' &&
            /代理|proxy/i.test(result.diagnosis ?? ''))
        ? 'proxy'
        : undefined;
  return section
    ? `<a class="button secondary" href="#settings/${section}">${t(section === 'llm' ? 'repair.openModel' : 'repair.openProxy')}</a>`
    : '';
}

function renderSourceRepair(
  repair: RepairRecord,
  latestRun: SourceSummary['lastRun'],
) {
  const outcome = repairOutcome(repair);
  const { summary, nextStep, diagnosis } = repairNarrative(repair);
  const tone =
    outcome === 'succeeded' || outcome === 'no_change'
      ? 'green'
      : outcome === 'running'
        ? 'teal'
        : outcome === 'failed' || outcome === 'verification_failed'
          ? 'red'
          : 'neutral';
  const details =
    diagnosis || repair.failureCode || repair.failureMessage || repair.model;
  const laterRun = laterRepairRun(repair, repair.finishedAt, latestRun);
  const label = t(repairOutcomeLabels[outcome]);
  const actions =
    repairSettingsLink(repair) +
    (repair.conversationId && applications.view('chat.repairs')
      ? `<button type="button" class="button secondary" data-chat-repair="${escape(repair.conversationId)}">${t('repair.openRecord')}</button>`
      : '');
  return `<article class="repair-entry">
    <div class="repair-head"><span class="badge ${tone}">${laterRun ? t('repair.historicalOutcome', { outcome: label }) : label}</span><time datetime="${escape(repair.startedAt)}">${time(repair.startedAt)}</time></div>
    ${laterRun ? renderLaterRepairRun(laterRun) : ''}

    ${recordSections(applications.sections('source.repair-history'),{
      summary:()=>summary ? `<p class="repair-summary">${escape(summary)}</p>` : '',
      nextStep:()=>nextStep ? `<p class="repair-next"><strong>${t(laterRun ? 'repair.historicalNextStep' : 'repair.nextStep')}</strong> ${escape(nextStep)}</p>` : '',
      diagnosis:()=>details
        ? `<details class="repair-disclosure" data-key="source-repair:${escape(repair.id)}"><summary>${t('repair.diagnosisDetails')}</summary>
      ${repair.failureCode ? `<p><code>${escape(repair.failureCode)}</code></p>` : ''}
      ${repair.failureMessage ? `<p class="repair-message">${escape(repair.failureMessage)}</p>` : ''}
      ${repair.model ? `<p class="subtle">${escape(repair.model)}</p>` : ''}
      ${diagnosis ? `<div class="repair-diagnosis chat-markdown">${renderMarkdown(repairDiagnosisMarkdown(diagnosis))}</div>` : ''}
    </details>`
        : '',
      actions:()=>actions ? `<div class="chat-result-actions">${actions}</div>` : '',
    })}
  </article>`;
}

function renderRepairResult(result: RepairResult, messageId: string) {
  const outcome = repairOutcome(result);
  const success = outcome === 'succeeded' || outcome === 'no_change';
  const latestRun = latestSourceRun(result.sourceId);
  const finishedAt = chatState.conversations.find(
    (item) => item.id === chatState.conversationId,
  )?.updatedAt;
  const laterRun = laterRepairRun(result, finishedAt, latestRun);
  const currentFailure = laterRun?.status === 'failed';
  const { summary, nextStep, diagnosis } = repairNarrative(result);
  const label = t(repairOutcomeLabels[outcome]);
  const detail =
    outcome === 'not_started'
      ? t('repair.notStartedDetail')
      : result.committed
        ? result.report?.reason === 'verification_failed'
          ? ''
          : t(success ? 'conv.repairSaved' : 'repair.savedButUnverified')
        : outcome === 'maintenance' &&
            !laterRun &&
            !nextStep &&
            !result.report?.summary
          ? t('repair.maintenanceDetail')
          : !nextStep && !success
            ? t(
                outcome === 'interrupted'
                  ? 'repair.restartNext'
                  : outcome === 'model_interrupted' ||
                      outcome === 'model_unavailable'
                    ? 'repair.modelNext'
                    : 'repair.nextBelow',
              )
            : '';
  return `<section class="chat-result ${success && !currentFailure ? 'success' : 'attention'}">
    <div class="chat-result-heading">${icon(success && !currentFailure ? 'check' : 'activity')}<strong>${laterRun ? t('repair.historicalOutcome', { outcome: label }) : label}</strong></div>
    ${laterRun ? renderLaterRepairRun(laterRun) : ''}
    ${detail && detail !== summary ? `<p class="subtle">${escape(detail)}</p>` : ''}
    ${recordSections(applications.sections('chat.repairs'),{
      summary:()=>summary ? `<p class="repair-summary">${escape(summary)}</p>` : '',
      nextStep:()=>nextStep ? `<p class="repair-next"><strong>${t(laterRun ? 'repair.historicalNextStep' : 'repair.nextStep')}</strong> ${escape(nextStep)}</p>` : '',
      diagnosis:()=>diagnosis || result.runId
        ? `<details class="repair-disclosure" data-key="repair-report:${escape(messageId)}"><summary>${t('repair.diagnosisDetails')}</summary>
      ${diagnosis ? `<div class="chat-markdown">${renderMarkdown(repairDiagnosisMarkdown(diagnosis))}</div>` : ''}
      ${result.runId ? `<p class="subtle">${t('conv.repairRun')} <code>${escape(result.runId)}</code></p>` : ''}
    </details>`
        : '',
      actions:()=>`<div class="chat-result-actions">${result.sourceId ? `<button class="button secondary" data-chat-source="${escape(result.sourceId)}">${t('chat.viewSource')}</button>` : ''}${repairSettingsLink(result)}<button class="button secondary" data-chat-followup>${t('chat.followup')}</button></div>`,
    })}
  </section>`;
}

function renderRepairAttempts(parts: ChatMessage['parts'], streaming: boolean) {
  const tools = parts.filter(isToolPart);
  if (!tools.length)
    return `<section class="repair-attempts"><p class="subtle">${t('repair.noAttempts')}</p></section>`;
  const rows = tools
    .map((part) => {
      const value = part as unknown as {
        type: string;
        toolName?: string;
        toolCallId: string;
        input?: Record<string, unknown>;
        output?: unknown;
        state: string;
        errorText?: string;
      };
      const name = value.toolName ?? value.type.slice(5);
      const translated = t(`tool.action.${name}`);
      const label =
        (translated === `tool.action.${name}` ? name : translated) +
        (value.input?.provider ? ` · ${String(value.input.provider)}` : '') +
        (typeof value.input?.useProxy === 'boolean'
          ? ` · ${t(value.input.useProxy ? 'repair.proxy' : 'repair.direct')}`
          : '');
      let target = '';
      if (typeof value.input?.url === 'string') {
        try {
          const url = new URL(value.input.url);
          target = url.origin + url.pathname;
        } catch {}
      }
      const state =
        value.state === 'output-available'
          ? t('repair.observed')
          : value.state === 'output-error'
            ? t('repair.checkFailed')
            : t(streaming ? 'tool.running' : 'repair.notFinished');
      const kind = value.errorText
        ? repairCheckKind(value.errorText)
        : undefined;
      const failure = kind
        ? t('repair.check.' + kind) +
          (kind === 'review'
            ? ' ' +
              String(redactDisplay(value.errorText))
                .replace(/^REPAIR_REVIEW_[A-Z_]+:?\s*/, '')
                .slice(0, 1000)
            : '')
        : '';
      const action = kind ? t('repair.check.' + kind + 'Next') : '';
      let observedTarget = target;
      if (!observedTarget && value.errorText) {
        const found = /https?:\/\/[^\s"'<>]+/.exec(value.errorText)?.[0];
        if (found) {
          try {
            const url = new URL(found);
            observedTarget = url.origin + url.pathname;
          } catch {}
        }
      }
      const output = platformToolValue(value.output) as
        | {
            status?: number;
            probes?: Array<{
              route: string;
              url: string;
              status?: number;
              error?: string;
              elapsedMs: number;
              method?: string;
            }>;
          }
        | undefined;
      const probes = Array.isArray(output?.probes)
        ? `<div class="repair-network"><table><thead><tr><th>${t('repair.target')}</th><th>${t('repair.route')}</th><th>${t('repair.observation')}</th></tr></thead><tbody>${output.probes
            .map((p) => {
              const code = p.error ?? '';
              const errorKey = /TIMEOUT|ETIMEDOUT/.test(code)
                ? 'timeout'
                : /REFUSED/.test(code)
                  ? 'refused'
                  : /RESET/.test(code)
                    ? 'reset'
                    : /DNS|ENOTFOUND|EAI_AGAIN/.test(code)
                      ? 'dns'
                      : /CERT|TLS/.test(code)
                        ? 'tls'
                        : code === 'NETWORK_DENIED'
                          ? 'policy'
                          : 'connection';
              const observation =
                p.status !== undefined
                  ? (p.method ? p.method + ' ' : '') + 'HTTP ' + p.status
                  : t('repair.error.' + errorKey) +
                    (code ? ' (' + code + ')' : '');
              return `<tr><td data-label="${t('repair.target')}">${escape(p.url)}</td><td data-label="${t('repair.route')}">${t(p.route === 'proxy' ? 'repair.proxy' : 'repair.direct')}</td><td data-label="${t('repair.observation')}">${escape(observation)} · ${p.elapsedMs} ms</td></tr>`;
            })
            .join(
              '',
            )}</tbody></table><p class="subtle">${t('repair.networkBoundary')}</p></div>`
        : '';
      return `<li><div class="repair-attempt-row"><strong>${escape(label)}</strong><span>${typeof output?.status === 'number' ? `HTTP ${output.status} · ` : ''}${kind === 'diagnostic' ? t('repair.observed') : state}</span></div>${observedTarget ? `<div class="subtle repair-attempt-target">${escape(observedTarget)}</div>` : ''}${typeof value.input?.purpose === 'string' ? `<p>${escape(value.input.purpose)}</p>` : ''}${failure ? `<p class="repair-check-explanation">${escape(failure)}</p><p class="subtle">${escape(action)}</p><details class="repair-check-details"><summary>${t('repair.technical')}</summary><pre>${escape(String(redactDisplay(value.errorText)).slice(0, 4000))}</pre></details>` : applications.chatResult(name) === 'preview' && value.state === 'output-available' ? `<p class="subtle">${t('repair.previewObserved', { count: (output as { itemCount?: number })?.itemCount ?? 0 })}</p>` : ''}${applications.chatResult(name) === 'collection' && value.state === 'output-available' ? `<p class="subtle">${t('repair.formalObserved', { count: (output as { itemCount?: number })?.itemCount ?? 0 })}</p>` : ''}${probes}</li>`;
    })
    .join('');
  return `<section class="repair-attempts"><ol>${rows}</ol></section>`;
}
function renderReasoningPart(part: ChatMessage['parts'][number]) {
  if (part.type !== 'reasoning') return '';
  return `<div class="chat-reasoning"><div class="chat-reasoning-label">${t('reasoning.label')}</div><div class="chat-reasoning-body">${escape(String(redactDisplay(part.text))).replace(/\n/g, '<br/>')}</div></div>`;
}
function safeHref(value: string) {
  try {
    const url = new URL(value, location.href);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? escape(url.href)
      : '#';
  } catch {
    return '#';
  }
}
function renderAnswerPart(part: ChatMessage['parts'][number], cursor = '') {
  if (part.type === 'data-research-context')
    return `<div class="chat-task-context">${activeLanguage() === 'en' ? 'Feedback on' : '意见针对'} · ${escape(part.data.label)} · ${escape(researchScopeLabel(part.data.scope))}</div>`;
  if (part.type === 'data-task-context')
    return `<div class="chat-task-context">${activeLanguage() === 'en' ? 'Task context' : '任务上下文'} · v${escape(part.data.revision)}${part.data.nodeId ? ' · ' + escape(part.data.nodeId) : ''}</div>`;
  if (part.type === 'text')
    return `<div class="chat-text chat-markdown">${renderMarkdown(String(redactDisplay(part.text)))}${cursor}</div>`;
  if (part.type === 'source-url')
    return `<a class="chat-source" href="${safeHref(part.url)}" target="_blank" rel="noreferrer">${escape(part.title ?? part.url)}</a>`;
  if (part.type === 'file')
    return `<a class="chat-source" href="${safeHref(part.url)}" target="_blank" rel="noreferrer">${escape(part.filename ?? part.mediaType)}</a>`;
  return '';
}
function isActivityPart(part: ChatMessage['parts'][number]) {
  return (
    part.type === 'reasoning' ||
    part.type === 'text' ||
    part.type === 'data-activity' ||
    part.type === 'data-repair-candidate' ||
    isToolPart(part)
  );
}
function renderActivity(
  message: ChatMessage,
  parts: ChatMessage['parts'],
  streaming: boolean,
  open: boolean,
) {
  if (!parts.length) return '';
  const toolCount = parts.filter(isToolPart).length;
  const reasoningCount = parts.filter(
    (part) => part.type === 'reasoning',
  ).length;
  const errorCount = parts.filter(
    (part) =>
      isToolPart(part) &&
      !isRepairObservation(part) &&
      ((part as unknown as { state?: string }).state === 'output-error' ||
        (part as unknown as { state?: string }).state === 'output-denied'),
  ).length;
  const details = [
    reasoningCount
      ? t('activity.reasoningCount', { count: reasoningCount })
      : '',
    toolCount ? t('activity.toolCount', { count: toolCount }) : '',
    errorCount ? t('activity.errorCount', { count: errorCount }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const aborted = message.metadata?.status === 'aborted';
  const failed =
    message.metadata?.status === 'failed' &&
    !message.parts.some((part) => part.type === 'data-repair-result');
  const state = streaming
    ? t('runs.inProgress')
    : aborted
      ? t('activity.stopped')
      : failed || errorCount
        ? t('activity.hasFailure')
        : t('activity.completed');
  const stateClass = streaming
    ? 'running'
    : aborted
      ? 'muted'
      : failed || errorCount
        ? 'error'
        : 'done';
  const title = toolCount
    ? t('activity.titleTool')
    : t('activity.titleThought');
  const body = parts
    .map((part) => {
      if (part.type === 'reasoning') return renderReasoningPart(part);
      if (part.type === 'data-activity')
        return `<div class="chat-activity-text">${escape(part.data.text)}</div>`;
      if (part.type === 'data-repair-candidate')
        return `<div class="chat-candidate chat-markdown"><strong>${t('chat.repairCandidate')}</strong>${part.data.adapterKey ? `<p>${t('repair.candidateAdapter')} <code>${escape(part.data.adapterKey)}</code></p>` : ''}${part.data.url ? `<p>${t('repair.candidateEntry')} <a href="${safeHref(part.data.url)}" target="_blank" rel="noreferrer">${escape(part.data.url)}</a></p>` : ''}${renderMarkdown(part.data.diagnosis + (part.data.code ? '\n\n```ts\n' + part.data.code + '\n```' : ''))}</div>`;
      if (part.type === 'text')
        return `<div class="chat-activity-text chat-markdown">${renderMarkdown(String(redactDisplay(part.text)))}</div>`;
      if (isToolPart(part)) return renderToolPart(part);
      return '';
    })
    .join('');
  const operations = parts
    .filter(isToolPart)
    .flatMap((part) => {
      const tool = part as unknown as {
        type: string;
        toolName?: string;
        state?: string;
        input?: { name?: string };
      };
      const name =
        tool.type === 'dynamic-tool' ? tool.toolName : tool.type.slice(5);
      const action = name === 'platform_tool_call' ? tool.input?.name : name;
      if (
        !action ||
        (!toolLabel(action) && !/^(tasks_|task_runs_|tables_)/.test(action))
      )
        return [];
      const translated = t(`tool.action.${action}`);
      const title =
        translated === `tool.action.${action}` ? action : translated;
      const status = isRepairObservation(part)
        ? t('repair.observed')
        : tool.state === 'output-available'
          ? t('status.succeeded')
          : tool.state === 'output-error' || tool.state === 'output-denied'
            ? t('status.failed')
            : aborted
              ? t('activity.stopped')
              : failed
                ? t('activity.hasFailure')
                : t('tool.running');
      return [
        `<li><span>${escape(title)}</span><span>${escape(status)}</span></li>`,
      ];
    })
    .join('');
  const timeline = operations
    ? `<section class="chat-operation-progress" aria-label="${activeLanguage() === 'en' ? 'Operation progress' : '操作进展'}"><header>${activeLanguage() === 'en' ? 'Operation progress' : '操作进展'}</header><ol>${operations}</ol></section>`
    : '';
  return `${timeline}<details class="chat-activity ${stateClass}" data-key="activity:${escape(message.id)}"${open ? ' open' : ''}><summary><span class="chat-activity-dot" aria-hidden="true"></span><span class="chat-activity-title">${title}</span><span class="chat-activity-details">${escape(details || t('reasoning.label'))}</span><span class="chat-activity-state">${state}</span></summary><div class="chat-activity-body">${body}</div></details>`;
}
function canRetryMessage(session: ChatSession, message: ChatMessage) {
  return (
    message.metadata?.status === 'failed' &&
    !isRepairConversation() &&
    !session.busy &&
    !session.error &&
    session.messages.at(-1)?.id === message.id &&
    Boolean(lastUserText(session))
  );
}
function renderChatMessage(message: ChatMessage, session: ChatSession) {
  const streaming =
    session.streamingId === message.id ||
    message.metadata?.status === 'running';
  const cursor = streaming
    ? '<span class="chat-cursor" aria-hidden="true">▍</span>'
    : '';
  const failed = message.metadata?.status === 'failed';
  const aborted = message.metadata?.status === 'aborted';
  const failureHint = failed
    ? message.metadata?.error?.trim() || t('chat.failedNoReason')
    : '';
  const canRetry = canRetryMessage(session, message);
  const meta = failed
    ? `<div class="chat-meta"><span class="chat-failure" title="${escape(failureHint)}"><span class="chat-failed-mark" aria-hidden="true">!</span><span class="chat-failed-label">${escape(t('chat.metaFailed'))}</span></span>${canRetry ? `<button type="button" class="text-button chat-retry" data-chat-retry>${t('chat.retry')}</button>` : ''}</div><p class="chat-failure-reason">${escape(failureHint)}</p>`
    : aborted
      ? `<div class="chat-meta">${escape(t('chat.metaAborted'))}</div>`
      : '';
  let activity: ChatMessage['parts'] = [];
  let answer: ChatMessage['parts'] = [];
  if (message.role === 'assistant') {
    const lastActivity = message.parts.reduce(
      (last, part, index) =>
        isActivityPart(part) &&
        (part.type === 'reasoning' ||
          part.type === 'data-activity' ||
          part.type === 'data-repair-candidate' ||
          isToolPart(part))
          ? index
          : last,
      -1,
    );
    const lastText = message.parts.reduce(
      (last, part, index) =>
        part.type === 'text' && part.text.trim() ? index : last,
      -1,
    );
    if (lastText > lastActivity) {
      activity = message.parts.slice(0, lastText).filter(isActivityPart);
      answer = message.parts.slice(lastText);
    } else {
      activity = message.parts.filter(isActivityPart);
      answer = message.parts.filter(
        (part) => part.type === 'source-url' || part.type === 'file',
      );
    }
  } else {
    answer = message.parts;
  }
  const references = message.parts.filter(
    (part) => part.type === 'source-url' || part.type === 'file',
  );
  answer = [
    ...answer.filter(
      (part) => part.type !== 'source-url' && part.type !== 'file',
    ),
    ...references,
  ];
  const result = message.parts.findLast(
    (part) => part.type === 'data-repair-result',
  );
  const repairTurn =
    !!result ||
    message.parts.some(
      (part) =>
        part.type === 'data-activity' || part.type === 'data-repair-candidate',
    );
  const latest = message.parts.findLast(
    (part) => part.type === 'data-activity',
  );
  const progress =
    streaming && latest?.type === 'data-activity'
      ? `<div class="chat-progress" role="status"><span class="chat-activity-dot"></span>${escape(latest.data.text)}</div>`
      : '';
  const resultHtml =
    result?.type === 'data-repair-result'
      ? renderRepairResult(result.data, message.id)
      : '';
  const activityHtml = renderActivity(
    message,
    activity,
    streaming,
    chatState.activityOpen.get(message.id) ?? false,
  );
  let wroteCursor = false;
  if (result) answer = [];
  const answerHtml = answer
    .map((part, index) => {
      const last = index === answer.length - 1;
      if (streaming && last && part.type === 'text') wroteCursor = true;
      return renderAnswerPart(part, streaming && last ? cursor : '');
    })
    .join('');
  const emptyAnswer =
    message.role === 'assistant' &&
    !streaming &&
    !answerHtml &&
    !result &&
    activityHtml &&
    !aborted &&
    !failed
      ? `<div class="chat-text chat-muted">${t('chat.noText')}</div>`
      : '';
  const checkCount = repairTurn ? activity.filter(isToolPart).length : 0;
  const repairEvidence = repairTurn
    ? `<details class="repair-disclosure repair-evidence" data-key="repair-evidence:${escape(message.id)}"><summary>${t('repair.attempts')}${checkCount ? ` · ${checkCount}` : ''}</summary>${renderRepairAttempts(activity, streaming)}</details>`
    : '';
  return `<div class="chat-message ${message.role}" data-message="${escape(message.id)}"><div class="chat-role">${message.role === 'user' ? t('chat.you') : 'OmniWeaver AI'}</div>${result ? '' : meta}${progress}${resultHtml}${repairTurn ? '' : activityHtml}${answerHtml}${repairTurn ? repairEvidence + activityHtml : ''}${emptyAnswer}${streaming && !wroteCursor && !activityHtml ? `<div class="chat-text">${cursor}</div>` : ''}${message.role === 'assistant' ? taskCardPlaceholders(message.parts, applications.chatResult) + researchCardPlaceholders(message.parts, applications.chatResult) : ''}${renderUsage(message)}</div>`;
}
function decorateCodeBlocks(list: HTMLElement) {
  for (const pre of list.querySelectorAll<HTMLElement>('.chat-markdown pre')) {
    if (pre.querySelector('[data-copy-code]')) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chat-copy';
    button.dataset.copyCode = '';
    button.setAttribute('aria-label', t('chat.copyAria'));
    button.textContent = t('chat.copy');
    pre.append(button);
  }
}
function hashHtml(value: string) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${value.length}:${hash >>> 0}`;
}
let chatRenderCache = new WeakMap<
  ChatMessage,
  { key: string; html: string }
>();
function renderChatMessageCached(message: ChatMessage, session: ChatSession) {
  const streaming =
    session.streamingId === message.id ||
    message.metadata?.status === 'running';
  const activityOpen = chatState.activityOpen.get(message.id) ?? false;
  const signature = message.parts
    .map((part) => {
      if (part.type === 'text') return `t${part.text.length}`;
      if (part.type === 'reasoning') return `r${part.text.length}`;
      if (part.type === 'data-repair-result') {
        const run = latestSourceRun(part.data.sourceId);
        const finishedAt = chatState.conversations.find(
          (item) => item.id === chatState.conversationId,
        )?.updatedAt;
        return `repair:${part.data.status}:${finishedAt ?? ''}:${run?.id ?? ''}:${run?.status ?? ''}`;
      }
      if (isToolPart(part)) {
        const value = part as unknown as {
          state?: string;
          rawInput?: string;
        };
        return `x${value.state ?? ''}:${value.rawInput?.length ?? 0}`;
      }
      return part.type;
    })
    .join('|');
  const usageKey = [
    message.metadata?.usage?.inputTokens ?? '',
    message.metadata?.usage?.outputTokens ?? '',
    message.metadata?.usage?.inputTokenDetails?.cacheReadTokens ?? '',
    message.metadata?.model ?? '',
  ].join(':');
  const key = `${streaming ? 1 : 0}:${activityOpen ? 1 : 0}:${signature}:${message.metadata?.status ?? ''}:${message.metadata?.error?.length ?? ''}:${session.busy ? 1 : 0}:${session.messages.at(-1)?.id === message.id ? 1 : 0}:${usageKey}`;
  const cached = chatRenderCache.get(message);
  if (cached?.key === key) return cached.html;
  const html = renderChatMessage(message, session);
  chatRenderCache.set(message, { key, html });
  return html;
}
function elementFromHtml(html: string): HTMLElement {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content.firstElementChild as HTMLElement;
}
function captureOpenDetails(scope: ParentNode) {
  return new Set(
    [...scope.querySelectorAll<HTMLDetailsElement>('details[open]')]
      .map((element) => element.dataset.key)
      .filter(
        (key): key is string =>
          typeof key === 'string' && !key.startsWith('activity:'),
      ),
  );
}
function restoreOpenDetails(scope: ParentNode, keys: Set<string>) {
  for (const element of scope.querySelectorAll<HTMLDetailsElement>(
    'details[data-key]',
  )) {
    if (
      !element.dataset.key?.startsWith('activity:') &&
      keys.has(element.dataset.key ?? '')
    )
      element.open = true;
  }
}
const taskUiOptions = {
  markdown: renderMarkdown,
  context: (value: TaskContext) => {
    activeSession().taskContext = value;
  },
  open: (taskId: string) => {
    taskConversations.set(taskId, chatState.sessionKey);
    saveTaskConversations();
    void showTaskWorkspace(taskId);
  },
  prompt: (text?: string) => {
    if (taskWorkspaceActive) taskWorkspace.showAssistant();
    const input = $<HTMLTextAreaElement>('#chat-input');
    if (text !== undefined) input.value = text;
    resizeChatInput();
    syncChatControls();
    input.focus();
  },
};
function researchScopeLabel(scope: ResearchContext['scope']) {
  return activeLanguage() === 'en'
    ? {
        direction: 'Discovery direction',
        source: 'This source',
        item: 'Only this item',
        similar: 'Similar future content',
      }[scope]
    : {
        direction: '整体方向',
        source: '这个来源',
        item: '仅这条内容',
        similar: '今后同类内容',
      }[scope];
}
function syncResearchContext() {
  const host = $('#research-context');
  const context = activeSession().researchContext;
  host.hidden = !context;
  const key = context ? JSON.stringify(context) : '';
  if (host.dataset.contextKey === key) return;
  host.dataset.contextKey = key;
  host.innerHTML = context
    ? `<span class="research-context-label">${activeLanguage() === 'en' ? 'Feedback on' : '意见针对'}：${escape(context.label)}</span>${context.scope === 'item' || context.scope === 'similar' ? `<label>${activeLanguage() === 'en' ? 'Apply to' : '适用范围'} <select data-research-scope><option value="item"${context.scope === 'item' ? ' selected' : ''}>${researchScopeLabel('item')}</option><option value="similar"${context.scope === 'similar' ? ' selected' : ''}>${researchScopeLabel('similar')}</option></select></label>` : `<span>${escape(researchScopeLabel(context.scope))}</span>`}<button type="button" class="text-button" data-research-clear>${activeLanguage() === 'en' ? 'Clear selection' : '取消对象选择'}</button>`
    : '';
}
const researchUiOptions = {
  api,
  feedback: (context: ResearchContext, prompt: string) => {
    activeSession().researchContext = context;
    const input = $<HTMLTextAreaElement>('#chat-input');
    if (!input.value.trim()) input.value = prompt;
    activeSession().draft = input.value;
    syncChatControls();
    resizeChatInput();
    input.focus();
  },
  openItem: (id: string, trigger: HTMLElement) => {
    const session = activeSession();
    void api<StoredItem>(`/items/${id}`)
      .then((item) => {
        if (activeSession() === session && !$('#chat-page').hidden)
          openArticle(item, trigger);
      })
      .catch((error) =>
        toast(
          error instanceof Error ? error.message : t('errors.loadFailed'),
          true,
        ),
      );
  },
  openSource: (id: string) => void showSourceWorkspace(id),
  openTask: (id: string) => void showResearchWorkspace(id),
};
function chatReadingAnchor(list: HTMLElement, relative = false) {
  const bounds = list.getBoundingClientRect();
  const node = [
    ...list.querySelectorAll<HTMLElement>(
      '[data-message] :is(p, pre, li, summary)',
    ),
  ].find((node) => {
    const rect = node.getBoundingClientRect();
    return (
      node.checkVisibility() &&
      rect.bottom > bounds.top + 1 &&
      rect.top < bounds.bottom - 1
    );
  });
  if (!node) return () => {};
  const messageId =
    node.closest<HTMLElement>('[data-message]')!.dataset.message!;
  const key = node.closest<HTMLElement>('[data-key]')?.dataset.key;
  const text = node.textContent;
  const tag = node.tagName.toLowerCase();
  const offset = node.getBoundingClientRect().top - bounds.top;
  const height = node.getBoundingClientRect().height;
  return () => {
    let target: HTMLElement | undefined =
      node.isConnected && list.contains(node) ? node : undefined;
    if (!target) {
      const message = list.querySelector<HTMLElement>(
        `[data-message="${CSS.escape(messageId)}"]`,
      );
      const owner =
        (key &&
          message?.querySelector<HTMLElement>(
            `[data-key="${CSS.escape(key)}"]`,
          )) ||
        message;
      target = [...(owner?.querySelectorAll<HTMLElement>(tag) ?? [])].find(
        (candidate) => candidate.textContent === text,
      );
    }
    if (target) {
      const rect = target.getBoundingClientRect();
      const restoredOffset =
        relative && height ? (offset / height) * rect.height : offset;
      list.scrollTop +=
        rect.top - list.getBoundingClientRect().top - restoredOffset;
    }
  };
}
function renderChat(preserveReading = false) {
  if (chatRenderFrame !== undefined) {
    cancelAnimationFrame(chatRenderFrame);
    chatRenderFrame = undefined;
  }
  const session = activeSession();
  const list = $('#chat-messages');
  list.tabIndex = session.messages.length ? 0 : -1;
  list.setAttribute('role', 'region');
  list.setAttribute('aria-label', t('chat.transcript'));
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const stick = !preserveReading && (session.followBottom || atBottom);
  const restoreReading = chatReadingAnchor(list);
  list.setAttribute('aria-live', preserveReading ? 'off' : 'polite');
  const scrollTop = list.scrollTop;
  const openDetails = captureOpenDetails(list);
  chatState.suppressScroll = true;
  if (!session.messages.length && !session.pending) {
    const purpose = session.historyError
      ? 'error'
      : session.historyLoading || (chatState.conversationId && !session.loaded)
        ? 'loading'
        : taskWorkspaceActive
          ? 'task'
          : isRepairConversation()
            ? chatState.conversationId
              ? 'repair-empty'
              : 'repair'
            : (session.starter ??
              (session.purpose === 'topic'
                ? 'create-topic'
                : chatState.starterCategory));
    if (list.firstElementChild?.getAttribute('data-purpose') !== purpose) {
      let content: string;
      if (purpose === 'error') {
        content = `<div class="chat-empty"><p>${escape(session.historyError)}</p><button type="button" class="button secondary" data-chat-history-retry>${t('chat.retry')}</button></div>`;
      } else if (purpose === 'loading') {
        content = `<div class="chat-empty" role="status">${chatCopy(['正在读取记录…', 'Loading record…'])}</div>`;
      } else if (purpose === 'task') {
        content = `<div class="chat-empty"><strong>${taskWorkspace.selected ? chatCopy(['希望这条工作流达到什么结果？', 'What should this workflow accomplish?']) : chatCopy(['描述你希望完成的事', 'Describe what you need'])}</strong><p>${chatCopy(['描述期望结果，AI 会结合整条工作流识别涉及的步骤。', 'Describe the desired outcome. AI will review the whole workflow and identify affected steps.'])}</p></div>`;
      } else if (purpose === 'repair' || purpose === 'repair-empty') {
        content = `<section class="chat-start chat-repair-intro"><span class="chat-start-mark">${icon('activity')}</span><h2>${chatCopy(purpose === 'repair' ? ['自动修复记录', 'Automatic repair records'] : ['暂时没有执行记录', 'No execution details yet'])}</h2><p>${chatCopy(purpose === 'repair' ? ['选择一条记录，查看修复进度、诊断结论和采集验证。也可以按来源或状态查找。', 'Select a record to see progress, diagnosis and collection verification. Search by source or filter by status.'] : ['修复开始执行后，进展会显示在这里。', 'Progress appears here when the repair starts executing.'])}</p>${purpose === 'repair' ? `<button type="button" class="button secondary chat-repair-open" data-chat-open-records>${t('conv.groupRepair')}${icon('chevron')}</button>` : ''}</section>`;
      } else {
        content = renderChatStart(
          session.starter ??
            (session.purpose === 'topic' ? 'create-topic' : undefined),
          chatState.starterCategory,
          icon,
          escape,
          applications.enabled,
        );
      }
      list.innerHTML = content;
      list.firstElementChild?.setAttribute('data-purpose', purpose);
      if (purpose === 'workflows') {
        const grid = list.querySelector<HTMLElement>('.chat-start-grid');
        if (grid) void loadServiceStarters(grid, api, icon);
      }
      list.scrollTop = 0;
    }
  } else {
    list.querySelector('[data-purpose]')?.remove();
    list
      .querySelectorAll(':scope > .chat-pending, :scope > .chat-jump')
      .forEach((element) => element.remove());
    const messageIds = new Set(session.messages.map((message) => message.id));
    let nodes = new Map(
      [...list.querySelectorAll<HTMLElement>('[data-message]')].map(
        (element) => [element.dataset.message ?? '', element],
      ),
    );
    for (const [id, node] of nodes)
      if (!messageIds.has(id)) {
        node.remove();
        nodes.delete(id);
      }
    for (const message of session.messages) {
      const html = renderChatMessageCached(message, session);
      const key = hashHtml(html);
      let node = nodes.get(message.id);
      if (!node) {
        node = elementFromHtml(html);
        list.append(node);
        nodes.set(message.id, node);
      } else if (node.dataset.renderKey !== key) {
        const replacement = elementFromHtml(html);
        const restoreTaskFocus = preserveTaskCards(node, replacement);
        const restoreResearchFocus = preserveResearchCards(node, replacement);
        node.replaceWith(replacement);
        restoreTaskFocus();
        restoreResearchFocus();
        node = replacement;
        nodes.set(message.id, node);
      }
      node.dataset.renderKey = key;
    }
    let reference: Element | null = list.querySelector(
      ':scope > [data-message]',
    );
    for (const message of session.messages) {
      const node = nodes.get(message.id)!;
      if (node !== reference) list.insertBefore(node, reference);
      reference = node.nextElementSibling;
    }
    if (session.pending)
      list.append(
        elementFromHtml(
          `<div class="chat-message assistant chat-pending"><div class="chat-role">OmniWeaver AI</div><div class="chat-text"><span class="chat-cursor">▍</span> ${t(session.recovery === 'checking' ? 'chat.checkingSaved' : 'chat.pending')}</div></div>`,
        ),
      );
    let errorNode = list.querySelector<HTMLElement>(':scope > .chat-error');
    if (session.error) {
      const html = `<div class="chat-error"><span class="chat-error-message">${escape(session.error)}</span><div class="chat-error-actions">${['LLM_NOT_CONFIGURED', 'LLM_PROFILE_NOT_FOUND'].includes(session.errorCode ?? '') ? `<button type="button" class="text-button" data-chat-model-setup>${t('chat.configureModel')}</button>` : ''}${session.errorCode === 'CONVERSATION_TURN_RECORDED' ? `<button type="button" class="text-button" data-chat-history-retry>${t('chat.readSavedAgain')}</button>` : session.retryText ? `<button type="button" class="text-button" data-chat-retry>${t(session.errorCode === 'CHAT_RESULT_UNCONFIRMED' ? 'chat.checkAgain' : 'chat.retry')}</button>` : ''}</div></div>`;
      const key = hashHtml(html);
      if (!errorNode || errorNode.dataset.renderKey !== key) {
        const replacement = elementFromHtml(html);
        errorNode?.replaceWith(replacement);
        errorNode = replacement;
        errorNode.dataset.renderKey = key;
      }
      const readAgain = errorNode.querySelector<HTMLButtonElement>(
        '[data-chat-history-retry]',
      );
      if (readAgain) {
        readAgain.disabled = Boolean(session.historyLoading);
        readAgain.setAttribute(
          'aria-busy',
          String(Boolean(session.historyLoading)),
        );
      }
      if (errorNode !== list.lastElementChild) list.append(errorNode);
    } else errorNode?.remove();
    if (session.messages.length)
      list.append(
        elementFromHtml(
          `<button type="button" class="chat-jump" data-chat-jump${stick ? ' hidden' : ''}>${t('chat.jumpBottom')}</button>`,
        ),
      );
  }
  const history = session.history;
  let earlier = list.querySelector<HTMLElement>(
    ':scope > .chat-history-earlier',
  );
  if (history && (history.start > 0 || history.earlier)) {
    if (!earlier) {
      earlier = elementFromHtml(
        '<div class="chat-history-earlier"><button type="button" class="text-button" data-chat-earlier aria-controls="chat-messages"></button><p class="chat-history-note"></p></div>',
      );
    }
    const button = earlier.querySelector<HTMLButtonElement>('button')!;
    button.hidden = history.start === 0;
    button.disabled = Boolean(session.historyLoading || session.busy);
    button.setAttribute('aria-busy', String(history.earlier === 'loading'));
    button.textContent = t(
      history.earlier === 'loading'
        ? 'chat.loadingEarlier'
        : 'chat.loadEarlier',
    );
    const status =
      history.earlier === 'error'
        ? t('chat.earlierFailed')
        : history.earlier === 'loaded'
          ? t(history.start === 0 ? 'chat.historyStart' : 'chat.earlierLoaded')
          : '';
    const note = earlier.querySelector<HTMLElement>('p')!;
    note.textContent = status;
    note.hidden = !status;
    note.classList.toggle('settings-error', history.earlier === 'error');
    if (list.firstElementChild !== earlier) list.prepend(earlier);
    const announcement = $('#chat-history-status');
    const spokenStatus =
      history.earlier === 'loading' ? t('chat.loadingEarlier') : status;
    if (announcement.textContent !== spokenStatus)
      announcement.textContent = spokenStatus;
  } else {
    earlier?.remove();
    $('#chat-history-status').textContent = '';
  }
  restoreOpenDetails(list, openDetails);
  decorateCodeBlocks(list);
  if (!taskWorkspaceActive) mountTaskCards(list, taskUiOptions);
  if (!taskWorkspaceActive) mountResearchCards(list, researchUiOptions);
  syncChatControls();
  list.setAttribute('aria-busy', String(session.busy));
  const total = session.messages.reduce(
    (sum, message) => ({
      input: sum.input + (message.metadata?.usage?.inputTokens ?? 0),
      output: sum.output + (message.metadata?.usage?.outputTokens ?? 0),
      cache:
        sum.cache +
        (message.metadata?.usage?.inputTokenDetails?.cacheReadTokens ?? 0),
    }),
    { input: 0, output: 0, cache: 0 },
  );
  const cost = $('#chat-cost');
  cost.textContent =
    total.input || total.output
      ? `${t(history && (history.start > 0 || history.start + history.records.length < history.total) ? 'chat.loadedCost' : 'chat.cost', { input: formatTokens(total.input), output: formatTokens(total.output) })}${t('usage.cacheSuffix', { tokens: formatTokens(total.cache) })}${total.input ? ` (${Math.round((total.cache / total.input) * 100)}%)` : ''}`
      : '';
  syncChatNote();
  const heading = $('#chat-heading-title');
  const headingPath = $('#chat-heading-path');
  const repair = isRepairConversation();
  const title =
    session.title ||
    (!taskWorkspaceActive &&
      session.messages
        .find((m) => m.role === 'user')
        ?.parts.find((part) => part.type === 'text')?.text);
  heading.textContent = title || t(repair ? 'conv.groupRepair' : 'nav.chat');
  const repairSource = repair
    ? chatState.conversations.find(
        (item) => item.id === chatState.conversationId,
      )?.sourceName
    : undefined;
  headingPath.textContent =
    title && !taskWorkspaceActive
      ? [
          t(repair ? 'conv.groupRepair' : 'conv.groupChat'),
          repairSource && !title.includes(repairSource) ? repairSource : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : '';
  headingPath.hidden = !headingPath.textContent;
  renderChatPrompt(session);
  if (session.messages.length || session.pending) {
    if (stick) {
      list.scrollTop = list.scrollHeight;
      session.followBottom = true;
    } else {
      list.scrollTop = scrollTop;
      restoreReading();
    }
  }
  syncChatJump();
  if (preserveReading)
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (activeSession() === session)
          list.setAttribute('aria-live', 'polite');
      }),
    );
  setTimeout(() => {
    chatState.suppressScroll = false;
  }, 150);
}
function uiChunkStream(
  body: ReadableStream<Uint8Array>,
): ReadableStream<UIMessageChunk> {
  const decoder = new TextDecoder();
  let buffer = '';
  return body.pipeThrough(
    new TransformStream<Uint8Array, UIMessageChunk>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              controller.enqueue(JSON.parse(payload) as UIMessageChunk);
            } catch {
              // A malformed frame must not abort the stream.
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        const payload = buffer.startsWith('data:')
          ? buffer.slice(5).trim()
          : '';
        if (!payload || payload === '[DONE]') return;
        try {
          controller.enqueue(JSON.parse(payload) as UIMessageChunk);
        } catch {
          // Ignore an incomplete final frame.
        }
      },
    }),
  );
}
function lastUserText(
  session: ChatSession = activeSession(),
): string | undefined {
  const user = session.messages.findLast((message) => message.role === 'user');
  const text = (user?.parts ?? [])
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
    .trim();
  return text || undefined;
}
function adoptChatConversation(
  session: ChatSession,
  sessionKey: string,
  returnedId: string,
  workspaceRequest: boolean,
) {
  if (
    (chatSessions.get(sessionKey) !== session &&
      chatSessions.get(returnedId) !== session) ||
    deletingConversations.has(returnedId)
  )
    return false;
  const existing = chatSessions.get(returnedId);
  if (existing && existing !== session) {
    rememberTaskConversation(sessionKey, returnedId);
    if (activeSession() === session) {
      chatState.conversationId = returnedId;
      chatState.sessionKey = returnedId;
      if (!workspaceRequest)
        localStorage.setItem('omniweaver.chatConversation', returnedId);
      restoreChatDraft();
      renderChat();
    }
    return false;
  }
  const adopted =
    !chatState.conversationId && chatState.sessionKey === sessionKey;
  if (adopted) {
    chatState.conversationId = returnedId;
    chatState.sessionKey = returnedId;
    if (!workspaceRequest)
      localStorage.setItem('omniweaver.chatConversation', returnedId);
  }
  rememberTaskConversation(sessionKey, returnedId);
  if (chatBeforeRepairs?.sessionKey === sessionKey)
    chatBeforeRepairs = { sessionKey: returnedId, conversationId: returnedId };
  chatSessions.delete(sessionKey);
  chatSessions.set(returnedId, session);
  if (session.purpose)
    localStorage.setItem(
      'omniweaver.chatPurpose:' + returnedId,
      session.purpose,
    );
  if (adopted) void loadConversations();
  return true;
}
async function inspectSavedChatTurn(
  conversationId: string,
  turnId: string,
  signal: AbortSignal,
) {
  let value = await api<ChatHistoryReply>(
    `/agent/conversations/${conversationId}?limit=200&offset=0`,
    'GET',
    undefined,
    signal,
  );
  if (
    value.id !== conversationId ||
    value.kind !== 'internal_chat' ||
    !['running', 'completed', 'failed', 'aborted'].includes(
      value.status ?? '',
    ) ||
    !Array.isArray(value.messages) ||
    !Number.isSafeInteger(value.messageCount) ||
    value.messageCount! < 0
  )
    throw new Error('Invalid conversation record');
  const total = value.messageCount!;
  if (value.messages.length !== Math.min(200, total))
    throw new Error('Incomplete conversation record');
  const records: ChatHistoryRecord[] = [];
  for (let offset = 0; offset < total; offset += 200) {
    if (offset)
      value = await api<ChatHistoryReply>(
        `/agent/conversations/${conversationId}?limit=${Math.min(200, total - offset)}&offset=${offset}`,
        'GET',
        undefined,
        signal,
      );
    if (
      value.id !== conversationId ||
      value.kind !== 'internal_chat' ||
      !['running', 'completed', 'failed', 'aborted'].includes(
        value.status ?? '',
      ) ||
      !Number.isSafeInteger(value.messageCount) ||
      value.messageCount! < total ||
      !Array.isArray(value.messages) ||
      value.messages.length < Math.min(200, total - offset)
    )
      throw new Error('Incomplete conversation record');
    records.push(...value.messages.slice(0, Math.min(200, total - offset)));
  }
  const messages = records.map((record, index) =>
    storedChatMessage(
      record.role,
      record.content,
      record.id ?? `${conversationId}:${index}`,
    ),
  );
  const start = messages.findIndex(
    (message) => message?.role === 'user' && message.id === turnId,
  );
  if (start < 0)
    return {
      value,
      records,
      start,
      readOnly: false,
      running: value.status === 'running',
    };
  const later = messages.slice(start + 1);
  const superseded = later.some((message) => message?.role === 'user');
  const last = later.findLast((message) => message?.role === 'assistant');
  const running = value.status === 'running';
  const failed =
    value.status === 'failed' ||
    value.status === 'aborted' ||
    last?.metadata?.status === 'failed' ||
    last?.metadata?.status === 'aborted';
  return {
    value,
    records,
    start,
    readOnly: running || superseded || value.status === 'completed' || !failed,
    running,
  };
}
async function sendChat(retry = false) {
  if (
    isRepairConversation() ||
    deletingConversations.has(chatState.conversationId ?? '')
  )
    return;
  const session = activeSession();
  const sessionKey = chatState.sessionKey;
  const conversationId = chatState.conversationId;
  const input = $<HTMLTextAreaElement>('#chat-input');
  const originalUser = retry
    ? ((session.retryText ? session.retryTurn : undefined) ??
      session.messages.findLast((item) => item.role === 'user'))
    : undefined;
  let message = retry
    ? (session.retryText?.trim() ??
      originalUser?.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('')
        .trim() ??
      '')
    : input.value.trim();
  if (
    !message ||
    input.disabled ||
    session.busy ||
    session.historyLoading ||
    (conversationId && !session.loaded && !session.messages.length) ||
    (!retry &&
      chatState.conversations.find((item) => item.id === conversationId)
        ?.status === 'running')
  )
    return;
  const readOnlyStarter =
    session.starterDraft?.readOnly && session.starterDraft.text === input.value;
  if (
    !readOnlyStarter &&
    !retry &&
    !session.messages.length &&
    message !== '/compact'
  ) {
    const starter = chatStarters.find(({ id }) => id === session.starter);
    if (starter && !message.startsWith(chatCopy(starter.prompt).split('\n')[0]))
      message +=
        '\n\n' + chatCopy(['本次任务：', 'Task: ']) + chatCopy(starter.title);
  }
  const workspaceRequest = taskWorkspaceActive;
  const creatingTask = taskWorkspaceActive && taskWorkspace.creating;
  const workspaceSelection = taskWorkspace.selected;
  const workspaceWasDirty =
    workspaceRequest &&
    workspaceSelection &&
    (!taskWorkspace.context() || taskWorkspace.hasEdits());
  if (retry && originalUser) {
    const checking = new AbortController();
    session.abort = checking;
    session.recovery = 'checking';
    session.busy = true;
    session.pending = true;
    session.error = '';
    session.errorCode = undefined;
    renderChat();
    input.focus();
    try {
      const id = conversationId ?? originalUser.id;
      const saved = await inspectSavedChatTurn(
        id,
        originalUser.id,
        AbortSignal.any([checking.signal, AbortSignal.timeout(15_000)]),
      );
      if (checking.signal.aborted) throw checking.signal.reason;
      if (saved.start < 0 && saved.running) {
        session.error = t('chat.otherRequestRunning');
        session.errorCode = 'CHAT_RESULT_UNCONFIRMED';
        session.retryText = message;
        return;
      }
      if (saved.start >= 0) {
        if (!adoptChatConversation(session, sessionKey, id, workspaceRequest))
          return;
        const previous = session.history;
        const retain =
          previous &&
          previous.start <= saved.start &&
          previous.start + previous.records.length >= saved.start;
        session.history = {
          start: retain ? previous.start : saved.start,
          total: saved.value.messageCount ?? saved.records.length,
          records: [
            ...(retain
              ? previous.records.slice(0, saved.start - previous.start)
              : []),
            ...saved.records.slice(saved.start),
          ],
          repairIds: previous?.repairIds ?? new Map(),
        };
        applyChatHistory(session, saved.value, id);
        if (saved.readOnly) {
          session.error = '';
          session.errorCode = undefined;
          session.retryText = undefined;
          session.retryTurn = session.messages.find(
            (item) => item.role === 'user' && item.id === originalUser.id,
          );
          session.recovery = saved.running ? 'following' : undefined;
          session.followBottom = false;
          return;
        }
      }
    } catch (error) {
      if (!(
        error instanceof ApiError &&
        error.code === 'CONVERSATION_NOT_FOUND' &&
        !conversationId
      )) {
        session.error = t(
          checking.signal.aborted
            ? 'chat.checkCancelled'
            : 'chat.savedCheckFailed',
        );
        session.errorCode = 'CHAT_RESULT_UNCONFIRMED';
        session.retryText = message;
        return;
      }
    } finally {
      session.busy = false;
      session.pending = false;
      if (session.abort === checking) session.abort = undefined;
      if (session.recovery === 'checking') session.recovery = undefined;
      if (activeSession() === session) {
        const cancelOwned = document.activeElement === $('#chat-stop');
        renderChat(true);
        if (
          cancelOwned &&
          (document.activeElement === document.body ||
            document.activeElement === $('#chat-stop'))
        )
          ($('#chat-messages [data-chat-retry]') ?? input).focus({
            preventScroll: true,
          });
      }
    }
    if (
      activeSession() !== session ||
      workspaceRequest !== taskWorkspaceActive ||
      (workspaceRequest && workspaceSelection !== taskWorkspace.selected)
    ) {
      session.error = t('chat.checkScopeChanged');
      session.errorCode = 'CHAT_RESULT_UNCONFIRMED';
      session.retryText = message;
      if (activeSession() === session) renderChat(true);
      return;
    }
  }
  if (
    workspaceWasDirty ||
    (workspaceRequest &&
      workspaceSelection &&
      (!taskWorkspace.context() || taskWorkspace.hasEdits()))
  ) {
    toast(
      activeLanguage() === 'en'
        ? 'Wait for the task to load, and save or refresh any edited code first.'
        : '请等待任务加载完成；如有未保存的代码编辑，请先保存或刷新。',
      true,
    );
    return;
  }
  const taskContext = retry
    ? originalUser?.parts.find((part) => part.type === 'data-task-context')
        ?.data
    : workspaceRequest
      ? taskWorkspace.context()
      : session.taskContext;
  const researchContext = retry
    ? originalUser?.parts.find((part) => part.type === 'data-research-context')
        ?.data
    : session.researchContext;
  if (!retry) {
    const userMessage: ChatMessage = {
      id: createClientId(),
      role: 'user',
      parts: [{ type: 'text', text: message }],
    };
    if (taskContext)
      userMessage.parts.push({ type: 'data-task-context', data: taskContext });
    if (researchContext)
      userMessage.parts.push({
        type: 'data-research-context',
        data: researchContext,
      });
    if (session.purpose) userMessage.metadata = { purpose: session.purpose };
    session.taskContext = undefined;
    session.researchContext = undefined;
    session.messages.push(userMessage);
    session.retryTurn = userMessage;
  }
  session.busy = true;
  session.pending = true;
  session.error = '';
  session.errorCode = undefined;
  session.retryText = undefined;
  session.streamingId = undefined;
  session.followBottom = true;
  if (!retry) {
    input.value = '';
    session.draft = '';
    session.starterDraft = undefined;
    input.style.height = '';
  }
  renderChat();
  input.focus();
  const controller = new AbortController();
  session.abort = controller;
  const turn = retry ? originalUser! : session.retryTurn!;
  if (retry) session.retryTurn = turn;
  const adoptConversation = (returnedId: string) =>
    adoptChatConversation(session, sessionKey, returnedId, workspaceRequest);
  let receivedResponse = false;
  try {
    const response = await fetch('/api/agent/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-omniweaver-ui': '1' },
      signal: controller.signal,
      body: JSON.stringify({
        message,
        turnId: turn.id,
        ...(turn.metadata?.purpose ? { purpose: turn.metadata.purpose } : {}),
        ...(researchContext ? { researchContext } : {}),
        ...(taskContext ? { taskContext } : {}),
        ...(conversationId ? { conversationId } : {}),
        ...(retry ? { retry: true } : {}),
      }),
    });
    receivedResponse = true;
    const returnedId = response.headers.get('x-conversation-id');
    if (returnedId) adoptConversation(returnedId);
    if (!response.ok || !response.body) {
      const detail = (await response.json().catch(() => ({}))) as {
        message?: string;
        error?: string;
      };
      if (typeof detail.error === 'string') session.errorCode = detail.error;
      throw new Error(
        detail.message ||
          detail.error ||
          t('errors.requestFailed', { status: response.status }),
      );
    }
    session.pending = false;
    if (retry) {
      const lastUser = session.messages.findLastIndex(
        (item) => item.role === 'user',
      );
      if (lastUser >= 0)
        session.messages = session.messages.slice(0, lastUser + 1);
    }
    let final: ChatMessage | undefined;
    let streamError: string | undefined;
    for await (const update of readUIMessageStream<ChatMessage>({
      stream: uiChunkStream(response.body),
      onError: (error) => {
        streamError ??=
          error instanceof Error ? error.message : t('chat.streamError');
      },
    })) {
      final = update;
      session.streamingId = update.id;
      const index = session.messages.findIndex((item) => item.id === update.id);
      if (index >= 0) session.messages[index] = update;
      else session.messages.push(update);
      if (activeSession() === session) scheduleChatRender();
    }
    if (!final) {
      if (!controller.signal.aborted)
        throw new Error(streamError ?? t('chat.noAnswerError'));
      session.messages.push({
        id: createClientId(),
        role: 'assistant',
        parts: [{ type: 'text', text: t('chat.stoppedGenerating') }],
        metadata: { status: 'aborted' },
      });
    } else if (controller.signal.aborted) {
      final = {
        ...final,
        metadata: { ...final.metadata, status: 'aborted' },
      };
      const index = session.messages.findIndex((item) => item.id === final!.id);
      if (index >= 0) session.messages[index] = final;
    } else if (streamError) {
      // The stream failed before the server persisted its own metadata, so
      // mark this message locally. The reason stays behind a hover marker
      // instead of being printed into the answer area.
      final = {
        ...final,
        metadata: { ...final.metadata, status: 'failed', error: streamError },
      };
      const index = session.messages.findIndex((item) => item.id === final!.id);
      if (index >= 0) session.messages[index] = final;
    }
    if (
      !streamError &&
      final &&
      !controller.signal.aborted &&
      !final.parts.some(
        (part) =>
          (part.type === 'text' && part.text.trim()) ||
          part.type === 'reasoning' ||
          isToolPart(part),
      )
    )
      throw new Error(t('chat.noAnswerError'));
    session.retryText = undefined;
  } catch (error) {
    if (controller.signal.aborted) {
      if (!session.messages.some((item) => item.role === 'assistant'))
        session.messages.push({
          id: createClientId(),
          role: 'assistant',
          parts: [{ type: 'text', text: t('chat.stoppedGenerating') }],
          metadata: { status: 'aborted' },
        });
    } else {
      session.error = !receivedResponse
        ? t('chat.connectionInterrupted')
        : error instanceof Error
          ? error.message
          : t('chat.streamError');
      session.retryText = message;
    }
  } finally {
    session.busy = false;
    session.pending = false;
    session.streamingId = undefined;
    session.abort = undefined;
    if (workspaceRequest) {
      await taskWorkspace.reload();
      taskWorkspace.refreshCurrent();
      if (creatingTask && taskWorkspaceActive && activeSession() === session) {
        const holder = document.createElement('div');
        const assistant = session.messages.findLast(
          (m) => m.role === 'assistant',
        );
        holder.innerHTML = taskCardPlaceholders(assistant?.parts ?? [], applications.chatResult);
        const createdId =
          holder.querySelector<HTMLElement>('[data-task-id]')?.dataset.taskId;
        if (createdId) {
          taskConversations.set(createdId, chatState.sessionKey);
          taskConversations.delete('new');
          saveTaskConversations();
          taskWorkspace.select(createdId);
        }
      }
    }
    if (session.errorCode === 'CONVERSATION_TURN_RECORDED') {
      adoptConversation(conversationId ?? turn.id);
      session.loaded = false;
      if (activeSession() === session) await loadChatHistory(true);
    }
    if (activeSession() === session) renderChat();
    void applications.refresh();
    void loadConversations();
  }
}
async function saveProxySettings(value: string | null) {
  const button = $<HTMLButtonElement>('#proxy-form button[type="submit"]');
  if (button.disabled) return;
  const controls = [
    ...$('#proxy-form').querySelectorAll<HTMLInputElement | HTMLButtonElement>(
      'input,button',
    ),
  ];
  const label = button.innerHTML;
  $('#proxy-form').setAttribute('aria-busy', 'true');
  controls.forEach((control) => (control.disabled = true));
  button.textContent = t('proxy.saving');
  try {
    const result = await api<{ proxy: ProxySettings }>(
      '/settings/proxy',
      'PUT',
      { proxyUrl: value },
    );
    proxyState.proxy = result.proxy;
    proxyState.writeVersion++;
    delete $<HTMLInputElement>('#proxy-input').dataset.edited;
    syncSettingsDrafts();
    proxyState.error = '';
    toast(value ? t('toast.proxySaved') : t('toast.proxyCleared'));
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('toast.proxySaveFailed'),
      true,
    );
  } finally {
    $('#proxy-form').removeAttribute('aria-busy');
    controls.forEach((control) => (control.disabled = false));
    button.innerHTML = label;
    renderSettings();
  }
}
function acceptLlmSettings({ llm, modelInfo }: LlmSettingsResult) {
  llmState.settings = { ...llm, profiles: llm.profiles ?? [] };
  llmState.modelInfo = modelInfo ?? null;
}

async function writeLlmSettings(
  input: unknown,
  section: 'profiles' | 'repair' | 'applications',
) {
  if (llmState.saving) throw new Error(t('llm.saveBusy'));
  llmState.saving = true;
  renderLlm();
  try {
    const path =
      section === 'profiles' ? '/settings/llm/profiles' : '/settings/llm';
    const result = await api<LlmSettingsResult>(path, 'PUT', input);
    acceptLlmSettings(result);
    llmState.writeVersion += 1;
    llmState.error = '';
    return result;
  } finally {
    llmState.saving = false;
    renderLlm();
  }
}

function setLlmEditor(id: string | null | undefined, focusId?: string) {
  llmState.editId = id;
  $('#llm-test-result').hidden = true;
  llmState.clearKey = false;
  llmState.feedback = '';
  llmKeyDraftOrigin = undefined;
  $('#llm-form')
    .querySelectorAll<HTMLElement>('[data-edited]')
    .forEach((field) => delete field.dataset.edited);
  $<HTMLInputElement>('#llm-key').value = '';
  $<HTMLDetailsElement>('#llm-advanced').open = false;
  renderLlm();
  syncSettingsDrafts();
  if ($('#settings-llm').hidden || $('#settings-page').hidden) return;
  if (id !== undefined) {
    $('#llm-editor-title').focus();
  } else {
    const edit =
      focusId &&
      document.querySelector<HTMLElement>(
        `[data-llm-edit="${CSS.escape(focusId)}"]`,
      );
    (edit || $('#llm-add')).focus();
  }
}

function llmEditorMessage(
  state: 'loading' | 'failure' | 'success',
  text: string,
) {
  const note = $('#llm-test-result');
  note.hidden = false;
  note.dataset.state = state;
  note.textContent = text;
}

function llmLibraryMessage(
  message: string,
  state: 'loading' | 'success' | 'failure' = 'success',
) {
  llmState.feedback = message;
  $('#llm-feedback').dataset.state = state;
  renderLlmLibrary();
}

async function saveLlmProfile() {
  const id = llmState.editId;
  if (id === undefined) return;
  const name = $<HTMLInputElement>('#llm-name').value.trim();
  llmEditorMessage('loading', t('llm.savingProfile'));
  try {
    const { savedProfileId } = await writeLlmSettings(
      {
        action: 'save',
        ...(id ? { id } : {}),
        ...llmConnectionDraft(),
        name,
        timeoutSeconds: Number($<HTMLInputElement>('#llm-timeout').value),
      },
      'profiles',
    );
    const newProfile = llmState.settings?.profiles.find(
      (profile) => profile.id === savedProfileId,
    );
    setLlmEditor(undefined, newProfile?.id);
    const title = newProfile ? llmProfileName(newProfile) : name;
    llmLibraryMessage(t('llm.profileSaved', { name: title }));
    if (!$<HTMLInputElement>('#llm-general-model').value)
      $('#llm-general-model').focus();
  } catch (error) {
    llmEditorMessage(
      'failure',
      `${t('toast.llmSaveFailed')} ${error instanceof Error ? error.message : ''}`,
    );
  }
}

function confirmDeleteLlmProfile() {
  const profile = editedLlmProfile();
  const settings = llmState.settings;
  if (!profile || !settings || llmState.saving) return;
  const active = settings.activeProfileId === profile.id;
  const alternatives = active
    ? settings.profiles.filter(
        (item) => item.id !== profile.id && item.endpoint,
      )
    : [];
  const dialog = document.createElement('dialog');
  dialog.className = 'compact-dialog llm-delete-dialog';
  dialog.setAttribute('aria-labelledby', 'llm-delete-title');
  dialog.innerHTML = `<form class="login-panel">
    <h2 id="llm-delete-title">${escape(t('llm.deleteTitle', { name: llmProfileName(profile) }))}</h2>
    <p class="settings-hint">${t(active ? (alternatives.length ? 'llm.deleteActiveHint' : 'llm.deleteLastHint') : 'llm.deleteHint')}</p>
    ${
      alternatives.length
        ? `<label class="llm-name-field">${t('llm.replacement')}<select required name="replacementId"><option value="">${t('llm.selectReplacement')}</option>${alternatives
            .map(
              (item) =>
                `<option value="${escape(item.id)}">${escape([llmProfileName(item), item.endpoint].filter(Boolean).join(' · '))}</option>`,
            )
            .join('')}</select></label>`
        : ''
    }
    <p class="settings-error" role="alert" data-error hidden></p>
    <div class="settings-actions">
      <button class="button secondary" type="button" data-cancel autofocus>${t('auth.cancel')}</button>
      <button class="button danger-outline" type="submit">${t('llm.deleteConfirm')}</button>
    </div>
  </form>`;
  document.body.append(dialog);
  dialog
    .querySelector('[data-cancel]')!
    .addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => {
    if (llmState.saving) event.preventDefault();
  });
  dialog.addEventListener('close', () => dialog.remove());
  const form = dialog.querySelector('form')!;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (llmState.saving) return;
    const replacementId = new FormData(form).get('replacementId');
    const controls = [
      ...form.querySelectorAll<HTMLButtonElement | HTMLSelectElement>(
        'button,select',
      ),
    ];
    controls.forEach((control) => (control.disabled = true));
    try {
      await writeLlmSettings(
        {
          action: 'delete',
          id: profile.id,
          ...(replacementId ? { replacementId } : {}),
        },
        'profiles',
      );
      dialog.close();
      setLlmEditor(undefined, llmState.settings?.activeProfileId ?? undefined);
      const replacement = alternatives.find(
        (item) => item.id === replacementId,
      );
      llmLibraryMessage(
        replacement
          ? t('llm.deletedAndSwitched', { name: llmProfileName(replacement) })
          : t('llm.deleted', { name: llmProfileName(profile) }),
      );
    } catch (error) {
      const note = dialog.querySelector<HTMLElement>('[data-error]')!;
      note.textContent =
        error instanceof Error ? error.message : t('toast.llmSaveFailed');
      note.hidden = false;
    } finally {
      controls.forEach((control) => (control.disabled = false));
    }
  });
  dialog.showModal();
}

async function saveLlmRepair() {
  try {
    await writeLlmSettings(
      {
        repairEnabled: $<HTMLInputElement>('#llm-enabled').checked,
        autoRepair: $<HTMLInputElement>('#llm-auto-repair').checked,
        repairRetentionDays: $<HTMLInputElement>('#repair-retention-days')
          .valueAsNumber,
      },
      'repair',
    );
    $('#repair-form')
      .querySelectorAll<HTMLElement>('[data-edited]')
      .forEach((field) => delete field.dataset.edited);
    syncSettingsDrafts();
    renderLlm();
    toast(t('toast.repairSaved'));
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('toast.llmSaveFailed'),
      true,
    );
  }
}

async function loadOlderRepairs(button: HTMLButtonElement) {
  const { selected, repairs } = state;
  if (!selected || state.tab !== 'repairs' || button.disabled) return;
  button.disabled = true;
  try {
    const page = await api<RepairRecord[]>(`/sources/${selected}/repairs?limit=51&offset=${repairs.length}`);
    if (selected !== state.selected || state.repairs !== repairs || state.tab !== 'repairs' ||
        !applications.view('source.repair-history')) return;
    state.repairs = [...new Map([...repairs,...page.slice(0,50)].map(row => [row.id,row])).values()];
    state.repairsMayHaveMore = page.length > 50 && state.repairs.length > repairs.length;
    renderDetail();
    renderData();
  } catch {
    if (button.isConnected) toast(t('errors.loadFailed'),true);
  } finally {
    button.disabled = false;
  }
}
async function loadSelected(append = false) {
  if (!state.selected) {
    renderData();
    return;
  }
  const selected = state.selected;
  const requestId = ++state.requestId;
  const limit = append ? 30 : Math.max(30, Math.min(200, state.items.length));
  state.loading = true;
  renderData();
  try {
    const [items, runs, repairs] = await Promise.allSettled([
      api<StoredItem[]>(
        `/sources/${selected}/items?limit=${limit}&offset=${append ? state.items.length : 0}`,
      ),
      api<CollectionRun[]>(`/sources/${selected}/runs?limit=50`),
      applications.view('source.repair-history')
        ? api<RepairRecord[]>(`/sources/${selected}/repairs?limit=51`)
        : Promise.resolve([]),
    ]);
    if (state.selected !== selected || requestId !== state.requestId) return;
    state.itemsUnavailable = items.status === 'rejected' && (!append || !state.items.length);
    if (items.status === 'fulfilled') {
      state.itemsMayHaveMore = items.value.length >= limit;
      state.items = append
        ? [
            ...new Map(
              [...state.items, ...items.value].map((item) => [item.id, item]),
            ).values(),
          ]
        : items.value;
    } else if (append) {
      toast(t('data.itemsUnavailable'), true);
    }
    if (runs.status === 'fulfilled' && Array.isArray(runs.value))
      state.runs = runs.value;
    if (repairs.status === 'fulfilled' && Array.isArray(repairs.value)) {
      state.repairsMayHaveMore = repairs.value.length > 50;
      state.repairs = repairs.value.slice(0, 50);
    }
    renderDetail();
  } catch (error) {
    if (requestId === state.requestId)
      toast(
        error instanceof Error ? error.message : t('errors.loadFailed'),
        true,
      );
  } finally {
    if (requestId === state.requestId) {
      state.loading = false;
      renderData();
    }
  }
}
let sourceStatisticsRead: Promise<void> | undefined;
function refreshSourceStatistics() {
  if (sourceStatisticsRead) return sourceStatisticsRead;
  state.statistics = 'loading';
  const previous = new Map(state.sources.map(source => [source.id, {
    itemCount: source.itemCount,
    recentItemCount: source.recentItemCount,
  }]));
  sourceStatisticsRead = (async () => {
    try {
      const overview = await api<{ sources: SourceSummary[] }>('/overview');
      if (!Array.isArray(overview.sources)) throw new TypeError('Invalid source statistics');
      const counts = new Map(overview.sources.map(source => [source.id, source]));
      state.sources = state.sources.map(source => {
        const value = counts.get(source.id);
        const before = previous.get(source.id);
        // A completed local change owns its newer count; other sources can still
        // receive this read. Directory identity and metadata come from catalog.
        if (!value ||
          source.itemCount !== before?.itemCount ||
          source.recentItemCount !== before?.recentItemCount)
          return source;
        return {
          ...source,
          ...(typeof value.itemCount === 'number' ? { itemCount: value.itemCount } : {}),
          ...(typeof value.recentItemCount === 'number' ? { recentItemCount: value.recentItemCount } : {}),
        };
      });
      state.statistics = state.sources.every(source =>
        source.itemCount !== undefined && source.recentItemCount !== undefined,
      ) ? 'ready' : 'unavailable';
    } catch {
      state.statistics = 'unavailable';
    }
    if (!$('#collection-view').hidden && !$('#data-footer').querySelector('button:active')) {
      renderOverview();
      renderDetail();
      if (!itemActionsPopover.matches(':popover-open') && !itemDeleteDialog.open)
        renderData();
    }
  })().finally(() => {
    sourceStatisticsRead = undefined;
  });
  return sourceStatisticsRead;
}
async function refresh() {
  if (!applications.enabled('collection')) return;
  if (activeRefresh) return activeRefresh;
  activeRefresh = (async () => {
    const full =
      Boolean(workspaceLocation('sources')) && !$('#collection-view').hidden;
    const detailRequest = state.requestId;
    try {
      const catalog = await api<{
        sources: SourceCatalogEntry[];
        serverTime: string;
      }>('/sources/catalog');
      if (!Array.isArray(catalog.sources)) throw new TypeError('Invalid source catalog');
      sourceCatalogRead = true;
      state.online = true;
      state.updatedAt = catalog.serverTime;
      sourceCatalog = new Map(catalog.sources.map(source => [source.id, source]));
      platformNavigation.update(catalog.sources);
      if (!full || $('#collection-view').hidden) {
        renderConnectionStatus();
        if (!$('#chat-page').hidden) scheduleChatRender();
        return;
      }
      const previousSources = new Map(
        state.sources.map((source) => [source.id, source]),
      );
      state.sources = catalog.sources.map((source) => {
        const current = previousSources.get(source.id);
        const {itemCount: _items, recentItemCount: _recent, ...entry} = source as SourceView;
        return {
          ...entry,
          ...(current?.itemCount === undefined ? {} : {itemCount: current.itemCount}),
          ...(current?.recentItemCount === undefined ? {} : {recentItemCount: current.recentItemCount}),
          ...(current && Date.parse(current.updatedAt) > Date.parse(source.updatedAt)
            ? sourceConfigFields(current) : {}),
        };
      });
      sourceCatalog = new Map(
        state.sources.map((source) => [source.id, source]),
      );
      state.overviewLoaded = true;
      if (!current()) {
        state.selected =
          workspaceLocation('sources')?.id ?? state.sources[0]?.id ?? '';
        state.items = [];
        state.itemsUnavailable = false;
        state.itemsMayHaveMore = false;
        state.runs = [];
        state.repairs = [];
      }
      if (state.sources.length) void refreshSourceStatistics();
      renderOverview();
      if (!$('#chat-page').hidden) scheduleChatRender();
      void topicNavigation.refresh();
      void platformNavigation.refresh();
      if (!$('#collection-view').hidden && state.requestId === detailRequest)
        await loadSelected();
    } catch {
      if (!full) {
        sourceCatalogRead = true;
        state.online = false;
        renderConnectionStatus();
        return;
      }
      state.online = false;
      state.overviewLoaded = true;
      renderOverview();
      renderData();
    }
  })().finally(() => {
    activeRefresh = undefined;
  });
  return activeRefresh;
}
function updateSourceLocation(
  id = state.selected,
  view = state.tab,
  push = true,
) {
  const link = workspaceLocation('sources');
  if (!link || $('#collection-view').hidden || !id) return;
  const href = workspaceHref(
    'sources',
    id,
    view === 'runs' && id === link.id ? link.runId : undefined,
    link.parent,
    view === 'items' ? undefined : view,
  );
  if (location.hash !== href)
    history[push ? 'pushState' : 'replaceState'](null, '', href);
}
function select(id: string, tab: typeof state.tab = 'items') {
  updateSourceLocation(id, tab);
  if (state.selected === id) {
    if (state.tab !== tab) {
      state.tab = tab;
      renderData();
    }
    return;
  }
  state.selected = id;
  state.items = [];
  state.itemsUnavailable = false;
  state.itemsMayHaveMore = false;
  state.runs = [];
  state.repairs = [];
  state.filter = '';
  state.tab = tab;
  filterInput.value = '';
  renderOverview();
  return loadSelected();
}
function openArticle(item: StoredItem, trigger: HTMLElement) {
  dialogTrigger = trigger;
  dialogNativeReturn = document.activeElement;
  renderArticle(item, false);
  dialog.showModal();
}
function itemActionError(error: unknown) {
  if (error instanceof ApiError && error.code === 'SOURCE_BUSY')
    return t('itemDelete.busy');
  if (error instanceof ApiError && error.code === 'STORAGE_PREVIEW_CHANGED')
    return t('storage.previewChanged');
  if (error instanceof ApiError && error.code === 'STORAGE_ITEM_PROTECTED')
    return t('storage.protected');
  return error instanceof Error ? error.message : t('errors.loadFailed');
}
function renderItemActions(item: StoredItem) {
  const label = t('itemActions.forItem', { title: itemDisplayTitle(item) });
  return `<button class="item-actions-trigger" type="button" data-item-actions="${escape(item.id)}" title="${t('itemActions.label')}" aria-label="${escape(label)}" aria-expanded="false" aria-controls="item-actions-popover" popovertarget="item-actions-popover">${icon('more')}</button>`;
}
function closeItemActions() {
  if (itemActionsPopover.matches(':popover-open'))
    itemActionsPopover.hidePopover();
}
function positionItemActions() {
  if (!itemActionsPopover.matches(':popover-open')) return false;
  const trigger = itemActionsTrigger;
  if (!trigger?.isConnected || !trigger.checkVisibility()) {
    closeItemActions();
    return false;
  }
  const anchor = trigger.getBoundingClientRect();
  if (
    anchor.bottom <= 0 ||
    anchor.top >= innerHeight ||
    anchor.right <= 0 ||
    anchor.left >= innerWidth
  ) {
    closeItemActions();
    return false;
  }
  const { width, height } = itemActionsPopover.getBoundingClientRect();
  const gap = 4;
  const edge = 8;
  const top =
    anchor.bottom + gap + height <= window.innerHeight - edge
      ? anchor.bottom + gap
      : anchor.top - height - gap;
  itemActionsPopover.style.left = `${Math.max(edge, Math.min(anchor.right - width, window.innerWidth - width - edge))}px`;
  itemActionsPopover.style.top = `${Math.max(edge, top)}px`;
  return true;
}
window.addEventListener('scroll', positionItemActions, {
  capture: true,
  passive: true,
});
window.addEventListener('resize', positionItemActions);
itemActionsPopover.addEventListener('beforetoggle', (event) => {
  itemActionsTrigger?.setAttribute(
    'aria-expanded',
    String(event.newState === 'open'),
  );
});
itemActionsPopover.addEventListener('toggle', (event) => {
  if (event.newState === 'open' && positionItemActions())
    $('#item-action-delete').focus({ preventScroll: true });
});
function confirmDeleteItem(
  item: StoredItem,
  trigger: HTMLElement,
  preview?: ItemDeletionPreview,
) {
  const confirm = itemDeleteDialog;
  if (confirm.open) return;
  const title = itemDisplayTitle(item);
  const source = state.sources.find(({ id }) => id === item.sourceId);
  confirm.innerHTML = `<form class="item-delete-form">
    <h2 id="item-delete-title">${t('itemDelete.title')}</h2>
    <div class="item-delete-preview">
      <span>${escape(source?.name)}</span>
      <strong>${escape(title)}</strong>
    </div>
    <p id="item-delete-hint">${preview?.protected ? t('storage.protected') : t('itemDelete.hint')}</p>
    ${preview && !preview.protected ? `<p class="item-delete-preview">${t('storage.reclaim', { size: storageSize(preview.mediaBytes) })}</p>` : ''}
    <p class="settings-error" role="alert" hidden></p>
    <div class="item-delete-actions">
      <button class="button secondary" type="button" autofocus>${t('cancel')}</button>
      <button class="button destructive" type="submit" ${preview?.protected ? 'hidden' : ''}>${t('itemDelete.action')}</button>
    </div>
  </form>`;
  const cancel = confirm.querySelector<HTMLButtonElement>('[type=button]')!;
  const submit = confirm.querySelector<HTMLButtonElement>('[type=submit]')!;
  const error = confirm.querySelector<HTMLElement>('[role=alert]')!;
  let removed = false;
  cancel.onclick = () => confirm.close();
  confirm.oncancel = (event) => {
    if (submit.disabled) event.preventDefault();
  };
  confirm.onclose = () => {
    if (!removed && trigger.isConnected) trigger.focus({ preventScroll: true });
  };
  confirm.querySelector('form')!.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled || submit.hidden) return;
    submit.disabled = cancel.disabled = true;
    submit.textContent = t('itemDelete.pending');
    error.hidden = true;
    let result: { mediaCleaned: boolean };
    try {
      const query = preview
        ? '?' +
          new URLSearchParams({
            contentHash: preview.contentHash,
            mediaBytes: String(preview.mediaBytes),
          })
        : '';
      result = await api(`/items/${item.id}${query}`, 'DELETE');
    } catch (failure) {
      error.textContent = itemActionError(failure);
      error.hidden = false;
      submit.disabled = cancel.disabled = false;
      submit.textContent = t('itemDelete.action');
      if (
        failure instanceof ApiError &&
        ['STORAGE_PREVIEW_CHANGED', 'STORAGE_ITEM_PROTECTED'].includes(
          failure.code ?? '',
        )
      ) {
        submit.hidden = true;
        cancel.focus();
      } else submit.focus();
      return;
    }
    removed = true;
    const entries = [
      ...$('#data-content').querySelectorAll<HTMLElement>('[data-item]'),
    ];
    const index = entries.findIndex((entry) => entry.dataset.item === item.id);
    const neighbor = (entries[index + 1] ?? entries[index - 1])?.dataset.item;
    if (state.selected === item.sourceId && state.tab === 'items') {
      state.requestId++;
      state.loading = false;
      state.items = state.items.filter(({ id }) => id !== item.id);
      const active = current();
      if (active) {
        if (active.itemCount !== undefined)
          active.itemCount = Math.max(0, active.itemCount - 1);
        if (active.recentItemCount !== undefined &&
          Date.parse(item.firstSeenAt) >= Date.now() - 86_400_000)
          active.recentItemCount = Math.max(0, active.recentItemCount - 1);
      }
      renderOverview();
      renderData();
    }
    confirm.close();
    if (preview && !$('#settings-storage').hidden) {
      void storageWorkspace?.refresh(true);
      void refreshStorageStatus();
      $('#storage-back').focus({ preventScroll: true });
    }
    const next = neighbor
      ? document.querySelector<HTMLElement>(
          `#data-content [data-item="${CSS.escape(neighbor)}"]`,
        )
      : null;
    const fallback = state.filter ? filterInput : $('#tab-items');
    if (!preview) (next ?? fallback).focus({ preventScroll: true });
    toast(
      t(result.mediaCleaned ? 'itemDelete.deleted' : 'itemDelete.mediaFailed'),
      !result.mediaCleaned,
    );
  };
  confirm.showModal();
}

function showDeletedItems(sourceId: string) {
  if (deletedRecordsRequest?.sourceId === sourceId) return;
  deletedRecordsRequest?.controller.abort();
  const controller = new AbortController();
  const { signal } = controller;
  deletedRecordsRequest = { sourceId, controller };
  const view = $('#deleted-items-view');
  const rows: DeletedRecord[] = [];
  const path = `/sources/${sourceId}/item-exclusions`;
  const pageSize = 30;
  view.innerHTML = `<p class="deleted-record-error" role="alert" hidden></p><div data-records aria-live="polite"></div><button class="button secondary" type="button" data-more hidden></button>`;
  const list = view.querySelector<HTMLElement>('[data-records]')!;
  const notice = view.querySelector<HTMLElement>('[role=alert]')!;
  const more = view.querySelector<HTMLButtonElement>('[data-more]')!;
  let hasMore = true;
  let busy = false;

  function render() {
    list.innerHTML = rows.length
      ? `<ul class="deleted-record-list">${rows
          .map(
            ({ externalId, deletedAt }, index) =>
              `<li class="deleted-record"><div><code>${escape(externalId)}</code><time datetime="${escape(deletedAt)}">${time(deletedAt)}</time></div><button class="button secondary" type="button" data-allow="${index}">${t('itemDelete.allow')}</button></li>`,
          )
          .join('')}</ul>`
      : hasMore
        ? ''
        : `<p class="deleted-record-empty">${t('itemDelete.empty')}</p>`;
    more.hidden = !hasMore;
    more.textContent = t('data.loadMore');
  }

  async function load() {
    if (busy) return;
    busy = more.disabled = true;
    notice.hidden = true;
    more.hidden = false;
    more.textContent = t('data.loading');
    try {
      const records = await api<DeletedRecord[]>(
        `${path}?limit=${pageSize}&offset=${rows.length}`,
        'GET',
        undefined,
        signal,
      );
      if (signal.aborted) return;
      rows.push(...records);
      hasMore = records.length === pageSize;
      render();
      if (
        document.activeElement === document.body &&
        more.hidden &&
        rows.length
      )
        list
          .querySelector<HTMLElement>('[data-allow]')
          ?.focus({ preventScroll: true });
    } catch (failure) {
      if (signal.aborted) return;
      notice.textContent = itemActionError(failure);
      notice.hidden = false;
      more.textContent = t('itemDelete.retry');
    } finally {
      busy = more.disabled = false;
    }
  }

  list.onclick = async (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-allow]',
    );
    if (!button || busy) return;
    const index = Number(button.dataset.allow);
    const { externalId } = rows[index];
    busy = button.disabled = more.disabled = true;
    notice.hidden = true;
    try {
      await api(path, 'DELETE', { externalId }, signal);
      if (signal.aborted) return;
      rows.splice(index, 1);
      if (!rows.length && hasMore) {
        busy = false;
        await load();
      } else render();
      const next = list.querySelector<HTMLElement>(
        `[data-allow="${Math.min(index, rows.length - 1)}"]`,
      );
      (next ?? $('#tab-deleted')).focus({ preventScroll: true });
      toast(t('itemDelete.allowed'));
    } catch (failure) {
      if (signal.aborted) return;
      notice.textContent = itemActionError(failure);
      notice.hidden = false;
      button.disabled = false;
      button.focus({ preventScroll: true });
    } finally {
      busy = more.disabled = false;
    }
  };
  more.onclick = () => void load();
  void load();
}
function renderArticle(item: StoredItem, showOriginal: boolean) {
  const source = state.sources.find((source) => source.id === item.sourceId);
  const url = urlSafe(item.url);
  const kind = contentKind(item, source?.contentKind);
  const translation = kind === 'document' ? item.translation : undefined;
  const display =
    translation && !showOriginal ? translatedDocument(item) : item;
  const title = display.title?.trim();
  const lang =
    translation && !showOriginal
      ? ` lang="${translation.language === 'zh' ? 'zh-CN' : 'en'}"`
      : '';
  const reading = document.createElement('template');
  reading.innerHTML = contentBody(display);
  const attachments = reading.content.querySelector('.content-attachments');
  attachments?.remove();
  const normalize = (value?: string | null) =>
    value?.replace(/\s+/g, ' ').trim() ?? '';
  const summary = normalize(display.summary);
  const hasBody = Boolean(
    display.content?.trim() || display.contentHtml?.trim(),
  );
  const showSummary =
    hasBody &&
    summary &&
    summary !== normalize(title) &&
    summary !== normalize(reading.content.textContent);
  if (!hasBody && summary && summary === normalize(title))
    reading.content.querySelector('.content-plain')?.remove();
  if (attachments) reading.content.append(attachments);
  const body = reading.innerHTML.trim()
    ? `<div class="article-html"${lang}>${reading.innerHTML}</div>`
    : '';
  const translationControl = translation
    ? `<div class="article-translation"><span>${translationLabel(item, showOriginal)}</span><button class="button secondary" type="button" id="switch-article-language">${t(showOriginal ? 'translation.showTranslation' : 'translation.showOriginal')}</button></div>`
    : '';
  dialog.setAttribute(
    'aria-labelledby',
    title ? 'article-title' : 'article-dialog-label',
  );
  $('#article-content').innerHTML =
    `<div class="drawer-top"><span id="article-dialog-label">${icon('file')}${t('article.header')}</span><button class="icon-button button" id="close-dialog" aria-label="${t('article.closeAria')}" autofocus>${icon('close')}</button></div><div class="drawer-body"><div class="eyebrow">${escape(item.extra?.publisher || source?.name || '')}</div>${title ? `<h2 id="article-title"${lang}>${escape(title)}</h2>` : ''}<div class="drawer-meta"><span>${t('article.publishedAt', { time: publicationTime(item) })}</span><span>${escape(item.author || '')}</span></div>${translationControl}${showSummary ? `<section class="article-summary"><h3>${t('article.summaryHeading')}</h3><p${lang}>${escape(display.summary)}</p></section>` : ''}${!display.content && !display.contentHtml && display.summary ? `<div class="summary-label">${t('article.summaryOnly')}</div>` : ''}${body}${url ? `<a class="button primary original-link" href="${escape(url)}" target="_blank" rel="noopener noreferrer">${t('article.readOriginal')} ${icon('arrow')}</a>` : ''}<details class="record-info"><summary>${t('article.structured')}</summary><dl><dt>${t('article.firstSeen')}</dt><dd>${time(item.firstSeenAt)}</dd><dt>${t('article.lastSeen')}</dt><dd>${time(item.lastSeenAt)}</dd><dt>${t('article.externalId')}</dt><dd>${escape(item.externalId)}</dd></dl><pre>${escape(JSON.stringify(item, null, 2))}</pre></details></div>`;
  if (translation) {
    $('#switch-article-language').addEventListener('click', () => {
      renderArticle(item, !showOriginal);
      $('#switch-article-language').focus();
    });
  }
}
let secretsSource = '';
let secretNames: string[] = [];

async function openSecrets() {
  const source = current();
  if (!source) return;
  secretsSource = source.id;
  secretNames = [];
  secretsDialog.showModal();
  renderSecrets(true, true);
  try {
    const result = await api<{ names: string[] }>(
      `/sources/${source.id}/secrets`,
    );
    if (secretsSource !== source.id) return;
    secretNames = result.names;
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('toast.secretLoaded'),
      true,
    );
  }
  renderSecrets();
}
function renderSecrets(loading = false, reset = false) {
  const list = loading
    ? `<div class="subtle">${t('secrets.reading')}</div>`
    : secretNames.length
      ? secretNames
          .map(
            (name) =>
              `<div class="secret-row"><code>${escape(name)}</code><button class="text-button danger" data-secret-delete="${escape(name)}">${t('secrets.delete')}</button></div>`,
          )
          .join('')
      : `<div class="subtle">${t('secrets.empty')}</div>`;
  const existing = document.querySelector<HTMLElement>(
    '#secrets-content .secret-list',
  );
  // An asynchronous list response must not replace fields the owner is editing.
  if (existing && !reset) {
    existing.innerHTML = list;
    return;
  }
  const source = current();
  $('#secrets-content').innerHTML =
    `<div class="drawer-top"><span>${icon('key')}${t('secrets.header')}</span><button class="icon-button button" id="close-secrets" aria-label="${t('secrets.closeAria')}">${icon('close')}</button></div><div class="drawer-body"><div class="eyebrow">HOST-MANAGED SECRETS</div><h2 id="secrets-title">${t('secrets.heading', { name: source?.name ?? t('secrets.defaultName') })}</h2><p class="secret-intro">${t('secrets.intro')}</p><form id="secret-form" class="secret-form"><label for="secret-name">${t('secrets.nameLabel')}</label><input id="secret-name" name="name" list="secret-suggestions" maxlength="128" pattern="[a-z0-9][a-z0-9_.-]*" placeholder="${t('secrets.namePlaceholder')}" required autocomplete="off"/><datalist id="secret-suggestions"><option value="github_token"></option><option value="browser_cookies"></option><option value="reddit_token"></option></datalist><label for="secret-value">${t('secrets.valueLabel')}</label><textarea id="secret-value" name="value" rows="5" maxlength="65536" placeholder="${t('secrets.valuePlaceholder')}" required autocomplete="off" spellcheck="false"></textarea><button class="button primary" type="submit">${icon('check')}${t('secrets.save')}</button></form><h3 class="secret-heading">${t('secrets.savedHeading')}</h3><div class="secret-list">${list}</div></div>`;
}
async function saveSecret() {
  const name = $<HTMLInputElement>('#secret-name').value.trim();
  const value = $<HTMLTextAreaElement>('#secret-value').value;
  if (!secretsSource || !name || !value) return;
  const button = $<HTMLButtonElement>('#secret-form button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api<{ names: string[] }>(
      `/sources/${secretsSource}/secrets`,
      'PUT',
      { values: { [name]: value } },
    );
    secretNames = result.names;
    renderSecrets(false, true);
    toast(t('toast.secretSaved', { name }));
  } catch (error) {
    button.disabled = false;
    toast(
      error instanceof Error ? error.message : t('toast.secretSaveFailed'),
      true,
    );
  }
}
async function deleteSecret(name: string) {
  if (!secretsSource) return;
  try {
    const result = await api<{ names: string[] }>(
      `/sources/${secretsSource}/secrets/${encodeURIComponent(name)}`,
      'DELETE',
    );
    secretNames = result.names;
    renderSecrets();
    toast(t('toast.secretDeleted', { name }));
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('toast.secretDeleteFailed'),
      true,
    );
  }
}
async function runSource() {
  const id = state.selected;
  if (!id || state.sourceAction) return;
  state.sourceAction = { id, kind: 'collect' };
  renderOverview();
  try {
    const run = await api<CollectionRun>(`/sources/${id}/run`, 'POST');
    toast(
      run.status === 'succeeded'
        ? t('toast.collectDone', { count: run.itemCount })
        : t('toast.collectFailedReason', {
            reason: run.error ? failureText(run.error) : t('reason.viewLog'),
          }),
      run.status !== 'succeeded',
    );
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('toast.collectFailed'),
      true,
    );
  } finally {
    state.sourceAction = undefined;
    await refresh();
    renderOverview();
  }
}
async function repairSource() {
  const id = state.selected;
  if (!id || state.repairingSource) return;
  if(!applications.view('source.repair') || !applications.sourceEntries().length)return;
  state.repairingSource = id;
  if(applications.view('source.repair-history')){
    state.tab = 'repairs';
    updateSourceLocation();
  }
  renderOverview();
  try {
    const started = await api<{ started: boolean; repairId: string }>(
      `/sources/${id}/repair`,
      'POST',
    );
    toast(t('toast.repairStarted'));
    for (let i = 0; i < 1200; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if(!applications.enabled('repair'))break;
      const record = await api<RepairRecord>(
        `/repairs/${started.repairId}`,
      ).catch(() => null);
      if (!record || record.status === 'running') continue;
      const outcome = repairOutcome(record);
      toast(
        t(repairOutcomeLabels[outcome]),
        outcome === 'failed' || outcome === 'verification_failed',
      );
      break;
    }
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('toast.repairFailed'),
      true,
    );
  } finally {
    state.repairingSource = '';
    await refresh();
    renderOverview();
  }
}
async function selectSourceConnection() {
  const source = current();
  if (!source) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'compact-dialog';
  dialog.setAttribute('aria-labelledby', 'source-account-title');
  dialog.innerHTML = `<form class="login-panel"><span class="modal-eyebrow">${escape(source.name)}</span><h2 id="source-account-title">${t('auth.connection')}</h2><div data-connection-body><p role="status">${t('data.loading')}</p></div><div class="settings-actions"><button class="button secondary" type="button" data-cancel>${t('auth.cancel')}</button><button class="button primary" type="submit" disabled>${trReasoning('验证并关联', 'Verify and link')}</button></div><p class="settings-error" role="alert" data-error hidden></p></form>`;
  document.body.append(dialog);
  const submit = dialog.querySelector<HTMLButtonElement>('[type=submit]')!;
  const cancel = dialog.querySelector<HTMLButtonElement>('[data-cancel]')!;
  const error = dialog.querySelector<HTMLElement>('[data-error]')!;
  let available: AuthConnection[] = [];
  let saving = false;
  dialog.addEventListener('cancel', (event) => {
    if (saving) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (current()?.id === source.id)
      document.querySelector<HTMLElement>('#source-login')?.focus();
  });
  cancel.addEventListener('click', () => dialog.close());
  async function load() {
    submit.disabled = true;
    error.hidden = true;
    const body = dialog.querySelector<HTMLElement>('[data-connection-body]')!;
    const returnFocus = body.contains(document.activeElement);
    body.innerHTML = `<p role="status">${t('data.loading')}</p>`;
    try {
      const [result, secrets] = await Promise.all([
        api<{ items: AuthConnection[] }>('/auth/connections'),
        api<{ names: string[] }>(`/sources/${source!.id}/secrets`),
      ]);
      if (!dialog.open) return;
      available = result.items.filter(
        (item) => !source!.auth || item.driverKey === source!.auth.driverKey,
      );
      const selected = source!.auth?.connectionId ?? '';
      const missing =
        selected && !available.some((item) => item.id === selected);
      body.innerHTML = `<label class="account-rename-label">${t('auth.chooseConnection')}<select name="connection"><option value="">${t('auth.unbound')}</option>${missing ? `<option value="${escape(selected)}" selected disabled>${trReasoning('原账号暂不可用，请重新选择', 'Previous account unavailable; choose an account')}</option>` : ''}${available.map((item) => `<option value="${escape(item.id)}" ${item.id === selected ? 'selected' : ''}>${escape(item.accountName || item.label)} · ${escape(item.label)}${item.credentials[0] ? ` · ${escape(item.credentials[0].preview)}` : ''}</option>`).join('')}</select></label><p class="settings-hint">${t('auth.connectionHint')}</p>${secrets.names.length ? `<p class="settings-hint" data-legacy-credentials>${trReasoning('此来源还保存了独立凭据。请确认所选账号，关联后统一使用该账号的登录凭据，其他凭据保留。', 'This source also has separate credentials. Check the selected account. Linking uses its login credentials and retains other secrets.')}</p>` : ''}`;
      submit.disabled = false;
      if (returnFocus && document.activeElement === document.body)
        body.querySelector<HTMLSelectElement>('select')?.focus();
    } catch (failure) {
      if (!dialog.open) return;
      body.innerHTML = `<button type="button" class="button secondary" data-retry>${t('llm.retry')}</button>`;
      error.textContent =
        failure instanceof Error ? failure.message : t('errors.loadAuth');
      error.hidden = false;
      body
        .querySelector('[data-retry]')!
        .addEventListener('click', () => void load());
    }
  }
  dialog.querySelector('form')!.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled || saving) return;
    const select = dialog.querySelector<HTMLSelectElement>('select')!;
    const connection = available.find((item) => item.id === select.value);
    if (select.value && !connection) {
      error.textContent = trReasoning(
        '原账号暂不可用，请重新选择账号。',
        'The previous account is unavailable. Choose an account.',
      );
      error.hidden = false;
      select.focus();
      return;
    }
    const auth = connection
      ? { driverKey: connection.driverKey, connectionId: connection.id }
      : source.auth
        ? { driverKey: source.auth.driverKey, connectionId: null }
        : null;
    saving = true;
    submit.disabled = cancel.disabled = select.disabled = true;
    submit.textContent = trReasoning('正在验证…', 'Verifying…');
    error.hidden = true;
    try {
      await api(`/sources/${source.id}`, 'PUT', { auth }, undefined, source.updatedAt);
      saving = false;
      dialog.close();
      toast(
        trReasoning(
          '账号关联已保存，后续采集将使用该账号的最新凭据。',
          'Account link saved. Collection will use its latest credentials.',
        ),
      );
      await refresh();
    } catch (failure) {
      error.textContent =
        failure instanceof Error ? failure.message : t('toast.updateFailed');
      error.hidden = false;
    } finally {
      saving = false;
      submit.disabled = cancel.disabled = select.disabled = false;
      submit.textContent = trReasoning('验证并关联', 'Verify and link');
    }
  });
  dialog.showModal();
  await load();
}
async function toggleSource() {
  const source = current();
  if (!source || state.sourceAction) return;
  state.sourceAction = { id: source.id, kind: 'update' };
  renderDetail();
  try {
    const full = await api<Source>(`/sources/${source.id}`);
    const { name, url, type, code, config, useProxy, intervalSeconds } = full;
    await api(`/sources/${source.id}`, 'PUT', {
      name,
      url,
      type,
      code,
      config,
      useProxy,
      intervalSeconds,
      enabled: !full.enabled,
    }, undefined, full.updatedAt);
    toast(full.enabled ? t('toast.pausedCollect') : t('toast.enabledCollect'));
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('toast.updateFailed'),
      true,
    );
  } finally {
    state.sourceAction = undefined;
    await refresh();
  }
}
async function deleteSource() {
  const source = current();
  if (!source || state.sourceAction || source.running) return;
  if (!window.confirm(t('confirm.deleteSource', { name: source.name }))) return;
  state.sourceAction = { id: source.id, kind: 'delete' };
  renderOverview();
  try {
    await api(`/sources/${source.id}`, 'DELETE', undefined, undefined, source.updatedAt);
    // Apply the acknowledged deletion after any previously requested overview.
    await activeRefresh;
    state.sources = state.sources.filter(({ id }) => id !== source.id);
    if (state.selected === source.id) {
      const link = workspaceLocation('sources');
      if (link?.id === source.id)
        history.replaceState(
          null,
          '',
          workspaceHref('sources', undefined, undefined, link.parent),
        );
      state.selected = '';
      state.items = [];
      state.itemsUnavailable = false;
      state.runs = [];
      state.repairs = [];
      state.requestId++;
      state.loading = false;
      renderData();
    }
    toast(t('toast.sourceDeleted', { name: source.name }));
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('toast.deleteFailed'),
      true,
    );
  } finally {
    state.sourceAction = undefined;
    renderOverview();
    await refresh();
  }
}
async function setSourceProxy(enabled: boolean) {
  const source = current();
  if (!source || state.sourceAction) return;
  state.sourceAction = { id: source.id, kind: 'update' };
  renderDetail();
  try {
    // The API merges partial updates; no need to read and resend the full code.
    await api(`/sources/${source.id}`, 'PUT', { useProxy: enabled }, undefined, source.updatedAt);
    toast(enabled ? t('toast.proxyEnabled') : t('toast.proxyDisabled'));
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('toast.proxyUpdateFailed'),
      true,
    );
  } finally {
    state.sourceAction = undefined;
    await refresh();
  }
}
$('#app').addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  if (target.closest('.skip-to-content')) {
    event.preventDefault();
    $('#main-content').focus();
    return;
  }
  const asset = target.closest<HTMLElement>('[data-asset-preview]');
  if (asset) {
    event.preventDefault();
    previewAsset(asset.dataset.assetPreview!, undefined, asset);
    return;
  }
  const source = target.closest<HTMLElement>('[data-source]');
  if (source) {
    select(
      source.dataset.source!,
      state.tab === 'deleted' ? 'deleted' : 'items',
    );
    return;
  }
  const actions = target.closest<HTMLButtonElement>(
    '#data-content button[data-item-actions]',
  );
  if (actions) {
    if (
      itemActionsPopover.matches(':popover-open') &&
      itemActionsTrigger !== actions
    ) {
      event.preventDefault();
      itemActionsPopover.hidePopover();
      itemActionsTrigger = actions;
      itemActionsPopover.showPopover();
    } else {
      itemActionsTrigger = actions;
    }
    return;
  }
  if (target.closest('#item-action-delete')) {
    const trigger = itemActionsTrigger;
    const value = state.items.find(
      (item) => item.id === trigger?.dataset.itemActions,
    );
    closeItemActions();
    if (value && trigger?.isConnected) confirmDeleteItem(value, trigger);
    return;
  }
  const item = target.closest<HTMLElement>('[data-item]');
  if (item) {
    const value = state.items.find((value) => value.id === item.dataset.item);
    if (value) openArticle(value, item);
    return;
  }
  const deleteButton = target.closest<HTMLElement>('[data-secret-delete]');
  if (deleteButton) {
    void deleteSecret(deleteButton.dataset.secretDelete!);
    return;
  }
  const button = target.closest('button');
  if (!button) return;
  if (button.id === 'find-data-source') {
    button.focus({ preventScroll: true });
    platformNavigation.find('sources');
    return;
  }
  if (button.hasAttribute('data-chat-followup')) {
    const result = activeSession()
      .messages.flatMap((message) => message.parts)
      .findLast((part) => part.type === 'data-repair-result');
    if (result?.type !== 'data-repair-result') return;
    const prompt = t('chat.followupPrompt', {
      sourceId: result.data.sourceId ?? '',
      conversationId: chatState.conversationId ?? '',
      diagnosis: result.data.diagnosis ?? '',
    });
    $('#new-chat').click();
    const input = $<HTMLTextAreaElement>('#chat-input');
    input.value = prompt;
    activeSession().draft = prompt;
    resizeChatInput();
    syncChatControls();
    input.focus();
    return;
  }
  if (button.dataset.chatSource) {
    navigatePlatform('sources');
    void select(button.dataset.chatSource);
    return;
  }
  if (button.dataset.chatRepair) {
    lastRepairId = button.dataset.chatRepair;
    navigatePlatform('chat');
    openChatMode('auto_repair');
    void selectConversation(button.dataset.chatRepair);
    return;
  }
  if (['refresh', 'retry'].includes(button.id)) void refresh();
  if (button.id === 'clear-source-filters') {
    state.sourceQuery = '';
    state.statusFilter = 'all';
    state.typeFilter = 'all';
    sourceSearch.value = '';
    sourceStatusFilter.value = 'all';
    sourceTypeFilter.value = 'all';
    renderOverview();
  }
  if (button.id === 'run-source') void runSource();
  if (button.id === 'repair-source') void repairSource();
  if (button.id === 'show-failing-sources') {
    state.sourceQuery = '';
    state.typeFilter = 'all';
    state.statusFilter = 'persistent';
    $<HTMLInputElement>('#source-search').value = '';
    $<HTMLSelectElement>('#source-type-filter').value = 'all';
    const filter = $<HTMLSelectElement>('#source-status-filter');
    filter.value = 'persistent';
    renderOverview();
    document.querySelector<HTMLDetailsElement>('.source-panel')!.open = true;
    filter.focus();
    filter.scrollIntoView({ block: 'nearest' });
  }
  if (button.id === 'toggle-source') void toggleSource();
  if (button.id === 'delete-source') void deleteSource();
  if (button.id === 'manage-secrets') void openSecrets();
  if (button.id === 'add-source') startCreationChat('add-source');
  if (button.id === 'connect-site-chat') startCreationChat('login');
  if (button.id === 'add-report-source') void showReportDialog();
  if (button.id === 'source-config')
    void (current()?.type === 'report'
      ? showReportDialog(state.selected)
      : openSourceConfig());
  if (button.id === 'close-secrets') secretsDialog.close();
  if (button.id === 'load-more') void loadSelected(true);
  if (button.id === 'load-more-repairs' && button instanceof HTMLButtonElement) void loadOlderRepairs(button);
  if (button.id === 'retry-items') void loadSelected();
  if (
    [
      'tab-items',
      'tab-runs',
      'tab-repairs',
      'tab-deleted',
      'show-error-log',
    ].includes(button.id)
  ) {
    state.tab =
      button.id === 'tab-items'
        ? 'items'
        : button.id === 'tab-repairs'
          ? 'repairs'
          : button.id === 'tab-deleted'
            ? 'deleted'
            : 'runs';
    updateSourceLocation();
    renderData();
  }
  if(button.closest('.tabs-row') && histories.sourceTab(button.dataset.appHistory)){
    state.tab=button.dataset.appHistory;
    updateSourceLocation();
    renderData();
  }
  if (button.id === 'retry-source-location') {
    const source = workspaceLocation('sources');
    if (source?.id) {
      button.disabled = true;
      button.textContent = trReasoning('正在重试…', 'Retrying…');
      void showSourceWorkspace(source.id, source.runId, {
        fromTopic: Boolean(source.parent),
        view: source.view,
        retry: true,
      }).finally(() => {
        if (button.isConnected) {
          button.disabled = false;
          button.textContent = trReasoning('重试', 'Retry');
        }
      });
    }
  }
  if (button.id === 'close-dialog') dialog.close();
  if (button.hasAttribute('data-workbench-find')) {
    platformNavigation.find();
    return;
  }
  if (button.id === 'app-tab-marketplace') navigatePlatform('marketplace');
  if (button.id === 'app-tab-applications' || button.id === 'nav-applications') navigatePlatform('applications');
  if (button.id === 'nav-settings') {
    navigatePlatform('settings');
  }
  if (button.id === 'storage-alert' || target.closest('#storage-alert')) {
    showSettings(true);
    selectSettingsSection('storage');
  }
  if (button.id === 'return-topic') {
    const parent =
      workspaceLocation('tasks')?.parent ??
      workspaceLocation('research')?.parent ??
      workspaceLocation('sources')?.parent;
    if (parent && location.hash !== parent) history.pushState(null, '', parent);
    void showTopicWorkspace(topicLocation()?.id);
    return;
  }
  const destination = button.id === 'nav-tasks' ? 'tasks'
    : button.id === 'nav-research' ? 'research'
    : button.id === 'nav-all' ? 'sources' : undefined;
  if (destination && topicNavigation.openEntry(destination)) return;
  if (button.id === 'nav-tasks') {
    navigatePlatform('tasks');
    return;
  }
  if (button.id === 'nav-research') {
    navigatePlatform('research');
    return;
  }
  if (button.id === 'nav-chat') {
    navigatePlatform('chat');
  }
  if (button.id === 'nav-all') {
    navigatePlatform('sources');
  }
  if (button.id === 'new-chat') {
    newChat();
    if (!matchMedia('(max-width: 900px)').matches) $('#chat-input').focus();
    return;
  }
  if (button.id === 'clear-proxy') {
    void saveProxySettings(null);
  }
  if (target.closest('#source-login, [data-bind-source]')) {
    if (!applications.enabled('accounts')) return;
    void selectSourceConnection();
    return;
  }
  const section = target.closest<HTMLElement>('[data-settings-section]');
  if (section) {
    selectSettingsSection(section.dataset.settingsSection!);
    return;
  }
  if (button.id === 'clear-auth-filters') {
    authState.query = '';
    authState.filter = 'all';
    $<HTMLInputElement>('#auth-search').value = '';
    $<HTMLSelectElement>('#auth-filter').value = 'all';
    renderAuth();
    $('#auth-search').focus();
    return;
  }
  const newAccount = target.closest<HTMLElement>('[data-auth-new]');
  if (newAccount) {
    newAccount.focus({ preventScroll: true });
    const site = authState.sites.find(
      (s) => s.key === newAccount.dataset.authNew,
    )!;
    if (site.canSetup)
      void openAuthSetup(
        api,
        site.key,
        site.name,
        async () => {
          await loadAuth();
          if (authState.error) throw new Error(authState.error);
        },
        escape,
        (templateConnectionId) =>
          chooseLogin(site.key, true, templateConnectionId),
      ).catch((error) =>
        window.alert(
          error instanceof Error ? error.message : t('auth.setupFailed'),
        ),
      );
    else chooseLogin(site.key, true);
    return;
  }
  const authLogin = target.closest<HTMLElement>('[data-auth-login]');
  if (authLogin) {
    chooseLogin(authLogin.dataset.authLogin!, false);
    return;
  }
  const manage = target.closest<HTMLElement>('[data-auth-manage]');
  if (manage) {
    manageAccount(manage.dataset.authManage!, manage);
    return;
  }
  if (button.id === 'restart-login') {
    void restartLogin();
    return;
  }
  if (button.id === 'stop-login') {
    cancelLogin();
    return;
  }
  if (button.id === 'retry-login' && loginRequest) {
    const request = loginRequest;
    void startLogin({
      key: request.key,
      method: request.method,
      newAccount: request.newAccount,
      templateConnectionId: request.templateConnectionId,
      ...(!loginState.session && request.requestId
        ? { requestId: request.requestId, retry: true }
        : {}),
    });
    return;
  }
  if (button.hasAttribute('data-login-reveal')) {
    const field = button.previousElementSibling as HTMLInputElement;
    const visible = field.type === 'password';
    field.type = visible ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(visible));
    button.textContent = t(
      visible ? 'login.hideCredential' : 'login.showCredential',
    );
    button.setAttribute('aria-label', button.textContent);
    return;
  }
  if (button.id === 'change-login-method' && loginRequest) {
    chooseLogin(
      loginRequest.key,
      loginRequest.newAccount,
      loginRequest.templateConnectionId,
    );
    return;
  }
  if (button.dataset.loginCopy) {
    const code = document.getElementById(button.dataset.loginCopy);
    if (code)
      void copyText(code.textContent ?? '', button).then((copied) => {
        if (!button.isConnected) return;
        const note = button.parentElement?.querySelector(
          '[data-login-copy-note]',
        );
        if (note)
          note.textContent = t(
            copied ? 'login.codeCopied' : 'login.copyCodeManual',
          );
        if (!copied) window.getSelection()?.selectAllChildren(code);
      });
    return;
  }
  if (button.id === 'retry-auth') void loadAuth();
  if (button.id === 'close-login' || button.id === 'close-login-done') {
    if (button.id === 'close-login') void cancelLogin();
    else cancelLogin();
    return;
  }
});
$('#app').addEventListener('change', (event) => {
  const target = event.target as HTMLInputElement;
  if (target.id === 'use-proxy') void setSourceProxy(target.checked);
});
$('#auth-search').addEventListener('input', (event) => {
  authState.query = (event.target as HTMLInputElement).value;
  renderAuth();
});
$('#auth-filter').addEventListener('change', (event) => {
  authState.filter = (event.target as HTMLSelectElement).value;
  renderAuth();
});
$('.settings-nav').addEventListener('keydown', (event) => {
  const key = (event as KeyboardEvent).key;
  const tabs = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-settings-section]:not([hidden])'),
  );
  const index = tabs.indexOf(event.target as HTMLButtonElement);
  if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key))
    return;
  event.preventDefault();
  const next =
    key === 'Home'
      ? 0
      : key === 'End'
        ? tabs.length - 1
        : (index + (key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next].focus();
  selectSettingsSection(tabs[next].dataset.settingsSection!);
});
for (const id of [
  'account-dialog',
  'account-delete-dialog',
  'login-method-dialog',
]) {
  const modal = $<HTMLDialogElement>(`#${id}`);
  modal.addEventListener('cancel', (event) => {
    if (modal.hasAttribute('aria-busy')) event.preventDefault();
  });
  modal.addEventListener('click', (event) => {
    if (event.target === modal && !modal.hasAttribute('aria-busy'))
      if (modal.dispatchEvent(new Event('cancel', { cancelable: true })))
        modal.close();
  });
}
$('#account-dialog').addEventListener('close', () => {
  const dialog = $<HTMLDialogElement>('#account-dialog');
  if (dialog.open) return;
  accountRead?.abort();
  accountRead = undefined;
  const active = document.activeElement;
  if (
    active !== accountDismissedFocus &&
    active instanceof HTMLElement &&
    active !== document.body &&
    !dialog.contains(active) &&
    active.checkVisibility()
  )
    return;
  restoreAccountFocus(accountFocusId);
});
function languageReloadHasChanges() {
  return (
    routingDirty ||
    Boolean(
      document.querySelector(
        '#settings-page [data-edited]:not(#default-language), #translation-form [data-edited], .task-model-settings[data-model-edited]',
      ),
    ) ||
    [...chatSessions.values()].some((session) =>
      Boolean(session.draft?.trim()),
    ) ||
    Boolean($<HTMLTextAreaElement>('#chat-input').value.trim()) ||
    [...document.querySelectorAll<HTMLElement>('.task-card-host')].some(
      taskCardHasUnsavedChanges,
    ) ||
    taskWorkspace.hasUnsavedChanges() ||
    topicWorkspace.hasUnsavedChanges() ||
    researchWorkspace.hasUnsavedChanges() ||
    Boolean(storageWorkspace?.hasUnsavedChanges())
  );
}
function syncLanguageControls() {
  const busy = languageState.saving || languageState.checking;
  document
    .querySelector('#language-form')
    ?.setAttribute('aria-busy', String(busy));
  document
    .querySelector('#nav-language')
    ?.setAttribute('aria-busy', String(busy));
  document
    .querySelectorAll<HTMLSelectElement | HTMLButtonElement>(
      '#nav-language, #default-language, #language-form [type=submit]',
    )
    .forEach((control) => {
      control.disabled = busy;
    });
  const save = document.querySelector<HTMLButtonElement>(
    '#language-form [type=submit]',
  );
  if (save) {
    const apply =
      languageState.unconfirmed === undefined &&
      languageState.remote !== undefined &&
      languageState.remote !== activeLanguage() &&
      $<HTMLSelectElement>('#default-language').value === languageState.remote;
    save.textContent = t(
      languageState.saving
        ? 'language.saving'
        : apply
          ? 'language.apply'
          : 'language.save',
    );
  }
  const note = document.querySelector<HTMLElement>('#language-note');
  if (note) {
    note.hidden = !languageState.note;
    note.textContent = languageState.note ? t(languageState.note) : '';
    note.classList.toggle(
      'settings-error',
      languageState.unconfirmed !== undefined,
    );
  }
  const check = document.querySelector<HTMLButtonElement>('#check-language');
  if (check) {
    check.hidden = languageState.unconfirmed === undefined;
    check.disabled = busy;
    check.textContent = t(
      languageState.checking ? 'language.checking' : 'language.check',
    );
  }
  for (const control of document.querySelectorAll<HTMLElement>(
    '#nav-language, #default-language',
  )) {
    const details =
      languageState.note && languageState.note !== 'language.applied';
    const description = [
      control.id === 'default-language' ? 'language-default-hint' : '',
      details ? 'language-note' : '',
    ]
      .filter(Boolean)
      .join(' ');
    if (description) control.setAttribute('aria-describedby', description);
    else control.removeAttribute('aria-describedby');
    if (details) control.title = t(languageState.note);
    else control.removeAttribute('title');
  }
}
function restoreLanguageAction(
  trigger: HTMLElement | undefined,
  href: string,
  priorFocus?: Element | null,
) {
  if (
    !trigger?.isConnected ||
    languageState.interacted ||
    href !== location.href ||
    (document.activeElement !== document.body &&
      document.activeElement !== trigger &&
      document.activeElement !== priorFocus)
  )
    return;
  if ($('#language-form').contains(trigger)) {
    const target =
      languageState.unconfirmed === undefined
        ? $('#language-note')
        : $('#check-language');
    if (target.checkVisibility()) {
      target.tabIndex = languageState.unconfirmed === undefined ? -1 : 0;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest' });
      return;
    }
  }
  if (trigger.checkVisibility()) trigger.focus({ preventScroll: true });
}
for (const event of [
  'input',
  'change',
  'pointerdown',
  'keydown',
  'wheel',
  'submit',
])
  document.addEventListener(
    event,
    (event) => {
      if (!languageState.saving && !languageState.checking) return;
      if (
        event.target instanceof Element &&
        event.target.closest('#nav-language, #language-form')
      )
        return;
      languageState.interacted = true;
    },
    { capture: true, passive: event === 'wheel' },
  );

async function saveLanguage(
  select: HTMLSelectElement,
  trigger: HTMLElement = select,
) {
  if (languageState.saving || languageState.checking) return;
  const href = location.href;
  const priorFocus = document.activeElement;
  languageState.interacted = false;
  const language: Lang = select.value === 'en' ? 'en' : 'zh';
  const reload = language !== activeLanguage();
  const hadChanges = languageReloadHasChanges();
  if (reload && hadChanges && !window.confirm(t('language.discardChanges'))) {
    if (select.id === 'nav-language') select.value = activeLanguage();
    return;
  }
  languageState.version++;
  languageState.saving = true;
  languageState.interacted = false;
  let reloading = false;
  syncLanguageControls();
  if (select.id === 'nav-language') toast(t('language.saving'));
  try {
    const result = await api<{
      language?: unknown;
      languageExplicit?: unknown;
    }>('/settings/language', 'PUT', { language });
    if (result.language !== language || result.languageExplicit !== true)
      throw new Error('LANGUAGE_WRITE_UNCONFIRMED');
    languageState.remote = language;
    languageState.unconfirmed = undefined;
    languageState.note = 'language.applied';
    localStorage.setItem('ui_language', language);
    for (const field of ['#nav-language', '#default-language']) {
      const control = $<HTMLSelectElement>(field);
      control.value = language;
      delete control.dataset.edited;
    }
    syncSettingsDrafts();
    if (
      reload &&
      !languageState.interacted &&
      (hadChanges || !languageReloadHasChanges())
    ) {
      reloading = true;
      location.reload();
    } else {
      languageState.note = reload
        ? 'language.reloadDeferred'
        : 'language.applied';
      if (select.id === 'nav-language' || languageState.interacted)
        toast(t(languageState.note));
    }
  } catch {
    languageState.remote = undefined;
    languageState.unconfirmed = language;
    languageState.note = 'language.saveUnconfirmed';
    if (select.id === 'nav-language') select.value = activeLanguage();
    if (select.id === 'nav-language' || languageState.interacted)
      toast(t('language.saveUnconfirmed'), true);
  } finally {
    languageState.saving = false;
    syncLanguageControls();
    syncSettingsDrafts();
    if (!reloading) restoreLanguageAction(trigger, href, priorFocus);
  }
}
$('#check-language').addEventListener('click', async () => {
  const target = languageState.unconfirmed;
  if (!target || languageState.saving || languageState.checking) return;
  const trigger = $('#check-language');
  const href = location.href;
  const priorFocus = document.activeElement;
  languageState.interacted = false;
  languageState.checking = true;
  syncLanguageControls();
  try {
    const result = await api<{ language?: Lang; languageExplicit?: boolean }>(
      '/settings',
    );
    if (!result.language || !languages.includes(result.language))
      throw new Error('LANGUAGE_READ_UNCONFIRMED');
    languageState.remote = result.language;
    if (result.language === target && result.languageExplicit === true) {
      languageState.unconfirmed = undefined;
      languageState.note =
        result.language === activeLanguage()
          ? 'language.applied'
          : 'language.reloadDeferred';
      localStorage.setItem('ui_language', result.language);
      for (const selector of ['#nav-language', '#default-language']) {
        const field = $<HTMLSelectElement>(selector);
        if (!field.dataset.edited || field.value === target) {
          field.value = result.language;
          delete field.dataset.edited;
        }
      }
    } else languageState.note = 'language.checkUnconfirmed';
  } catch {
    languageState.note = 'language.checkUnconfirmed';
  } finally {
    languageState.checking = false;
    syncLanguageControls();
    syncSettingsDrafts();
    restoreLanguageAction(trigger, href, priorFocus);
  }
});
const themeToggle = $<HTMLButtonElement>('#toggle-theme');
function renderThemeToggle() {
  const dark = activeTheme() === 'dark';
  const label = t(dark ? 'theme.switchLight' : 'theme.switchDark');
  themeToggle.innerHTML = `${icon(dark ? 'sun' : 'moon')}<span>${label}</span>`;
  themeToggle.setAttribute('aria-label', label);
  themeToggle.title = label;
}
renderThemeToggle();
themeToggle.addEventListener('click', () => {
  setTheme(activeTheme() === 'dark' ? 'light' : 'dark');
});
document.addEventListener('themechange', renderThemeToggle);

$('#nav-language').addEventListener('change', (event) => {
  void saveLanguage(event.target as HTMLSelectElement, event.target as HTMLElement);
});
$('#language-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const language = $<HTMLSelectElement>('#default-language');
  const submitter = (event as SubmitEvent).submitter;
  if (!language.disabled) void saveLanguage(language, submitter instanceof HTMLElement ? submitter : language);
});
$('#translation-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const field = $<HTMLInputElement>('#article-translation');
  const task = $<HTMLSelectElement>('#translation-task');
  const button = $<HTMLButtonElement>('#translation-form button');
  if (field.disabled || !applications.view('settings.translation')) return;
  $('#translation-form').setAttribute('aria-busy', 'true');
  field.disabled = task.disabled = button.disabled = true;
  try {
    await api('/settings/translation', 'PUT', {
      enabled: field.checked,
      taskId: task.value || null,
    });
    translationWriteVersion++;
    delete field.dataset.edited;
    delete task.dataset.edited;
    syncSettingsDrafts();
    toast(t('translation.saved'));
    void refresh();
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('translation.saveFailed'),
      true,
    );
  } finally {
    $('#translation-form').removeAttribute('aria-busy');
    field.disabled = task.disabled = button.disabled = false;
  }
});
function resizeChatInput() {
  const input = $<HTMLTextAreaElement>('#chat-input');
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
}
function isRepairConversation() {
  return (
    !taskWorkspaceActive &&
    (chatState.mode === 'auto_repair' || activeSession().kind === 'auto_repair')
  );
}
function renderChatPrompt(session: ChatSession) {
  const host = $('#chat-prompt');
  const prompt = session.prompt;
  if (!prompt) {
    if (!host.hidden) {
      host.hidden = true;
      host.innerHTML = '';
      delete host.dataset.key;
    }
    return;
  }
  host.hidden = false;
  const key = `${prompt.system.length}:${prompt.user.length}:${prompt.tools.join(',')}`;
  if (host.dataset.key === key) return;
  const open = host.querySelector('details')?.open ?? false;
  host.dataset.key = key;
  const meta = t('chat.repairPromptMeta', {
    system: prompt.system.length.toLocaleString(locale()),
    user: prompt.user.length.toLocaleString(locale()),
  });
  const tools = prompt.tools.map((tool) => escape(tool)).join(' · ');
  host.innerHTML = `<details class="chat-prompt"${open ? ' open' : ''}><summary><span class="chat-prompt-title">${t('chat.repairPrompt')}</span><span class="chat-prompt-meta">${meta}</span></summary><div class="chat-prompt-body">${tools ? `<div class="chat-prompt-tools">${t('chat.repairPromptTools')}：${tools}</div>` : ''}<div class="chat-prompt-section"><div class="chat-prompt-label">${t('chat.repairPromptSystem')}</div><pre>${escape(prompt.system)}</pre></div><div class="chat-prompt-section"><div class="chat-prompt-label">${t('chat.repairPromptUser')}</div><pre>${escape(prompt.user)}</pre></div></div></details>`;
}
function syncChatNote() {
  const readOnly = isRepairConversation();
  const form = $<HTMLFormElement>('#chat-form');
  const wasHidden = form.hidden;
  form.hidden = readOnly;
  if (wasHidden && !readOnly) resizeChatInput();
  $('#chat-note').textContent = readOnly
    ? t('chat.repairNote')
    : activeSession().recovery === 'following'
      ? t('chat.followingSaved')
      : activeSession().purpose === 'topic'
        ? t('chat.topicNote')
        : chatCopy([
            'Enter 发送 · Shift + Enter 换行',
            'Enter to send · Shift + Enter for a new line',
          ]);
}
function syncChatControls() {
  syncResearchContext();
  const input = $<HTMLTextAreaElement>('#chat-input');
  const session = activeSession();
  const starter = chatStarters.find(({ id }) => id === session.starter);
  input.placeholder = taskWorkspaceActive
    ? chatCopy([
        '描述这条工作流需要达到的结果',
        'Describe the outcome you want from this workflow',
      ])
    : starter
      ? chatCopy(starter.placeholder)
      : session.purpose === 'topic'
        ? t('chat.topicPlaceholder')
        : chatCopy(['给 OmniWeaver 发消息…', 'Message OmniWeaver…']);
  const send = $<HTMLButtonElement>('#chat-send');
  const stop = $<HTMLButtonElement>('#chat-stop');
  send.disabled =
    input.disabled ||
    isRepairConversation() ||
    session.busy ||
    session.historyLoading ||
    (Boolean(chatState.conversationId) &&
      !session.loaded &&
      !session.messages.length) ||
    deletingConversations.has(chatState.conversationId ?? '') ||
    chatState.conversations.find((item) => item.id === chatState.conversationId)
      ?.status === 'running' ||
    !input.value.trim();
  stop.hidden = isRepairConversation() || !session.busy;
  stop.textContent = t(
    session.recovery === 'checking' ? 'chat.cancelCheck' : 'chat.stop',
  );
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    '#chat-messages [data-chat-retry]',
  ))
    button.disabled = Boolean(session.busy || session.historyLoading);
}
const chatStarterDialog = $<HTMLDialogElement>('#chat-starter-dialog');
let pendingStarter:
  | { session: ChatSession; draft: string; text: string; readOnly: boolean }
  | undefined;

function applyChatStarter(text: string, readOnly: boolean) {
  const input = $<HTMLTextAreaElement>('#chat-input');
  const session = activeSession();
  input.value = text;
  session.draft = text;
  session.starterDraft = { text, readOnly };
  resizeChatInput();
  syncChatControls();
  input.focus();
  const firstField = /\n[^\n]+?[：:][ \t]*/.exec(text);
  const caret = firstField
    ? firstField.index + firstField[0].length
    : text.length;
  input.setSelectionRange(caret, caret);
}

function chooseChatStarter(text: string, readOnly = false) {
  const session = activeSession();
  const input = $<HTMLTextAreaElement>('#chat-input');
  const draft = input.value;
  if (readOnly && !draft.trim()) {
    applyChatStarter(text, true);
    void sendChat();
  } else if (!draft.trim() || draft === session.starterDraft?.text) {
    applyChatStarter(text, readOnly);
  } else if (draft === text) {
    input.focus();
  } else {
    pendingStarter = { session, draft, text, readOnly };
    chatStarterDialog.returnValue = '';
    chatStarterDialog.showModal();
  }
}

chatStarterDialog.addEventListener('close', () => {
  const pending = pendingStarter;
  pendingStarter = undefined;
  if (
    chatStarterDialog.returnValue !== 'replace' ||
    !pending ||
    pending.session !== activeSession() ||
    $<HTMLTextAreaElement>('#chat-input').value !== pending.draft
  )
    return;
  applyChatStarter(pending.text, pending.readOnly);
});

$('#chat-input').addEventListener('input', () => {
  activeSession().draft = $<HTMLTextAreaElement>('#chat-input').value;
  resizeChatInput();
  syncChatControls();
});
$('#research-context').addEventListener('change', (event) => {
  const scope = (event.target as HTMLSelectElement).value;
  const context = activeSession().researchContext;
  if (context && (scope === 'item' || scope === 'similar'))
    context.scope = scope;
  syncResearchContext();
});
$('#research-context').addEventListener('click', (event) => {
  if (!(event.target as HTMLElement).closest('[data-research-clear]')) return;
  activeSession().researchContext = undefined;
  syncResearchContext();
});
function syncChatJump() {
  const list = $('#chat-messages');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const jump = list.querySelector<HTMLElement>('[data-chat-jump]');
  if (jump) jump.hidden = atBottom;
  return atBottom;
}
let chatTranscriptVisible = false;
new ResizeObserver(() => {
  const list = $('#chat-messages');
  const visible = list.checkVisibility();
  if (visible && !chatTranscriptVisible && activeSession().followBottom)
    list.scrollTop = list.scrollHeight;
  chatTranscriptVisible = visible;
  syncChatJump();
}).observe($('#chat-messages'));
$('#chat-messages').addEventListener('scroll', () => {
  if (chatState.suppressScroll) return;
  activeSession().followBottom = syncChatJump();
});
$('#chat-input').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  void sendChat();
});
$('#chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void sendChat();
});
$('#chat-stop').addEventListener('click', () => {
  $('#chat-stop').focus({ preventScroll: true });
  activeSession().abort?.abort();
});
$('#chat-messages').addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  const activitySummary = target.closest<HTMLElement>(
    '.chat-activity > summary',
  );
  if (activitySummary?.parentElement instanceof HTMLDetailsElement) {
    const details = activitySummary.parentElement;
    const key = details.dataset.key;
    if (key?.startsWith('activity:'))
      setTimeout(
        () =>
          chatState.activityOpen.set(
            key.slice('activity:'.length),
            details.open,
          ),
        0,
      );
  }
  if (target.closest('[data-chat-model-setup]')) {
    history.replaceState(
      { ...history.state, modelSetupSession: chatState.sessionKey },
      '',
      location.href,
    );
    settingsSection = 'llm';
    navigatePlatform('settings');
    const heading = $('#settings-llm .llm-page-header h2');
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (target.closest('[data-chat-retry]')) {
    void sendChat(true);
    return;
  }
  if (target.closest('[data-chat-jump]')) {
    const list = $('#chat-messages');
    list.scrollTop = list.scrollHeight;
    target.closest<HTMLElement>('[data-chat-jump]')?.setAttribute('hidden', '');
    return;
  }
  const earlierTrigger = target.closest<HTMLElement>('[data-chat-earlier]');
  if (earlierTrigger) {
    void loadEarlierChatHistory(earlierTrigger);
    return;
  }
  if (target.closest('[data-chat-history-retry]')) {
    void loadChatHistory();
    return;
  }
  if (target.closest('[data-chat-open-records]')) {
    setChatHistoryOpen(true);
    $('#chat-history-search').focus();
    return;
  }
  const category = target.closest<HTMLElement>('[data-chat-category]')?.dataset
    .chatCategory;
  if (category) {
    const list = $('#chat-messages');
    const scroll = list.scrollTop;
    chatState.starterCategory = category as StarterCategory;
    renderChat();
    list.scrollTop = scroll;
    list
      .querySelector<HTMLElement>(`[data-chat-category="${category}"]`)
      ?.focus({ preventScroll: true });
    return;
  }
  const starter = target.closest<HTMLElement>('[data-chat-starter]')?.dataset
    .chatStarter;
  if (starter || target.closest('[data-chat-clear-starter]')) {
    const session = activeSession();
    if (starter !== session.starter) {
      const input = $<HTMLTextAreaElement>('#chat-input');
      if (input.value === session.starterDraft?.text) {
        input.value = '';
        session.draft = '';
        resizeChatInput();
      }
      session.starterDraft = undefined;
    }
    session.starter = starter;
    session.purpose =
      starter === 'create-topic' || starter === 'edit-topic'
        ? 'topic'
        : undefined;
    renderChat();
    const focus = starter
      ? '[data-chat-clear-starter]'
      : '[data-chat-category][aria-pressed="true"]';
    $(focus).focus({ preventScroll: true });
    return;
  }
  const example = target.closest<HTMLElement>('[data-chat-example]')?.dataset
    .chatExample;
  if (example || target.closest('[data-chat-template]')) {
    const starter = chatStarters.find(
      ({ id }) => id === activeSession().starter,
    );
    const template = example ?? (starter && chatCopy(starter.prompt));
    if (template) chooseChatStarter(template);
    return;
  }
  const suggestion = target.closest<HTMLElement>('[data-chat-suggestion]')
    ?.dataset.chatSuggestion;
  if (suggestion) {
    chooseChatStarter(suggestion, true);
    return;
  }
  const copy = target.closest<HTMLElement>('[data-copy-code]');
  if (copy) {
    const pre = copy.closest('pre');
    const code = pre?.querySelector('code')?.textContent ?? '';
    if (!navigator.clipboard) return;
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        copy.textContent = t('chat.copied');
        setTimeout(() => {
          copy.textContent = t('chat.copy');
        }, 1200);
      })
      .catch(() => undefined);
  }
});
const chatHistorySidebar = $('.chat-sidebar');
const chatActionMenu = $('#chat-conversation-menu');
const chatDeleteDialog = $<HTMLDialogElement>('#chat-delete-dialog');
let menuTrigger: HTMLButtonElement | undefined;
let deleteTarget: string | undefined;

for (const button of chatHistorySidebar.querySelectorAll<HTMLButtonElement>(
  '[data-chat-mode]',
)) {
  button.addEventListener('click', () =>
    openChatMode(button.dataset.chatMode as ChatConversation['kind']),
  );
}
$('#chat-history-toggle').addEventListener('click', () => {
  if (matchMedia('(max-width: 900px)').matches)
    setChatHistoryOpen(!chatHistorySidebar.hasAttribute('data-history-open'));
  else
    setDesktopHistoryCollapsed(
      !chatHistorySidebar.hasAttribute('data-history-collapsed'),
    );
});
matchMedia('(max-width: 900px)').addEventListener(
  'change',
  syncChatHistoryToggle,
);
$('#chat-history-panel').addEventListener('focusout', (event) => {
  const panel = event.currentTarget as HTMLElement;
  const toggle = $('#chat-history-toggle');
  // CSS may blur a hidden field before the media-query callback can return focus.
  if (
    event.relatedTarget ||
    panel.checkVisibility() ||
    !toggle.checkVisibility()
  )
    return;
  if (
    document.activeElement === document.body ||
    panel.contains(document.activeElement)
  )
    toggle.focus({ preventScroll: true });
});
syncChatHistoryToggle();
chatHistorySidebar.addEventListener('keydown', (event) => {
  if (
    event.key !== 'Escape' ||
    chatActionMenu.matches(':popover-open') ||
    !chatHistorySidebar.hasAttribute('data-history-open') ||
    !matchMedia('(max-width: 900px)').matches
  )
    return;
  setChatHistoryOpen(false);
  $('#chat-history-toggle').focus();
});
$('#chat-history-search').addEventListener('input', changeHistoryFilters);
$('#chat-repair-status').addEventListener('change', changeHistoryFilters);

$('#chat-conversations').addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  if (target.closest('[data-chat-list-more], [data-chat-list-refresh]')) {
    const list = conversationLists[chatState.mode];
    void loadConversationList(
      chatState.mode,
      Boolean(target.closest('[data-chat-list-more]')) ||
        (list.error && list.more),
    );
    return;
  }
  const more = target.closest<HTMLButtonElement>('[data-conversation-menu]');
  if (more?.dataset.conversationMenu) {
    const id = more.dataset.conversationMenu;
    if (chatActionMenu.matches(':popover-open')) {
      chatActionMenu.hidePopover();
      if (menuTrigger === more) return;
    }
    const running =
      chatState.conversations.find((item) => item.id === id)?.status ===
        'running' || chatSessions.get(id)?.busy;
    const action = $<HTMLButtonElement>(
      '#chat-conversation-menu [data-conversation-delete]',
    );
    action.disabled = Boolean(running || deletingConversations.has(id));
    action.dataset.conversationDelete = id;
    $('#chat-menu-hint').hidden = !running;
    $('#chat-menu-hint').textContent = running ? t('conv.deleteRunning') : '';
    menuTrigger = more;
    more.setAttribute('aria-expanded', 'true');
    chatActionMenu.showPopover();
    const rect = more.getBoundingClientRect();
    const width = chatActionMenu.offsetWidth;
    const height = chatActionMenu.offsetHeight;
    chatActionMenu.style.left =
      Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)) +
      'px';
    chatActionMenu.style.top =
      (rect.bottom + height + 10 < window.innerHeight
        ? rect.bottom + 4
        : rect.top - height - 4) + 'px';
    if (!action.disabled) action.focus();
    return;
  }
  const row = target.closest<HTMLElement>('[data-conversation]');
  if (row?.dataset.conversation)
    void selectConversation(row.dataset.conversation);
});
chatActionMenu.addEventListener('beforetoggle', (event) => {
  if ((event as ToggleEvent).newState === 'closed')
    menuTrigger?.setAttribute('aria-expanded', 'false');
});
chatActionMenu.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  chatActionMenu.hidePopover();
  menuTrigger?.focus({ preventScroll: true });
});
$('[data-conversation-list]').addEventListener('scroll', () => {
  if (chatActionMenu.matches(':popover-open')) chatActionMenu.hidePopover();
});
window.addEventListener('resize', () => {
  if (chatActionMenu.matches(':popover-open')) chatActionMenu.hidePopover();
});
chatActionMenu.addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
    '[data-conversation-delete]',
  );
  if (!button?.dataset.conversationDelete || button.disabled) return;
  const conversation = chatState.conversations.find(
    (item) => item.id === button.dataset.conversationDelete,
  );
  if (!conversation) return;
  deleteTarget = conversation.id;
  chatActionMenu.hidePopover();
  $('#chat-delete-detail').textContent = t('conv.deleteConfirm', {
    title: conversationTitle(conversation),
  });
  chatDeleteDialog.returnValue = '';
  chatDeleteDialog.showModal();
});
chatDeleteDialog.addEventListener('close', () => {
  const id = deleteTarget;
  deleteTarget = undefined;
  if (chatDeleteDialog.returnValue === 'delete' && id)
    void deleteConversation(id);
  else menuTrigger?.focus({ preventScroll: true });
});

function forgetConversation(id: string) {
  chatState.conversations = chatState.conversations.filter(
    (item) => item.id !== id,
  );
  for (const list of Object.values(conversationLists))
    list.items = list.items.filter((item) => item.id !== id);
  if (lastRepairId === id) lastRepairId = undefined;
  if (chatBeforeRepairs?.conversationId === id) chatBeforeRepairs = undefined;
  discardChatSnapshot(id);
}

function discardChatSnapshot(conversationId: string) {
  for (const [key, session] of chatSessions) {
    if (
      key !== conversationId &&
      !(key.startsWith('draft:') && session.retryTurn?.id === conversationId)
    )
      continue;
    session.abort?.abort();
    for (const message of session.messages) {
      chatRenderCache.delete(message);
      chatState.activityOpen.delete(message.id);
    }
    session.messages = [];
    session.prompt = undefined;
    session.draft = '';
    chatSessions.delete(key);
  }
}

async function deleteConversation(conversationId: string) {
  if (deletingConversations.has(conversationId)) return;
  const conversation = chatState.conversations.find(
    (item) => item.id === conversationId,
  );
  if (
    conversation?.status === 'running' ||
    chatSessions.get(conversationId)?.busy
  ) {
    toast(t('conv.deleteRunning'), true);
    return;
  }
  deletingConversations.add(conversationId);
  renderConversations();
  syncChatControls();
  try {
    await api(`/agent/conversations/${conversationId}`, 'DELETE');
    if (conversation) {
      const list = conversationLists[conversation.kind];
      ++list.request;
      list.loading = false;
    }
    forgetConversation(conversationId);
    localStorage.removeItem('omniweaver.chatPurpose:' + conversationId);
    if (localStorage.getItem('omniweaver.chatConversation') === conversationId)
      localStorage.removeItem('omniweaver.chatConversation');
    for (const [taskId, id] of taskConversations)
      if (id === conversationId) taskConversations.delete(taskId);
    saveTaskConversations();
    if (
      normalChat?.conversationId === conversationId ||
      normalChat?.sessionKey === conversationId
    )
      normalChat = undefined;
    if (chatState.conversationId === conversationId) {
      chatState.conversationId = undefined;
      chatState.sessionKey = draftChatKey();
      activeSession();
      $('#chat-messages').replaceChildren();
      restoreChatDraft();
    }
    renderConversations();
    renderChat();
    ($('#chat-history-search').offsetParent
      ? $('#chat-history-search')
      : $('#chat-heading-title')
    ).focus({ preventScroll: true });
    toast(t('conv.deleted'));
  } catch (error) {
    toast(
      error instanceof Error ? error.message : t('conv.deleteFailed'),
      true,
    );
  } finally {
    deletingConversations.delete(conversationId);
    renderConversations();
    syncChatControls();
  }
}
$('#proxy-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = $<HTMLInputElement>('#proxy-input').value.trim();
  if (!value) {
    toast(t('proxy.invalid'), true);
    return;
  }
  void saveProxySettings(value);
});
// Background status/metadata updates may render settings while another form
// has unsaved input. Keep those edits in the DOM until that form is saved.
for (const selector of [
  '#proxy-form',
  '#llm-form',
  '#repair-form',
  '#translation-form',
  '#language-form',
]) {
  $(selector).addEventListener('input', (event) => {
    if (
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLSelectElement
    )
      event.target.dataset.edited = '1';
    if (selector === '#language-form') {
      if (languageState.unconfirmed === undefined) languageState.note = '';
      syncLanguageControls();
    }
    syncSettingsDrafts();
  });
}
$('#llm-add').addEventListener('click', () => setLlmEditor(null));
$('#llm-retry').addEventListener('click', () => void loadLlmSettings());
$('#llm-profiles').addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>('button');
  if (button?.dataset.llmEdit) setLlmEditor(button.dataset.llmEdit);
});
$('#llm-back').addEventListener('click', () => {
  if ($('#llm-form [data-edited]') && !window.confirm(t('llm.discardDraft')))
    return;
  setLlmEditor(undefined, llmState.editId ?? undefined);
});
$('#llm-delete').addEventListener('click', confirmDeleteLlmProfile);
$('#clear-llm-key').addEventListener('click', () => {
  llmState.clearKey = !llmState.clearKey;
  const key = $<HTMLInputElement>('#llm-key');
  key.value = '';
  llmKeyDraftOrigin = undefined;
  if (llmState.clearKey) key.dataset.edited = '1';
  else delete key.dataset.edited;
  syncSettingsDrafts();
  renderLlm();
});
$('#llm-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void saveLlmProfile();
});
$('#llm-form').addEventListener(
  'invalid',
  (event) => {
    const details = (event.target as HTMLElement).closest('details');
    if (details) details.open = true;
  },
  true,
);
$('#background-model-toggle').addEventListener('click', async () => {
  const settings = llmState.settings;
  if (!settings || llmState.saving) return;
  const allow = !(settings.backgroundEnabled ?? settings.enabled);
  if (allow && !confirm(trReasoning('允许已启用的应用将任务数据发给所选模型？自动运行可能产生费用。','Allow enabled apps to send task data to selected models? Automatic runs may incur charges.'))) return;
  try {
    await writeLlmSettings({backgroundEnabled:allow}, 'applications');
    toast(trReasoning('应用模型设置已保存','Model access saved'));
  } catch (error) {
    toast(error instanceof Error ? error.message : t('toast.llmSaveFailed'), true);
  }
});
$('#repair-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void saveLlmRepair();
});
let llmKeyDraftOrigin: string | undefined;
$('#llm-form').addEventListener('input', (event) => {
  if ((event.target as HTMLElement).id === 'llm-key')
    llmKeyDraftOrigin = endpointOrigin(
      $<HTMLInputElement>('#llm-endpoint').value,
    );
});
$('#llm-endpoint').addEventListener('change', () => {
  const key = $<HTMLInputElement>('#llm-key');
  if (
    key.value &&
    llmKeyDraftOrigin &&
    llmKeyDraftOrigin !==
      endpointOrigin($<HTMLInputElement>('#llm-endpoint').value)
  ) {
    key.value = '';
    delete key.dataset.edited;
  }
});
filterInput.addEventListener('input', () => {
  state.filter = filterInput.value;
  renderData();
});
secretsDialog.addEventListener('submit', (event) => {
  event.preventDefault();
  void saveSecret();
});
dialog.addEventListener('click', (event) => {
  if (event.target === dialog) dialog.close();
});
dialog.addEventListener('close', () => {
  if (
    !dialog.open &&
    dialogTrigger?.isConnected &&
    dialogTrigger.checkVisibility() &&
    (document.activeElement === document.body ||
      document.activeElement === dialogNativeReturn ||
      dialog.contains(document.activeElement))
  )
    dialogTrigger.focus();
});
secretsDialog.addEventListener('click', (event) => {
  if (event.target === secretsDialog) secretsDialog.close();
});
sourceConfigDialog.addEventListener('click', (event) => {
  if (event.target === sourceConfigDialog) requestCloseSourceConfig();
});
sourceConfigDialog.addEventListener('submit', (event) => {
  event.preventDefault();
  void saveSourceConfig();
});
loginDialog.addEventListener('click', (event) => {
  if (event.target === loginDialog) void cancelLogin();
});
loginDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  cancelLogin();
});
loginDialog.addEventListener('submit', (event) => {
  event.preventDefault();
  const button = (event as SubmitEvent).submitter as HTMLButtonElement | null;
  const action =
    button?.dataset.loginAction ||
    loginState.session?.interaction?.actions[0]?.id;
  if (action) void submitLogin(action);
});
function leaveLoginLink(sessionId: string) {
  if (location.pathname === `/login/sessions/${sessionId}`)
    history.replaceState(null, '', `/${location.search}#settings/auth`);
}
async function restoreLoginSession() {
  const match = /^\/login\/sessions\/([0-9a-f-]{36})$/.exec(location.pathname);
  if (!match) return;
  if (!applications.enabled('accounts')) {
    history.replaceState(null,'','/#applications');
    navigatePlatform('applications', false);
    return;
  }
  const generation = loginState.generation;
  if ($('#settings-page').hidden) {
    settingsSection = 'auth';
    showSettings(true);
  } else if (settingsSection !== 'auth') {
    selectSettingsSection('auth');
  }
  try {
    const session = await api<LoginView>(`/auth/sessions/${match[1]}`);
    if (!loginActive(generation)) return;
    if (session.status !== 'succeeded') loginDialog.showModal();
    receiveLogin(session, generation);
    if (['waiting_user', 'validating'].includes(session.status))
      void pollLogin(session.sessionId, generation);
  } catch (error) {
    if (!loginActive(generation)) return;
    if (
      error instanceof ApiError &&
      error.code === 'LOGIN_SESSION_UNAVAILABLE'
    ) {
      leaveLoginLink(match[1]);
      toast(t('login.sessionUnavailable'), true);
      return;
    }
    toast(
      error instanceof Error ? error.message : t('login.sessionUnavailable'),
      true,
    );
  }
}
async function initLanguage() {
  const version = languageState.version;
  try {
    const settings = await api<{ language?: Lang }>('/settings');
    if (version !== languageState.version) return;
    // The platform language is authoritative over the local preference.
    if (settings.language && languages.includes(settings.language)) {
      languageState.remote = settings.language;
    }
    if (
      settings?.language &&
      languages.includes(settings.language) &&
      settings.language !== activeLanguage()
    ) {
      localStorage.setItem('ui_language', settings.language);
      if (languageReloadHasChanges() || document.querySelector('dialog[open]') ||
        document.activeElement?.matches('#nav-language, #default-language')) {
        if (document.activeElement?.id !== 'nav-language')
          $<HTMLSelectElement>('#nav-language').value = settings.language;
        languageState.note = 'language.reloadDeferred';
        syncLanguageControls();
        toast(t('language.reloadDeferred'));
        return;
      }
      setLanguage(settings.language);
      document.title = t('app.title');
      location.reload();
    }
  } catch {
    // Offline: keep the locally stored language.
  }
}
// Task workbench and AI chat share one mounted renderer/composer and agent session model.
let taskWorkspaceActive = false;
let normalChat: { sessionKey: string; conversationId?: string } | undefined;
const taskConversations = new Map<string, string>();
try {
  const saved: unknown = JSON.parse(
    localStorage.getItem('omniweaver.taskConversations') ?? '{}',
  );
  if (saved && typeof saved === 'object')
    for (const [taskId, conversationId] of Object.entries(saved))
      if (
        typeof conversationId === 'string' &&
        /^[0-9a-f-]{36}$/i.test(conversationId)
      )
        taskConversations.set(taskId, conversationId);
} catch {
  /* A damaged browser preference must not prevent the workbench from loading. */
}
function saveTaskConversations() {
  localStorage.setItem(
    'omniweaver.taskConversations',
    JSON.stringify(
      Object.fromEntries(
        [...taskConversations].filter(([, id]) => !id.startsWith('draft:')),
      ),
    ),
  );
}
function rememberTaskConversation(previous: string, id: string) {
  for (const [taskId, key] of taskConversations)
    if (key === previous) taskConversations.set(taskId, id);
  if (normalChat?.sessionKey === previous)
    normalChat = { sessionKey: id, conversationId: id };
  saveTaskConversations();
}
function restoreChatDraft() {
  $<HTMLTextAreaElement>('#chat-input').value = activeSession().draft ?? '';
  resizeChatInput();
  syncChatControls();
}
function activateTaskConversation(taskId: string) {
  activeSession().draft = $<HTMLTextAreaElement>('#chat-input').value;
  const key = taskConversations.get(taskId) ?? draftChatKey();
  taskConversations.set(taskId, key);
  chatState.sessionKey = key;
  chatState.conversationId = key.startsWith('draft:') ? undefined : key;
  $('#chat-messages').replaceChildren();
  restoreChatDraft();
  void loadChatHistory();
  renderChat();
}
function newChat(starter?: string) {
  histories.resetChat();
  const previous = activeSession();
  previous.draft = $<HTMLTextAreaElement>('#chat-input').value;
  if (chatState.mode === 'auto_repair') lastRepairId = chatState.conversationId;
  if (
    !previous.busy &&
    !previous.messages.length &&
    chatState.sessionKey.startsWith('draft:')
  )
    chatSessions.delete(chatState.sessionKey);
  chatState.mode = 'internal_chat';
  chatState.starterCategory = 'featured';
  chatState.conversationId = undefined;
  chatState.sessionKey = draftChatKey();
  const session = activeSession();
  session.starter = starter;
  session.purpose =
    starter === 'create-topic' || starter === 'edit-topic'
      ? 'topic'
      : undefined;
  session.loaded = true;
  localStorage.removeItem('omniweaver.chatConversation');
  $('#chat-messages').replaceChildren();
  setChatHistoryOpen(false);
  restoreChatDraft();
  renderChat();
  renderConversations();
}

function startTopicChat() {
  startCreationChat('create-topic');
}

function startCreationChat(starter: string) {
  if (!applications.view('chat.workspace')) return navigatePlatform('applications');
  leaveTaskWorkspace();
  newChat(starter);
  showChat(true);
  if (location.hash !== '#chat') history.pushState(null, '', '#chat');
  const compact = matchMedia('(max-width: 900px)').matches;
  const focusTarget = compact
    ? $('#chat-messages .chat-start h2')
    : $('#chat-input');
  if (focusTarget) {
    if (compact) focusTarget.tabIndex = -1;
    focusTarget.focus({ preventScroll: true });
    focusTarget.scrollIntoView({ block: 'nearest' });
  }
}
const taskWorkspace = new TaskWorkspace($('#tasks-page'), {
  ...taskUiOptions,
  location: (id, runId, push = false) => {
    const link = workspaceLocation('tasks');
    if (!taskWorkspaceActive || !link || (!push && id && link.id !== id))
      return;
    const href = workspaceHref('tasks', id, runId, link.parent);
    if (location.hash !== href)
      history[push ? 'pushState' : 'replaceState'](null, '', href);
  },
  select: activateTaskConversation,
  continueChat: () => {
    activeSession().taskContext = taskWorkspace.context();
    normalChat = {
      sessionKey: chatState.sessionKey,
      conversationId: chatState.conversationId,
    };
    navigatePlatform('chat');
    if (chatState.conversationId)
      localStorage.setItem(
        'omniweaver.chatConversation',
        chatState.conversationId,
      );
  },
});
async function showTaskWorkspace(
  taskId?: string,
  runId?: string,
  fromTopic = false,
  push = true,
) {
  if (!applications.view('workflow.editor')) {
    navigatePlatform('applications');
    return;
  }
  if (taskId) {
    const href = workspaceHref(
      'tasks',
      taskId,
      runId,
      fromTopic
        ? topicLocation()
          ? location.hash
          : workspaceLocation('tasks')?.parent
        : undefined,
    );
    if (location.hash !== href)
      history[push ? 'pushState' : 'replaceState'](null, '', href);
  }
  leaveTopicWorkspace(fromTopic);
  $('#return-topic').hidden = !fromTopic;
  const parent = workspaceLocation('tasks')?.parent;
  if (fromTopic && parent) {
    platformNavigation.setPage('topic', trReasoning('专题', 'Topic'));
    topicNavigation.select(topicLocation(parent));
    document.title = trReasoning('工作流', 'Workflows') + ' · OmniWeaver';
  }
  leaveResearchWorkspace();
  $<HTMLTextAreaElement>('#chat-input').disabled = true;
  if (!taskWorkspaceActive) {
    activeSession().draft = $<HTMLTextAreaElement>('#chat-input').value;
    normalChat = {
      sessionKey: chatState.sessionKey,
      conversationId: chatState.conversationId,
    };
    taskWorkspaceActive = true;
    $('#tasks-page [data-task-chat-host]').append(
      document.querySelector('.chat-shell')!,
    );
    if (taskWorkspace.selected || taskWorkspace.creating)
      activateTaskConversation(taskWorkspace.selected || 'new');
  }
  $('#collection-view').hidden = true;
  $('#settings-page').hidden = true;
  $('#chat-page').hidden = true;
  $('#tasks-page').hidden = false;
  for (const id of ['nav-all', 'nav-chat', 'nav-settings'])
    $('#' + id).classList.remove('active');
  $('#nav-tasks').classList.toggle('active', !fromTopic);
  if (!fromTopic)
    platformNavigation.setPage(
      'tasks',
      activeLanguage() === 'en' ? 'Workflows' : '工作流',
    );

  $<HTMLTextAreaElement>('#chat-input').placeholder =
    activeLanguage() === 'en'
      ? 'Describe the outcome you want from this workflow'
      : '描述这条工作流需要达到的结果';
  window.scrollTo({ top: 0 });
  const shown = await taskWorkspace.show(taskId, runId, fromTopic);
  if (shown && taskWorkspaceActive) {
    $<HTMLTextAreaElement>('#chat-input').disabled = false;
    syncChatControls();
  }
}
function leaveTaskWorkspace() {
  if (!taskWorkspaceActive) return;
  activeSession().draft = $<HTMLTextAreaElement>('#chat-input').value;
  taskWorkspaceActive = false;
  $<HTMLTextAreaElement>('#chat-input').disabled = false;
  taskWorkspace.hide();
  $('#chat-shell-slot').append(document.querySelector('.chat-shell')!);
  if (normalChat) Object.assign(chatState, normalChat);
  if (chatState.conversationId)
    localStorage.setItem(
      'omniweaver.chatConversation',
      chatState.conversationId,
    );
  else localStorage.removeItem('omniweaver.chatConversation');
  $('#chat-messages').replaceChildren();
  $<HTMLTextAreaElement>('#chat-input').placeholder = chatCopy([
    '给 OmniWeaver 发消息…',
    'Message OmniWeaver…',
  ]);
  restoreChatDraft();
  renderChat();
}
const researchWorkspace = new ResearchWorkspace($('#research-page'), {
  sections:()=>applications.sections('research.list'),
  api,
  location: (id, view, push, runId) => {
    const link = workspaceLocation('research');
    if (
      $('#research-page').hidden ||
      !link ||
      (!push && link.id && (link.id !== id || link.runId !== runId))
    )
      return;
    const href = workspaceHref(
      'research',
      id,
      runId,
      link.parent,
      view === 'candidates' ? view : undefined,
    );
    if (location.hash !== href)
      history[push ? 'pushState' : 'replaceState'](null, '', href);
  },
  openItem: (id, trigger) =>
    void api<StoredItem>(`/items/${id}`)
      .then((item) => {
        if (!$('#research-page').hidden) openArticle(item, trigger);
      })
      .catch((error) =>
        toast(
          error instanceof Error ? error.message : t('errors.loadFailed'),
          true,
        ),
      ),
  sourceName: sourceTitle,
  openSource: (id, runId) => void showSourceWorkspace(id, runId),
});
let sourceNavigation = 0;
async function showSourceWorkspace(
  id: string,
  runId?: string,
  {
    fromTopic = false,
    view,
    retry = false,
    push = true,
  }: {
    fromTopic?: boolean;
    view?: string;
    retry?: boolean;
    push?: boolean;
  } = {},
) {
  const parent = fromTopic
    ? topicLocation()
      ? location.hash
      : workspaceLocation('sources')?.parent
    : undefined;
  const tab = runId
    ? 'runs'
    : histories.sourceTab(view) || view === 'runs' || (view === 'repairs' && applications.view('source.repair-history')) || view === 'deleted'
      ? view
      : 'items';
  const href = workspaceHref(
    'sources',
    id,
    runId,
    parent,
    tab === 'items' ? undefined : tab,
  );
  if (location.hash !== href)
    history[push ? 'pushState' : 'replaceState'](null, '', href);
  const visit = ++sourceNavigation;
  const previousFocus = document.activeElement;
  showChat(false);
  $('#return-topic').hidden = !parent;
  if (parent) {
    platformNavigation.setPage('topic', trReasoning('专题', 'Topic'));
    topicNavigation.select(topicLocation(parent));
  }
  const ownsPage = () =>
    sourceNavigation === visit &&
    location.hash === href &&
    !$('#collection-view').hidden;
  if (!state.sources.some((source) => source.id === id)) {
    try {
      const { sources } = await api<{ sources: SourceSummary[] }>(
        '/overview?sourceId=' + encodeURIComponent(id),
      );
      if (!ownsPage()) return;
      for (const source of sources)
        if (!state.sources.some((existing) => existing.id === source.id))
          state.sources.push(source);
    } catch {
      /* The normal inventory/retry surface retains the requested identity. */
    }
  }
  const loading = select(id, tab);
  if (retry || (!state.overviewLoaded && !current())) await refresh();
  else if (loading) await loading;
  else if (state.loading || !state.overviewLoaded) await loadSelected();
  if (!state.overviewLoaded)
    void Promise.resolve(activeRefresh).then(() => {
      if (!$('#collection-view').hidden) void refresh();
    });
  if (!ownsPage()) return;
  if (!current()) {
    const target = $('#source-detail h2');
    if (
      document.activeElement === previousFocus ||
      document.activeElement === document.body
    ) {
      target.tabIndex = target.id === 'source-reading-title' ? 0 : -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'start' });
    }
    return;
  }
  document.title = current()!.name + ' · OmniWeaver';
  if (runId && !state.runs.some((run) => run.id === runId)) {
    try {
      const run = await api<CollectionRun>(`/runs/${runId}`);
      if (!ownsPage() || state.selected !== id || state.tab !== 'runs') return;
      if (
        run.sourceId === id &&
        !state.runs.some((item) => item.id === runId)
      ) {
        state.runs.push(run);
        renderData();
      }
    } catch (error) {
      if (ownsPage())
        toast(
          error instanceof Error ? error.message : t('errors.loadFailed'),
          true,
        );
    }
  }
  if (!ownsPage() || state.selected !== id || state.tab !== tab) return;
  const entry = runId
    ? Array.from(document.querySelectorAll<HTMLElement>('.run-entry')).find(
        (item) => item.dataset.collectionRun === runId,
      )
    : undefined;
  const details = entry?.querySelector('details');
  if (details) details.open = true;
  const target =
    entry?.querySelector<HTMLElement>('summary') ?? $('#source-detail h2');
  if (
    document.activeElement === previousFocus ||
    document.activeElement === document.body
  ) {
    target.tabIndex = target.id === 'source-reading-title' ? 0 : -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  }
}

let researchNavigation = 0;
function showResearchWorkspace(
  id?: string,
  fromTopic = false,
  view?: string,
  push = true,
) {
  const visit = ++researchNavigation;
  const previousFocus = document.activeElement;
  const link = workspaceLocation('research');
  const runId = link?.id === id ? link?.runId : undefined;
  const parent = fromTopic
    ? topicLocation()
      ? location.hash
      : workspaceLocation('research')?.parent
    : undefined;
  $('#research-page').toggleAttribute('data-from-topic', Boolean(parent));
  if (id) {
    const href = workspaceHref(
      'research',
      id,
      runId,
      parent,
      view === 'candidates' ? view : undefined,
    );
    if (location.hash !== href)
      history[push ? 'pushState' : 'replaceState'](null, '', href);
  }
  leaveTopicWorkspace(fromTopic);
  $('#return-topic').hidden = !fromTopic;
  leaveTaskWorkspace();
  for (const id of [
    'collection-view',
    'settings-page',
    'chat-page',
    'tasks-page',
  ])
    $('#' + id).hidden = true;
  for (const id of ['nav-all', 'nav-chat', 'nav-settings', 'nav-tasks'])
    $('#' + id).classList.remove('active');
  $('#nav-research').classList.toggle('active', !fromTopic);
  if (parent) {
    platformNavigation.setPage('topic', trReasoning('专题', 'Topic'));
    topicNavigation.select(topicLocation(parent));
  } else platformNavigation.setPage('research', t('nav.research'));
  document.title = t('nav.research') + ' · OmniWeaver';
  if (!id) window.scrollTo({ top: 0 });

  return researchWorkspace.show(id, view, runId).then(() => {
    if (
      researchNavigation !== visit ||
      $('#research-page').hidden ||
      (id && workspaceLocation('research')?.id !== id) ||
      (document.activeElement !== previousFocus &&
        document.activeElement !== document.body)
    )
      return;
    const target =
      (id
        ? document.querySelector<HTMLElement>(
            '[data-research-detail]:not([hidden]) [data-research-name]',
          )
        : undefined) ?? $('#research-page h1');
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    if (id) target.scrollIntoView({ block: 'start' });
  });
}
function leaveResearchWorkspace() {
  researchWorkspace.hide();
  $('#nav-research').classList.remove('active');
}

$('#tasks-page [data-new-from-template]').addEventListener('click', () =>
  createWorkflow(api,applications.starters(),id=>void showTaskWorkspace(id)));
const topicWorkspace = new TopicWorkspace($('#topics-page'), {
  enabled: id => id==='workflows' ? applications.view('workflow.editor') : id==='chat' ? applications.view('chat.workspace') : applications.enabled(id),
  starters: () => applications.starters(),
  api,
  managementRoot: $('#topic-management'),
  askAI: (topic, request) => {
    startCreationChat('edit-topic');
    const prompt =
      activeLanguage() === 'en'
        ? `Help me adjust “${topic.name}” (topic ID: ${topic.id}). Read its current definition, information sources and update evidence first. Explain changes in plain language and preserve unrelated settings and the content page. Keep platform management outside the topic content.\n\nWhat I want: ${request}`
        : `请帮我调整「${topic.name}」（专题 ID：${topic.id}）。请先读取当前专题、信息来源和实际更新记录。用通俗的话沟通，保留与本次要求无关的设置和内容页面，平台管理功能留在专题内容之外。\n\n我的需求：${request}`;
    $<HTMLTextAreaElement>('#chat-input').value = prompt;
    activeSession().draft = prompt;
    $('#chat-input').dispatchEvent(new Event('input', { bubbles: true }));
    $('#chat-input').focus();
  },
  onManagementChange: (open) => {
    topicNavigation.management(open);
    $('#main-content').inert = open;
  },
  openNative: (section) => navigatePlatform(section),
  startChat: startTopicChat,
  onTopicChange: (topic) => {
    topicNavigation.select(topic);

    if (topic) platformNavigation.setPage('topic', topic.name);
    document.title = topic ? topic.name + ' · OmniWeaver' : t('app.title');
  },
  onSaved: () => {
    void topicNavigation.refresh();
    void platformNavigation.refresh();
  },
  markdown: (text) => renderMarkdown(text, false),
  sourceName: sourceTitle,
  openWorkflow: (id, runId) => void showTaskWorkspace(id, runId, true),
  openDiscovery: (id) => void showResearchWorkspace(id, true),
  openSource: (id, runId) =>
    void showSourceWorkspace(id, runId, { fromTopic: true }),
  openItem: async (id, trigger, signal) => {
    const address = location.hash;
    const item = await api<StoredItem>(`/items/${id}`, 'GET', undefined, signal);
    if (!signal?.aborted && !$('#topics-page').hidden && location.hash === address)
      openArticle(item, trigger);
  },
});
let topicManagementVisit = 0;
const topicNavigation = new TopicNavigation($('#platform-topics'), {
  api,
  manage: (id) => {
    const visit = ++topicManagementVisit;
    const open = async () => {
      if (topicLocation()?.id !== id)
        history.pushState(null, '', '#topic/' + id);
      if ($('#topics-page').hidden) await showTopicWorkspace(id);
      if (visit !== topicManagementVisit || topicLocation()?.id !== id) return;
      await topicWorkspace.manage(id);
    };
    void open();
  },
  open: (id) => {
    const current = topicLocation();
    const state =
      current?.id === id
        ? new URLSearchParams(current.state)
        : new URLSearchParams();
    state.delete('panel');
    const href = '#topic/' + id + (state.size ? '?' + state : '');
    if (location.hash !== href) history.pushState(null, '', href);
    void showTopicWorkspace(id);
  },
  create: () => {
    void showTopicWorkspace(undefined, true);
  },
});
function showTopicWorkspace(id?: string, create = false) {
  leaveTaskWorkspace();
  leaveResearchWorkspace();
  for (const id of [
    'collection-view',
    'settings-page',
    'chat-page',
    'tasks-page',
    'return-topic',
  ])
    $('#' + id).hidden = true;
  for (const id of ['nav-all', 'nav-chat', 'nav-settings', 'nav-tasks'])
    $('#' + id).classList.remove('active');
  $('#topics-page').hidden = false;
  platformNavigation.setPage(
    'topic',
    activeLanguage() === 'en'
      ? create
        ? 'New topic'
        : 'Topic'
      : create
        ? '新建专题'
        : '专题',
  );

  return create ? topicWorkspace.create() : topicWorkspace.show(id);
}
function leaveTopicWorkspace(preserveSelection = false) {
  topicWorkspace.hide();
  $('#topics-page').hidden = true;
  if (!preserveSelection) {
    topicNavigation.select();
    document.title = t('app.title');
  }
  $('#return-topic').hidden = true;
}

const platformDrawer = document.createElement('dialog');
platformDrawer.className = 'platform-navigation-drawer';
platformDrawer.setAttribute(
  'aria-label',
  activeLanguage() === 'en' ? 'Platform navigation' : '平台导航',
);
platformDrawer.innerHTML = `<button type="button" class="platform-drawer-close" aria-label="${activeLanguage() === 'en' ? 'Close navigation' : '关闭导航'}">×</button><div data-navigation-slot></div>`;
$('#app').append(platformDrawer);
const navigationButton = document.createElement('button');
navigationButton.type = 'button';
navigationButton.className = 'platform-navigation-toggle';
navigationButton.setAttribute('aria-haspopup', 'dialog');
navigationButton.setAttribute(
  'aria-label',
  activeLanguage() === 'en' ? 'Navigation' : '导航',
);
navigationButton.innerHTML = `${icon('menu')}<span>${activeLanguage() === 'en' ? 'Navigation' : '导航'}</span>`;
const mobileNavigation = document.createElement('header');
mobileNavigation.className = 'platform-mobile-navigation';
mobileNavigation.append(navigationButton);
const mobileLocation = document.createElement('span');
mobileLocation.dataset.mobileLocation = '';
mobileNavigation.append(mobileLocation);
$('#app').append(mobileNavigation);
const platformSidebar = document.querySelector<HTMLElement>('.sidebar')!;
const sidebarResize = $<HTMLButtonElement>('#toggle-sidebar');
function setSidebarCollapsed(collapsed: boolean) {
  document.documentElement.classList.toggle('sidebar-collapsed', collapsed);
  sidebarResize.setAttribute('aria-expanded', String(!collapsed));
  const label =
    activeLanguage() === 'en'
      ? collapsed
        ? 'Expand sidebar'
        : 'Collapse sidebar'
      : collapsed
        ? '展开侧栏'
        : '收起侧栏';
  sidebarResize.setAttribute('aria-label', label);
  sidebarResize.title = label;
}
try {
  setSidebarCollapsed(localStorage.getItem('ui_sidebar_collapsed') === '1');
} catch {
  setSidebarCollapsed(false);
}
sidebarResize.addEventListener('click', () => {
  const collapsed =
    !document.documentElement.classList.contains('sidebar-collapsed');
  setSidebarCollapsed(collapsed);
  try {
    localStorage.setItem('ui_sidebar_collapsed', collapsed ? '1' : '0');
  } catch {
    /* Optional presentation preference. */
  }
});
const verticalSettings = matchMedia('(min-width: 1100px)');
const syncSettingsOrientation = () =>
  $('.settings-nav').setAttribute(
    'aria-orientation',
    verticalSettings.matches ? 'vertical' : 'horizontal',
  );
syncSettingsOrientation();
verticalSettings.addEventListener('change', syncSettingsOrientation);
const narrowNavigation = matchMedia('(max-width: 900px)');
const syncNavigationMode = () => {
  const focused =
    document.activeElement instanceof HTMLElement &&
    platformSidebar.contains(document.activeElement)
      ? document.activeElement
      : undefined;
  if (platformDrawer.open) platformDrawer.close();
  if (narrowNavigation.matches)
    platformDrawer
      .querySelector('[data-navigation-slot]')!
      .append(platformSidebar);
  else $('#app').prepend(platformSidebar);
  if (focused?.checkVisibility()) focused.focus({ preventScroll: true });
  else if (focused && narrowNavigation.matches)
    navigationButton.focus({ preventScroll: true });
};
syncNavigationMode();
narrowNavigation.addEventListener('change', syncNavigationMode);
navigationButton.addEventListener('click', () => {
  platformDrawer.showModal();
  platformDrawer.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
});
platformDrawer
  .querySelector('button')!
  .addEventListener('click', () => platformDrawer.close());
platformDrawer.addEventListener('click', (event) => {
  if (event.target === platformDrawer) platformDrawer.close();
});
platformDrawer.addEventListener('close', () => {
  if (
    narrowNavigation.matches &&
    (document.activeElement === document.body ||
      document.activeElement === navigationButton ||
      platformDrawer.contains(document.activeElement))
  )
    navigationButton.focus({ preventScroll: true });
});
preserveWorkspaceReading();
platformSidebar.addEventListener('click', (event) => {
  if (
    event.target instanceof Element &&
    event.target.closest(
      '[data-open-topic], [data-topic-view], [data-create-topic], [data-manage-topic], button.nav-item, [data-workbench-find]',
    ) &&
    platformDrawer.open
  )
    platformDrawer.close();
});

$('.skip-to-content').addEventListener('click', (event) => {
  event.preventDefault();
  const target = $('#topic-management').hidden
    ? $('#main-content')
    : $('#topic-management').querySelector<HTMLElement>(
        '.topic-management-heading h1',
      )!;
  target.focus();
  target.scrollIntoView({ block: 'nearest' });
});

$('.tabs-row [role="tablist"]').addEventListener('keydown', (event) => {
  const key = (event as KeyboardEvent).key;
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
  const tabs = [
    ...document.querySelectorAll<HTMLButtonElement>(
      '.tabs-row [role="tab"]:not(:disabled):not([hidden])',
    ),
  ];
  const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    key === 'Home'
      ? 0
      : key === 'End'
        ? tabs.length - 1
        : (index + (key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault();
  tabs[next]?.focus();
  tabs[next]?.click();
});

let catalogReady = false;
const histories=applicationHistory(api,()=>setChatHistoryOpen(true),()=>{
  if(!catalogReady)return;
  if(state.tab.startsWith('biz_')&&!histories.sourceTab(state.tab)){
    state.tab='items';
    updateSourceLocation(state.selected,state.tab,false);
  }
  if(!$('#collection-view').hidden)renderData();
  if(!$('#chat-page').hidden)renderConversations();
});
const applications = applicationWorkspace($('#application-manager'), api, sourceActionsChanged => {
  if (sourceActionsChanged) {
    renderedSourceDetail='';
    sourceActionsView.clear();
  }
  if (!applications.enabled('collection')) {
    platformNavigation.update([]);
    sourceActionsView.clear();
  }
  if (!applications.enabled('accounts')) {
    authReadRequest++;
    authState.items=[];
    authState.sites=[];
    authState.loading=false;
    authState.error='';
    if (loginDialog.open || loginState.starting) cancelLogin();
    for (const dialog of document.querySelectorAll<HTMLDialogElement>(
      '#login-method-dialog[open], #account-dialog[open], #account-delete-dialog[open], .auth-setup-dialog[open], dialog[aria-labelledby="source-account-title"][open]',
    )) dialog.close();
    renderAuth();
  }
  const mcpHome = applications.view('settings.models') ? $('#llm-library') : $('#settings-proxy');
  if ($('#mcp-clients').parentElement !== mcpHome) mcpHome.append($('#mcp-clients'));
  document.body.classList.toggle('without-chat',!applications.view('chat.workspace'));
  document.body.classList.toggle('without-models',!applications.view('settings.models'));
  if (!catalogReady) return;
  if (!$('#apps-page').hidden && !$('#applications-page').hidden) void loadTranslationSettings();
  chatRenderCache=new WeakMap();
  if (!$('#chat-page').hidden) scheduleChatRender();
  if (!$('#research-page').hidden) researchWorkspace.refreshLayout();
  if(state.tab==='repairs' && applications.view('source.repair-history'))renderData();
  if(!applications.view('chat.repairs') && chatState.mode==='auto_repair' && !taskWorkspaceActive)
    openChatMode('internal_chat');
  if (!applications.view('source.repair-history') && state.tab === 'repairs') {
    state.tab='items';
    state.repairs=[];
    renderData();
  }
  if (applications.enabled('topics')) {
    topicWorkspace.refreshApplications();
    void topicNavigation.refresh();
    void platformNavigation.refresh();
  }
  if (!$('#collection-view').hidden && applications.enabled('collection')) renderOverview();
  if (taskWorkspaceActive && !applications.view('workflow.editor') ||
      !$('#chat-page').hidden && !applications.view('chat.workspace') ||
      workspaceLocation('sources') && !applications.enabled('collection') ||
      workspaceLocation('research') && !applications.enabled('research') ||
      topicLocation() && !applications.enabled('topics') ||
      !$('#settings-page').hidden && $('#settings-tab-'+settingsSection).hidden) {
    history.replaceState(null, '', '#applications');
    navigatePlatform('applications', false);
  }
  if (!$('#chat-page').hidden && !activeSession().messages.length) {
    $('#chat-messages').firstElementChild?.removeAttribute('data-purpose');
    scheduleChatRender();
  }

}, prompt => {
  navigatePlatform('chat');
  chooseChatStarter(prompt);
},histories.update);
const platformNavigation = new PlatformNavigation({
  entryTitle:applications.entryTitle,
  view:applications.view,
  enabled: applications.enabled,
  api,
  navigate: (page) => navigatePlatform(page),
  openTopic: (id) => {
    if (topicLocation()?.id !== id) history.pushState(null, '', '#topic/' + id);
    void showTopicWorkspace(id);
  },
  openSource: (id) => {
    navigatePlatform('sources');
    void select(id);
  },
});
$('.app-tabs').addEventListener('keydown', (event) => {
  if (
    !(event instanceof KeyboardEvent) ||
    !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)
  )
    return;
  event.preventDefault();
  const store =
    event.key === 'Home' ||
    (event.key !== 'End' && event.target === $('#app-tab-applications'));
  const page = store ? 'marketplace' : 'applications';
  navigatePlatform(page);
  $('#app-tab-' + page).focus();
});
function navigatePlatform(page: Exclude<PlatformPage, 'topic'>, push = true) {
  if (page === 'chat' && !applications.view('chat.workspace') ||
      page === 'tasks' && !applications.view('workflow.editor')) page = 'applications';
  if (push && location.hash !== '#' + page)
    history.pushState(null, '', '#' + page);
  if (page === 'sources') {
    showChat(false);
    renderOverview();
  }
  if (page === 'chat') showChat(true);
  if (page === 'applications' || page === 'marketplace') {
    leaveTopicWorkspace();
    leaveTaskWorkspace();
    leaveResearchWorkspace();
    for (const id of [
      'collection-view',
      'tasks-page',
      'research-page',
      'topics-page',
      'settings-page',
      'chat-page',
    ])
      $('#' + id).hidden = true;
    platformNavigation.setPage(page, t('nav.applications'));
    for (const id of ['marketplace', 'applications']) {
      const active = id === page;
      const tab = $('#app-tab-' + id);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      $('#' + id + '-page').hidden = !active;
    }
    if (page === 'marketplace')
      applications.openMarketplace($('#marketplace-content'));
    else {
      void applications.refresh().then(loadTranslationSettings);
      void applications.publications();
    }
    return;
  }
  if (page === 'settings') showSettings(true);
  if (page === 'tasks') void showTaskWorkspace();
  if (page === 'research') void showResearchWorkspace();
}
function routePlatform() {
  const returnSession = history.state?.modelSetupSession;
  const returnHash = location.hash;
  const previousFocus = document.activeElement;
  const restoreModelFocus = () => {
    if (
      typeof returnSession !== 'string' ||
      returnSession !== chatState.sessionKey ||
      returnHash !== location.hash ||
      (document.activeElement !== previousFocus &&
        document.activeElement !== document.body)
    )
      return;
    const button = document.querySelector<HTMLButtonElement>(
      '[data-chat-model-setup]',
    );
    if (!button?.checkVisibility()) return;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: 'nearest' });
  };
  const workflow = workspaceLocation('tasks');
  const discovery = workspaceLocation('research');
  const source = workspaceLocation('sources');
  const link = topicLocation();
  if ((workflow && !applications.view('workflow.editor')) ||
      (/^#chat(?:\/|$)/.test(location.hash) && !applications.view('chat.workspace')) ||
      (source && !applications.enabled('collection')) ||
      (discovery && !applications.enabled('research')) ||
      ((link || !location.hash) && !applications.enabled('topics'))) {
    history.replaceState(null, '', '#applications');
    navigatePlatform('applications', false);
    return;
  }
  if (source?.id) {
    reportWorkspace?.rememberSource(source.id);
    void showSourceWorkspace(source.id, source.runId, {
      fromTopic: Boolean(source.parent),
      view: source.view,
      push: false,
    });
  } else if (source?.parent) {
    showChat(false);
    renderOverview();
    $('#return-topic').hidden = false;
    platformNavigation.setPage('topic', trReasoning('专题', 'Topic'));
    topicNavigation.select(topicLocation(source.parent));
  } else if (discovery?.id) {
    void showResearchWorkspace(
      discovery.id,
      Boolean(discovery.parent),
      discovery.view,
      false,
    );
  } else if (workflow?.id || workflow?.parent) {
    void showTaskWorkspace(
      workflow.id,
      workflow.runId,
      Boolean(workflow.parent),
      false,
    ).then(restoreModelFocus);
  } else if (link) {
    if ($('#topics-page').hidden) void showTopicWorkspace(link.id);
    else void topicWorkspace.route();
  } else if (/^#chat\/[0-9a-f-]{36}$/i.test(location.hash)) {
    const conversationId = location.hash.slice('#chat/'.length);
    leaveTaskWorkspace();
    chatState.mode = 'internal_chat';
    showChat(true);
    void selectConversation(conversationId);
  } else if (/^#settings[-/]/.test(location.hash)) {
    const section = location.hash.replace(/^#settings[-/]/, '').split('?')[0];
    if (section === 'applications' || section === 'marketplace') {
      history.replaceState(null, '', '#' + section);
      navigatePlatform(section, false);
      return;
    }
    if (settingsSections.includes(section)) settingsSection = section;
    showSettings(true);
  } else {
    const page = location.hash.slice(1);
    if (['sources', 'chat', 'tasks', 'research', 'settings', 'marketplace', 'applications'].includes(page))
      navigatePlatform(page as Exclude<PlatformPage, 'topic'>, false);
    else void showTopicWorkspace();
    restoreModelFocus();
  }
}
initLanguage();
renderOverview();
renderData();
void applications.refresh().then(() => {
  catalogReady = true;
  void refresh();
  if (applications.enabled('topics')) void topicNavigation.refresh();
  routePlatform();
  void platformNavigation.refresh();
  window.addEventListener('hashchange', routePlatform);
  void restoreLoginSession();
  void refreshStorageStatus();
});
let repairPollBusy = false;
let nextRepairListRefresh = Date.now() + 10_000;
setInterval(() => {
  if (
    document.hidden ||
    !$('#chat-messages').checkVisibility() ||
    activeSession().busy ||
    repairPollBusy
  )
    return;
  const session = activeSession();
  const conversation = chatState.conversations.find(
    (item) => item.id === chatState.conversationId,
  );
  const live =
    conversation?.status === 'running' ||
    session.messages.some(
      (message) => message.metadata?.status === 'running',
    ) ||
    Boolean(
      session.history &&
      conversation &&
      conversation.messageCount >
        session.history.start + session.history.records.length,
    );
  const refreshList = Date.now() >= nextRepairListRefresh;
  if (!live && !refreshList) return;
  if (refreshList)
    nextRepairListRefresh =
      Date.now() + (chatState.mode === 'auto_repair' ? 10_000 : 60_000);
  repairPollBusy = true;
  const summaries =
    refreshList || live
      ? loadConversationList(chatState.mode)
      : Promise.resolve();
  void summaries
    .then(() => {
      if (session !== activeSession() || !chatState.conversationId) return;
      if (live || isRepairConversation()) return loadChatHistory(true);
    })
    .finally(() => {
      repairPollBusy = false;
    });
}, 2000);
setInterval(() => {
  void refreshStorageStatus();
  if (
    !document.hidden &&
    !state.sourceAction &&
    !state.loading &&
    !dialog.open &&
    !itemActionsPopover.matches(':popover-open') &&
    !itemDeleteDialog.open &&
    !secretsDialog.open
  ) {
    if (!$('#settings-page').hidden && settingsSection === 'storage')
      void storageWorkspace?.refresh();
    else void refresh();
  }
}, 15_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    void applications.refresh();
    void refresh();
    void refreshStorageStatus();
  }
});

async function showReportDialog(id?: string) {
  try {
    const saved = await openReportDialog(reportApi, escape, id);
    if (saved) {
      toast(t('reports.sourceSaved', { name: saved.name }));
      await refresh();
    }
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), true);
  }
}
$('#private-network-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const field = $<HTMLTextAreaElement>('#private-network-rules');
  const button = $<HTMLButtonElement>(
    '#private-network-form button[type=submit]',
  );
  if (button.disabled) return;
  $('#private-network-form').setAttribute('aria-busy', 'true');
  field.disabled = button.disabled = true;
  const label = button.textContent;
  button.textContent = t('proxy.saving');
  void (async () => {
    try {
      const rules = field.value
        .split(/[\n,]+/)
        .map((v) => v.trim())
        .filter(Boolean);
      const saved = await api<{ rules: string[] }>(
        '/settings/private-network-allowlist',
        'PUT',
        { rules },
      );
      privateNetworkWriteVersion++;
      field.value = saved.rules.join('\n');
      delete field.dataset.edited;
      $('#private-network-note').textContent = t('report.saved');
    } catch (error) {
      $('#private-network-note').textContent =
        error instanceof Error ? error.message : String(error);
    } finally {
      $('#private-network-form').removeAttribute('aria-busy');
      field.disabled = button.disabled = false;
      button.textContent = label;
    }
  })();
});
$('#private-network-rules').addEventListener('input', () => {
  $('#private-network-rules').dataset.edited = '1';
  $('#private-network-note').textContent = '';
});
$('#settings-page').addEventListener('click', (event) => {
  if ((event.target as HTMLElement).closest('[data-reload-settings]'))
    void loadSettings();
});
