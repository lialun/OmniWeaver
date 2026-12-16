import {
  embeddingOperations,
  legacyOperationNames,
} from '../../applications/bindings/grants.ts';
import { releaseTools } from '../../applications/workflow-tools.ts';
import type { ApplicationId } from '../../applications/native.ts';
import { toolAvailable } from '../../applications/catalog.ts';
import type { PlatformServices } from './index.ts';

/** Product capabilities, not a plugin registry or permission source. */
export function componentCatalog(s: PlatformServices) {
  const apps =
    s.applications?.list().items.filter((app) => app.state === 'enabled') ?? [];
  const installed = (id: ApplicationId) => apps.find((app) => app.id === id);
  const authoring = (id: ApplicationId) =>
    installed(id)?.operationNames ?? legacyOperationNames(id);
  const runtime = (id: ApplicationId) =>
    installed(id)?.workflowTools ?? releaseTools(id);
  const builtin = ['topics', 'collection', 'models', 'accounts'];
  const extensions = apps
    .filter((app) => !builtin.includes(app.id))
    .map((app) => ({
      id: app.id,
      available: true,
      authoring: authoring(app.id),
      runtime: runtime(app.id),
      limits: app.description,
    }));
  return [
    ...extensions,
    ...(s.applications?.list().computationPackages??[]).map(app=>({
      id:'app:'+app.id,available:app.state==='enabled',authoring:app.operationNames,runtime:app.workflowTools,limits:app.description,
    })),
    {
      id: 'applications',
      available: Boolean(s.applications),
      authoring: [
        'marketplace_search',
        'marketplace_get',
        'marketplace_preview',
        'marketplace_install',
        'marketplace_build',
        'marketplace_activate',
        'marketplace_remove',
        'platform_applications_list',
        'platform_applications_change',
        'platform_operations_get',
        'platform_operations_trial',
        'platform_operations_change',
        'platform_applications_review',
        'platform_applications_upgrade',
      ],
      runtime: [],
      limits:
        'Manage bundled applications with reviewed revisions and dependencies. Inspect and merge local prompt and policy changes before upgrade. Application access never grants a workflow permission to administer the platform.',
    },
    {
      id: 'services',
      available: Boolean(s.tasks?.publications),
      authoring: [
        'services_list',
        'services_export',
        'services_releases_list',
        'services_page_read',
        'services_call',
        'services_result',
        'services_change',
        'services_history',
        'services_withdrawn_list',
        'services_restore_preview',
        'services_restore',
        'services_package_preview',
        'services_package_install',
        'services_bundles_list',
        'services_bundle_preview',
        'services_bundle_install',
        'services_bundle_change',
        ...authoring('workflows'),
        'settings_guidance_get',
      ],
      runtime: [],
      limits:
        'Publish an object-input workflow as a named Chat/MCP tool and authenticated business endpoint. A starter adds a native prompt. Set service.target to workspace for an independent form or source for a contextual action. Bind a page action using the exact release. Model steps may attach reviewed instance Skills. Service calls are operator actions, never recursive guest grants.',
    },
    {
      id: 'topics',
      available: Boolean(s.topics),
      authoring: authoring('topics'),
      runtime: runtime('topics'),
      limits:
        'Workbench topics, table views, versioned service forms and editable sources, tasks and research landing pages. Keep native entry points for recovery.',
    },
    {
      id: 'automation',
      available: Boolean(s.policies),
      authoring: [
        'settings_policy_get',
        'settings_policy_preview',
        'settings_policy_change',
      ],
      runtime: [],
      limits:
        'Edit report retry delays, repair timing, research selection, repair-flow and research-flow decisions. Only the host executes the approved plan with live evidence and bounded grants.',
    },
    {
      id: 'instructions',
      available: Boolean(s.settings),
      authoring: [
        'settings_guidance_get',
        'settings_method_read',
        'settings_prompt_read',
        'settings_guidance_change',
        'skills_list',
        'skills_read',
      ],
      runtime: [],
      limits:
        'Manage versioned scene instructions, shipped method bodies and reusable instance Skills. A method cannot grant tools or replace required platform references.',
    },
    {
      id: 'tables',
      available: Boolean(s.tables),
      authoring: [
        'tables_contract',
        'tables_list',
        'tables_get',
        'tables_save',
        'tables_delete',
      ],
      runtime: [
        'tables_get',
        'tables_save',
        'table_rows_list',
        'table_rows_counts',
        'table_rows_aggregate',
        'table_rows_text_search',
        'table_rows_get',
        'table_rows_apply',
        'table_rows_put',
        'table_rows_delete',
      ],
      limits:
        'PostgreSQL-backed logical JSONB tables with schemas, revisions and change subscriptions. Runtime needs explicit table grants. No arbitrary SQL/DDL, relational joins or database administration.',
    },
    {
      id: 'content',
      available: Boolean(s.sources),
      authoring: authoring('collection'),
      runtime: [...runtime('collection'), 'task_data_list', 'task_data_get'],
      limits:
        'Task code can read collected content. Source management and collection lifecycle stay in their dedicated services.',
    },
    {
      id: 'model',
      available: Boolean(s.llmSettings),
      authoring: ['settings_get', ...authoring('models')],
      runtime: ['ctx.ai.run', ...runtime('models')],
      limits:
        'Bounded text and up to 16 managed images (16 MiB total) through ctx.ai.run.imageAssetIds with an assets_get grant. Text and images follow the same owner-selected model and routing. Per-call modelPurpose (general, advanced or configured decision) declares reasoning needs; modelUsage is a stable reusable semantic key, not a prompt-derived label. Optional modelProfileId pins a configured model only with explicit owner agreement. Do not introduce fixed vision connections or silently switch providers for capability failures. Actual vision support requires a real selected-model check; no implicit embeddings.',
    },
    {
      id: 'browser',
      available: Boolean(s.browser?.available),
      authoring: ['browser_session_open'],
      runtime: [
        'browser_session_open',
        'browser_snapshot',
        'browser_navigate',
        'browser_evaluate',
      ],
      limits:
        'Task browser tools require explicit node grants. Sessions are anonymous by default. Source-authenticated sessions additionally require browserSourceIds and a collection or table subscription; collection-event runs are restricted to sources in their saved event. Top-level navigation stays on the source origin; embedded origins require browserFrameOrigins. Source-authenticated sessions cannot evaluate JavaScript or export network data. Session owner isolation, existing network policy and automatic run cleanup apply.',
    },
    {
      id: 'assets',
      available: Boolean(s.assets),
      authoring: ['assets_get', 'assets_image_fingerprint'],
      runtime: ['assets_get', 'assets_image_fingerprint'],
      limits:
        'Saved asset metadata/resource references. Task tools return metadata; ctx.ai.run.imageAssetIds resolves declared managed images on the host with an assets_get grant. Asset bytes stay out of guest code and run snapshots.',
    },
    {
      id: 'external_mcp',
      available: Boolean(s.taskMcp),
      authoring: ['task_mcp_list', 'task_mcp_save', 'task_mcp_tools'],
      runtime: ['ctx.mcp.call'],
      limits:
        'Streamable HTTP and per-node connection/tool grants. Credentials remain host-owned.',
    },
    {
      id: 'source_auth',
      available: s.applications
        ? s.applications.enabled('accounts')
        : Boolean(s.auth),
      authoring: authoring('accounts'),
      runtime: runtime('accounts'),
      limits:
        'Site login uses dedicated drivers, credentials and user interactions; task code cannot administer credentials.',
    },
    {
      id: 'direct_http',
      available: Boolean(s.taskRequest),
      authoring: ['http_request'],
      runtime: ['http_request'],
      limits:
        'Bounded HTTP through DNS/IP policy. Managed credentials require a per-node httpAuthConnectionIds grant and matching connection HTTPS origin/path/method; redirects are refused and only approved public JSON paths are returned. Credentials and private host environment remain inaccessible. External writes need idempotent keys and a delivery ledger.',
    },
    {
      id: 'vector_search',
      available: Boolean(s.tables),
      authoring: ['table_rows_vector_search'],
      runtime: ['table_rows_vector_search'],
      limits:
        'Uses caller-supplied vectors. Logical table cosine search ranks the full matching set inside PostgreSQL and returns bounded results.',
    },
    {
      id: 'model_embedding',
      available: Boolean(s.llmSettings),
      authoring: embeddingOperations,
      runtime: runtime('models').filter((name) =>
        embeddingOperations.includes(name),
      ),
      limits:
        'Requires owner assignment and explicit external inference permission. No implicit transfer of inputs from local-only grants.',
    },
    {
      id: 'local_embedding',
      available: Boolean(s.localEmbedding),
      authoring: ['text_embed'],
      runtime: ['text_embed'],
      limits:
        'Owner-enabled local CPU model. Bounded titles or summaries, one request at a time. Candidate similarity requires event verification before merging.',
    },
    {
      id: 'topic_pages',
      available: Boolean(s.topics),
      authoring: authoring('topics'),
      runtime: [],
      limits:
        'Editable topic HTML/CSS with view-bound fields, scoped search, filtering, sorting, refresh and paging. No scripts or arbitrary external requests.',
    },
    {
      id: 'dynamic_pages',
      available: Boolean(s.tasks?.publications),
      authoring: [...authoring('workflows'), 'services_list'],
      runtime: [],
      limits:
        'A workspace service can provide its own isolated page with scoped table views and a form for its own action. A workflow may also own a resultPage with isolated HTML and CSS. Only declared scalar output fields bind as text. No scripts, forms or remote resources.',
    },
    {
      id: 'redis',
      available: false,
      authoring: [],
      runtime: [],
      limits: 'Not part of the current deployment.',
    },
  ]
    .filter((component) => {
      if (!s.applications) return true;
      if (component.id === 'model' || component.id === 'model_embedding')
        return s.applications.enabled('models');
      if (component.id === 'source_auth')
        return s.applications.enabled('accounts');
      if (component.id === 'content')
        return s.applications.enabled('collection');
      if (component.id === 'topics' || component.id === 'topic_pages')
        return s.applications.enabled('topics');
      if (component.id === 'automation')
        return toolAvailable(s.applications, 'settings_policy_get');
      return true;
    })
    .map((component) => ({
      ...component,
      authoring: component.authoring.filter((name) =>
        toolAvailable(s.applications, name),
      ),
      runtime: component.runtime.filter(
        (name) =>
          toolAvailable(s.applications, name) &&
          s.applications?.workflowToolAvailable(name) !== false,
      ),
    }));
}
