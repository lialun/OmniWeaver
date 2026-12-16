import { editor } from '../../../applications/workflows/host/exposure.ts';
import type { ApplicationUpdates } from '../../applications/updates.ts';
import type { Applications } from '../../applications/catalog.ts';
import type { PolicyService } from '../../policies/service.ts';
import type { GuidanceService } from '../guidance.ts';
import type { TaskService } from '../../tasks/service.ts';
import type { FeedbackService } from '../feedback.ts';
import type { AiUsageService } from '../usage.ts';
import type { TableService } from '../../tables/service.ts';
import { topics } from '../../../applications/topics/host/exposure.ts';
import type { TaskMcpService } from '../../tasks/mcp.ts';
import { reports } from '../../../applications/report/host/exposure.ts';
import { auth } from '../../../applications/accounts/host/exposure.ts';
import type { PlatformBrowserService } from '../../browser/service.ts';
import { repair } from '../../../applications/repair/host/exposure.ts';
import { sources } from '../../../applications/collection/host/exposure.ts';
import { adapters } from '../../../applications/collection/host/exposure.ts';
import { articleTranslations } from '../../../applications/translation/host/exposure.ts';
import { llm } from '../../../applications/models/host/exposure.ts';
import { research } from '../../../applications/research/host/exposure.ts';
import type { TaskQuestionService } from '../../tasks/questions.ts';
import type { LocalEmbedding } from '../llm/local-embedding.ts';

