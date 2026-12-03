import type { PlatformServices } from './index.ts';

/** Product capabilities, not a plugin registry or permission source. */
export function componentCatalog(s: PlatformServices) {
  return [
    {
      id: 'topics',
      available: Boolean(s.topics),
      authoring: ['topics_list', 'topics_get', 'topics_save'],
      runtime: [],
      limits:
        'Workbench scopes and authenticated views over logical tables. Processing uses existing tasks, and discovery uses existing research tasks.',
    },
    {
      id: 'tables',
      available: Boolean(s.tables),
      authoring: [
        'tables_contract',
        'tables_list',
        'tables_get',
        'tables_save',
      ],
      runtime: [
        'tables_get',
        'tables_save',
        'table_rows_list',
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
      authoring: [
        'sources_create',
        'sources_update',
        'sources_preview',
        'sources_run',
      ],
      runtime: [
        'items_list',
        'items_get',
        'sources_list',
        'sources_get',
        'task_data_list',
        'task_data_get',
      ],
      limits:
        'Task code can read collected content. Source management and collection lifecycle stay in their dedicated services.',
    },
    {
      id: 'model',
      available: Boolean(s.llmSettings),
      authoring: ['settings_get'],
      runtime: ['ctx.ai.run'],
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
        'Declared anonymous browser tools only in tasks. Session owner isolation, existing network policy and automatic run cleanup apply. Task sourceId injection is denied.',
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
      available: Boolean(s.auth),
      authoring: [
        'auth_drivers_save',
        'auth_connections_save',
        'auth_login_start',
      ],
      runtime: [],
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
      authoring: ['embeddings_create', 'table_rows_vector_search'],
      runtime: ['embeddings_create', 'table_rows_vector_search'],
      limits:
        'Requires an explicit compatible embedding model and saved connection. Logical table cosine search compares the latest 500 matching vectors in one space and discloses a truncated candidate set.',
    },
    {
      id: 'dynamic_pages',
      available: false,
      authoring: [],
      runtime: [],
      limits:
        'No dynamic page registry/publisher. Task reports and table views are available.',
    },
    {
      id: 'redis',
      available: false,
      authoring: [],
      runtime: [],
      limits: 'Not part of the current deployment.',
    },
  ];
}
