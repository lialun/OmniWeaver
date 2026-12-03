import type { TaskService } from '../../tasks/service.ts';
import type { FeedbackService } from '../feedback.ts';
import type { AiUsageService } from '../usage.ts';
import type { TableService } from '../../tables/service.ts';
import type { TopicService } from '../../topics/service.ts';
import type { TaskMcpService } from '../../tasks/mcp.ts';
import type { ReportService } from '../../report/service.ts';
import type { AuthService } from '../../auth/service.ts';
import type { PlatformBrowserService } from '../../browser/service.ts';
import type { RepairService } from '../../repair/service.ts';
import type { SourceService } from '../../source/service.ts';
import type { ArticleTranslations } from '../../source/translation.ts';
import type { LlmSettings } from '../llm/settings.ts';
import type { ResearchService } from '../../research/service.ts';

type Exposure = { tools: string[] } | { hostOnly: string };
export const serviceExposure = {
  feedback: {
    list: { tools: ['platform_feedback_list'] },
    get: { tools: ['platform_feedback_get'] },
    save: { tools: ['platform_feedback_save'] },
  } satisfies Record<keyof FeedbackService, Exposure>,
  aiUsage: {
    summary: { tools: ['ai_usage_summary'] },
    list: { tools: ['ai_usage_calls'] },
    start: {
      hostOnly:
        'Only the trusted model transport records physical calls; model-authored records are not accepted.',
    },
    recover: {
      hostOnly:
        'Single-process bootstrap marks unfinished model requests interrupted without replaying them.',
    },
  } satisfies Record<keyof AiUsageService, Exposure>,
  articleTranslations: {
    attach: { tools: ['items_list', 'items_get'] },
    configure: { tools: ['settings_translation_set'] },
    getSettings: { tools: ['settings_get'] },
    input: { tools: ['task_article_translation_input'] },
    status: { tools: ['items_translation_status'] },
    statuses: { tools: ['items_translation_statuses'] },
    save: { tools: ['task_article_translation_save'] },
    canSchedule: {
      hostOnly:
        'Apply the bound task, translation switch, and model configuration before automatic dispatch.',
    },
    collectionGate: {
      hostOnly:
        'Limit source access to the configured document subscription and validated manual selection.',
    },
  } satisfies Record<keyof ArticleTranslations, Exposure>,
  tables: {
    list: { tools: ['tables_list'] },
    get: { tools: ['tables_get'] },
    save: { tools: ['tables_save'] },
    rows: { tools: ['table_rows_list'] },
    counts: { tools: ['table_rows_counts'] },
    searchVectors: { tools: ['table_rows_vector_search'] },
    getRow: { tools: ['table_rows_get'] },
    applyRows: { tools: ['table_rows_apply'] },
    putRow: { tools: ['table_rows_put'] },
    deleteRow: { tools: ['table_rows_delete'] },
  } satisfies Record<keyof TableService, Exposure>,
  topics: {
    delete: { tools: ['topics_delete'] },
    list: { tools: ['topics_list'] },
    get: { tools: ['topics_get'] },
    save: { tools: ['topics_save'] },
  } satisfies Record<keyof TopicService, Exposure>,
  tasks: {
    list: { tools: ['tasks_list'] },
    get: { tools: ['tasks_get'] },
    validate: { tools: ['tasks_validate'] },
    save: { tools: ['tasks_save'] },
    delete: { tools: ['tasks_delete'] },
    start: { tools: ['tasks_run'] },
    getRun: { tools: ['task_runs_get'] },
    dataList: { tools: ['task_data_list'] },
    dataGet: { tools: ['task_data_get'] },
    cancel: { tools: ['task_runs_cancel'] },
    recover: {
      hostOnly: 'Bootstrap marks interrupted runs; never replays effects.',
    },
    tick: { hostOnly: 'Host timer dispatches opted-in task schedules.' },
    close: { hostOnly: 'Host cancels and drains active task runs.' },
  } satisfies Record<keyof TaskService, Exposure>,
  taskMcp: {
    list: { tools: ['task_mcp_list'] },
    save: { tools: ['task_mcp_save'] },
    delete: { tools: ['task_mcp_delete'] },
    tools: { tools: ['task_mcp_tools'] },
    setToken: {
      hostOnly:
        'Credentials are entered through a dedicated authenticated form; never returned to AI.',
    },
    call: {
      hostOnly:
        'Only task executor calls declared connection/tool grants with a bounded run signal.',
    },
  } satisfies Record<keyof TaskMcpService, Exposure>,
  reports: {
    list: { tools: ['report_endpoints_list'] },
    get: { tools: ['report_endpoints_get'] },
    save: { tools: ['report_endpoints_save'] },
    delete: { tools: ['report_endpoints_delete'] },
    sample: { tools: ['report_endpoints_sample'] },
    receipts: { tools: ['report_receipts_list'] },
    retry: { tools: ['report_receipts_retry'] },
    reprocess: { tools: ['report_receipts_reprocess'] },
    rotateToken: {
      hostOnly:
        'Authenticated workbench reveals credentials once; AI conversations never receive tokens.',
    },
    accept: {
      hostOnly:
        'Public bounded webhook applies the endpoint authentication mode before saving intake.',
    },
    recover: { hostOnly: 'Bootstrap recovers interrupted receipts.' },
    tick: { hostOnly: 'Host timer dispatches durable receipts.' },
    mediaBusy: {
      hostOnly:
        'Host media recovery preserves files while report parsing and delivery are active.',
    },
    close: { hostOnly: 'Host shutdown waits for the current receipt.' },
  } satisfies Record<keyof ReportService, Exposure>,
  research: {
    delete: { tools: ['research_tasks_delete'] },
    getSearchProvider: { tools: ['research_search_provider'] },
    configureSearchProvider: { tools: ['research_search_configure'] },
    search: { tools: ['research_search'] },
    searchChannels: { tools: ['research_channels_search'] },
    openPage: { tools: ['research_open_page'] },
    list: { tools: ['research_tasks_list'] },
    draftGuidance: { tools: ['research_guidance_draft'] },
    draftTopicPlan: { tools: ['research_topic_plan'] },
    get: { tools: ['research_tasks_get'] },
    save: { tools: ['research_tasks_save'] },
    update: { tools: ['research_tasks_save'] },
    start: { tools: ['research_tasks_run'] },
    getRun: { tools: ['research_runs_get'] },
    cancel: { tools: ['research_runs_cancel'] },
    saveCandidate: { tools: ['research_candidates_save'] },
    recover: {
      hostOnly:
        'Bootstrap marks interrupted discovery runs before accepting requests.',
    },
    tick: { hostOnly: 'Host timer checks saved opt-in schedules.' },
    close: {
      hostOnly:
        'Host aborts active discovery and releases browser resources at shutdown.',
    },
  } satisfies Record<keyof ResearchService, Exposure>,
  sources: {
    list: { tools: ['sources_list'] },
    storageOverview: { tools: ['sources_storage'] },
    storageStatus: { tools: ['sources_storage_status'] },
    retentionSettings: { tools: ['storage_retention_get'] },
    retentionPreview: { tools: ['storage_retention_preview'] },
    retentionApply: { tools: ['storage_retention_apply'] },
    storageDetail: { tools: ['sources_storage_get'] },
    previewItemDeletion: { tools: ['items_delete_preview'] },
    get: { tools: ['sources_get'] },
    create: { tools: ['sources_create'] },
    update: { tools: ['sources_update'] },
    updateConfig: { tools: ['sources_update'] },
    delete: { tools: ['sources_delete'] },
    clearWorkspace: { tools: ['sources_workspace_clear'] },
    preview: { tools: ['sources_preview'] },
    listDue: {
      hostOnly: 'The scheduler selects due sources within the shared collection capacity.',
    },
    run: { tools: ['sources_run'] },
    importItems: { tools: ['sources_import_items'] },
    uploadAsset: {
      hostOnly:
        'Authenticated HTTP streaming upload keeps binary bytes outside MCP JSON and model context.',
    },
    repairs: { tools: ['repairs_list'] },
    repair: { tools: ['sources_repair'] },
    getRepair: { tools: ['repairs_get'] },
    runs: { tools: ['runs_list'] },
    getRun: { tools: ['runs_get'] },
    items: { tools: ['items_list'] },
    getItem: { tools: ['items_get', 'items_read_text', 'items_media'] },
    deleteItem: { tools: ['items_delete'] },
    listItemExclusions: { tools: ['items_exclusions_list'] },
    removeItemExclusion: { tools: ['items_exclusions_remove'] },
  } satisfies Record<keyof SourceService, Exposure>,
  auth: {
    applicationSecrets: {
      hostOnly:
        'Returned by auth_application_secrets_set/delete; no standalone listing tool.',
    },
    setApplicationSecret: { tools: ['auth_application_secrets_set'] },
    deleteApplicationSecret: { tools: ['auth_application_secrets_delete'] },
    connections: { tools: ['auth_connections_list'] },
    sites: { tools: ['auth_sites_list'] },
    siteSetup: {
      hostOnly:
        'Authenticated application-setup form metadata; agents inspect the setup declaration with auth_drivers_get and readiness with auth_sites_list.',
    },
    saveSiteSetup: {
      hostOnly:
        'Dedicated application-setup form accepts OAuth client secrets. Agents can configure installation data through auth_connections_save and named application-secret tools; never ask users to paste secrets into chat.',
    },
    siteLogin: { tools: ['auth_sites_login'] },
    renameConnection: { tools: ['auth_connections_rename'] },
    connection: { tools: ['auth_connections_get'] },
    drivers: { tools: ['auth_drivers_list'] },
    driver: { tools: ['auth_drivers_get'] },
    saveDriver: { tools: ['auth_drivers_save'] },
    deleteDriver: { tools: ['auth_drivers_delete'] },
    saveConnection: { tools: ['auth_connections_save'] },
    deleteConnection: { tools: ['auth_connections_delete'] },
    startNew: { tools: ['auth_login_new'] },
    credentialsSet: { tools: ['auth_credentials_set'] },
    credentialsClear: { tools: ['auth_credentials_clear'] },
    start: { tools: ['auth_login_start'] },
    getSession: { tools: ['auth_login_get'] },
    submit: { tools: ['auth_login_submit'] },
    cancel: { tools: ['auth_login_cancel'] },
    verify: { tools: ['auth_verify'] },
    refresh: { tools: ['auth_refresh'] },
    handleOAuthCallback: {
      hostOnly:
        'Third-party redirect callback is processed by the host with state and PKCE validation.',
    },
    handleCustomCallback: {
      hostOnly:
        'Protocol callback is accepted only on its validated HTTP path.',
    },
    resolveCredential: {
      hostOnly: 'Plaintext credentials must never be an AI tool result.',
    },
    cancelClient: {
      hostOnly: 'Client resource cleanup is invoked by revoke and shutdown.',
    },
    close: { hostOnly: 'Host shutdown lifecycle.' },
  } satisfies Record<keyof AuthService, Exposure>,
  repair: {
    close: {
      hostOnly:
        'Host shutdown aborts repairs and persists terminal evidence before database/browser teardown.',
    },
    pruneExpiredSnapshots: { hostOnly: 'Scheduled expiration of terminal in-memory repair snapshots.' },
    list: { tools: ['repairs_list'] },
    get: { tools: ['repairs_get'] },
    start: { tools: ['sources_repair'] },
    repair: {
      hostOnly: 'Synchronous host convenience; AI uses repairId polling.',
    },
    maybeRepair: {
      hostOnly:
        'Automatic trigger evaluates failure eligibility after collection.',
    },
  } satisfies Record<keyof RepairService, Exposure>,
  browser: {
    available: { tools: ['platform_overview'] },
    open: { tools: ['browser_session_open'] },
    close: { tools: ['browser_session_close'] },
    command: {
      tools: [
        'browser_navigate',
        'browser_snapshot',
        'browser_click',
        'browser_type',
        'browser_press_key',
        'browser_wait_for',
        'browser_take_screenshot',
        'browser_evaluate',
        'browser_network_requests',
        'browser_network_request',
        'browser_close',
        'browser_navigate_back',
        'browser_find',
        'browser_tabs',
        'browser_select_option',
        'browser_console_messages',
        'browser_handle_dialog',
      ],
    },
    closeClient: {
      hostOnly: 'Host closes browser resources for a revoked/finished client.',
    },
  } satisfies Record<keyof PlatformBrowserService, Exposure>,
  llm: {
    get: { tools: ['settings_get'] },
    getPrivate: {
      hostOnly: 'Includes the model API key; only the host can read it.',
    },
    update: { tools: ['settings_llm_set'] },
    manage: { tools: ['settings_llm_profiles'] },
    test: { tools: ['settings_llm_test'] },
    discover: { tools: ['settings_llm_models'] },
  } satisfies Record<keyof LlmSettings, Exposure>,
};