export type Exposure = { tools: string[] } | { hostOnly: string };
export const serviceExposure = {
  marketplace: {
    list: { tools: ['marketplace_search'] },
    read: { tools: ['marketplace_get'] },
    preview: { tools: ['marketplace_preview'] },
    install: { tools: ['marketplace_install'] },
    activate: { tools: ['marketplace_activate'] },
    build: { tools: ['marketplace_build'] },
    remove: { tools: ['marketplace_remove'] },
  } satisfies Record<
    keyof import('../../marketplace/service.ts').Marketplace,
    Exposure
  >,
  updates: {
    check: { tools: ['platform_applications_list'] },
    inspect: { tools: ['platform_applications_review'] },
    upgrade: { tools: ['platform_applications_upgrade'] },
  } satisfies Record<keyof ApplicationUpdates, Exposure>,
  applications: {
    onChange: {
      hostOnly:
        'Notify connected clients of committed catalog changes. Clients read the current catalog through platform_applications_list.',
    },
    workflow: {
      tools: ['services_package_preview', 'services_package_install'],
    },
    workflowToolAvailable: {
      hostOnly:
        'Check an installed workflow contribution at dispatch time. Inspect the effective grants via tasks_contract and platform_applications_list.',
    },
    readOperations: { tools: ['platform_operations_get'] },
    trialOperation: { tools: ['platform_operations_trial'] },
    changeOperation: { tools: ['platform_operations_change'] },
    operations: {
      hostOnly:
        'Read an immutable operation snapshot for the shared registry. Discover it through platform_tools_find and platform_tool_describe.',
    },
    modelDefault: {
      hostOnly:
        'Read the active model application defaults for routing. Exposed in the application catalog.',
    },
    automationFor: {
      hostOnly:
        'Resolve the active host trigger for dispatch. Inspect and change its state via the application catalog.',
    },
    operatorPrompts: { tools: ['context_bootstrap'] },
    methodBodies: {
      hostOnly:
        'Load installed business method bodies for scoped context assembly. Inspect individual methods through settings_method_read.',
    },
    installGroup: {
      hostOnly:
        'Apply the reviewed marketplace plan and its dependencies in one transaction.',
    },
    publish: {
      hostOnly:
        'Atomic commit of the prepared package, only after verified application upgrade.',
    },
    enabled: {
      hostOnly:
        'Internal admission check for one capability. Inspect the application list for active state.',
    },
    list: { tools: ['platform_applications_list'] },
    change: { tools: ['platform_applications_change'] },
  } satisfies Record<keyof Applications, Exposure>,
  policies: {
    get: { tools: ['settings_policy_get'] },
    preview: { tools: ['settings_policy_preview'] },
    change: { tools: ['settings_policy_change'] },
    snapshot: {
      hostOnly:
        'Only the host runs the selected decision on live admission facts. Use preview with synthetic samples to test a candidate.',
    },
  } satisfies Record<keyof PolicyService, Exposure>,
  guidance: {
    get: { tools: ['settings_guidance_get'] },
    change: { tools: ['settings_guidance_change'] },
  } satisfies Record<keyof GuidanceService, Exposure>,
  adapters,
  localEmbedding: {
    embed: { tools: ['text_embed'] },
    info: { tools: ['text_embedding_info'] },
  } satisfies Record<keyof LocalEmbedding, Exposure>,
  taskQuestions: {
    ownsConversation: {
      hostOnly:
        'Native human input admission checks its existing question link before optional model preparation; model/tool callers cannot use it to submit an owner reply.',
    },
    ask: { tools: ['task_questions_ask'] },
    get: { tools: ['task_questions_get'] },
    list: { tools: ['task_questions_list'] },
    captureReply: {
      hostOnly:
        'Only the native chat ingress may associate a persisted human user message with its workflow question; model/tool output cannot impersonate an owner reply.',
    },
  } satisfies Record<keyof TaskQuestionService, Exposure>,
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
  articleTranslations,
  tables: {
    delete: { tools: ['tables_delete'] },
    list: { tools: ['tables_list'] },
    get: { tools: ['tables_get'] },
    save: { tools: ['tables_save'] },
    rows: { tools: ['table_rows_list'] },
    counts: { tools: ['table_rows_counts'] },
    aggregate: { tools: ['table_rows_aggregate'] },
    searchText: { tools: ['table_rows_text_search'] },
    searchVectors: { tools: ['table_rows_vector_search'] },
    dataRevision: { tools: ['table_rows_revision'] },
    getRow: { tools: ['table_rows_get'] },
    applyRows: { tools: ['table_rows_apply'] },
    commitRows: { tools: ['table_rows_commit'] },
    putRow: { tools: ['table_rows_put'] },
    deleteRow: { tools: ['table_rows_delete'] },
  } satisfies Record<keyof TableService, Exposure>,
  topics,
  tasks: {
    publications: { tools: ['services_list'] },
    onPublicationsChange: {
      hostOnly: 'Refresh connected clients after service publication changes.',
    },
    serviceHistory: { tools: ['services_history'] },
    listWithdrawn: { tools: ['services_withdrawn_list'] },
    reviewRestoration: { tools: ['services_restore_preview'] },
    restore: { tools: ['services_restore'] },
    listReleases: { tools: ['services_releases_list'] },
    readRelease: {
      tools: [
        'platform_resources_read',
        'services_package_preview',
        'services_bundle_preview',
      ],
    },
    exportPackage: { tools: ['services_export'] },
    listBundles: { tools: ['services_bundles_list'] },
    stageMarketplace: {
      hostOnly:
        'Prepare verified package writes for the marketplace transaction.',
    },
    commitMarketplace: {
      hostOnly: 'Own workflow locks until marketplace publication completes.',
    },
    reviewBundle: { tools: ['services_bundle_preview'] },
    installBundle: { tools: ['services_bundle_install'] },
    changeBundle: { tools: ['services_bundle_change'] },
    reviewPackage: { tools: ['services_package_preview'] },
    installPackage: { tools: ['services_package_install'] },
    changePublication: { tools: ['services_change'] },
    callService: { tools: ['services_call'] },
    serviceResult: { tools: ['services_result'] },
    list: { tools: ['tasks_list'] },
    get: { tools: ['tasks_get'] },
    ...editor,

    delete: { tools: ['tasks_delete'] },
    start: { tools: ['tasks_run'] },
    getRun: { tools: ['task_runs_get'] },
    dataList: { tools: ['task_data_list'] },
    dataGet: { tools: ['task_data_get'] },
    cancel: { tools: ['task_runs_cancel'] },
    recover: {
      hostOnly:
        'Bootstrap marks interrupted runs and preserves their remaining bounded automatic retry budget. Recovery itself executes no steps; the host scheduler later admits eligible retries.',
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
        'Credentials are entered through a dedicated authenticated form and atomically bound to its expected endpoint; never returned to AI.',
    },
    call: {
      hostOnly:
        'Only task executor calls declared connection/tool grants with a bounded run signal.',
    },
  } satisfies Record<keyof TaskMcpService, Exposure>,
  reports,
  research,
  sources,
  auth,
  repair,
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
    shutdown: {
      hostOnly:
        'Host stops browser admission, drains pending opens and releases session expiry timers and scopes before the runtime is closed.',
    },
  } satisfies Record<keyof PlatformBrowserService, Exposure>,
  llm,
};
