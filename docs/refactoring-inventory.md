# P0 静态清单

[审计结论与迁移顺序](refactoring-audit.md) · 2026-12-14 工作区快照

按主要使用场景归组，混合职责的拆分见审计正文。组内的表只表示主要关联，不能据此删除数据或推断权限。

## 工具与表

从 [工具注册表](../scripts/ai-contract.ts) 读取静态契约，与[审核快照](../apps/server/tests/fixtures/ai-tools.json)逐项对照。每个名称只计一次。实例发布的 biz_ 工具、传输层分发器、资源、提示和 HTTP 专用操作另计。表名来自 [schema.sql](../apps/server/schema.sql) 的建表声明。

### 框架 · 数据与资源（18 项）

`assets_get`、`assets_image_fingerprint`、`table_rows_apply`、`table_rows_commit`、`table_rows_counts`、`table_rows_delete`、`table_rows_get`、`table_rows_list`、`table_rows_put`、`table_rows_revision`、`table_rows_text_search`、`table_rows_vector_search`、`tables_contract`、`tables_delete`、`tables_get`、`tables_list`、`tables_save`、`text_language`

关联表　`data_tables`、`data_rows`、`data_change_clock`、`data_changes`、`table_priority_receipts`、`media_cleanup`

### 框架 · 工作流和服务（21 项）

`services_call`、`services_list`、`services_result`、`task_data_get`、`task_data_list`、`task_mcp_delete`、`task_mcp_list`、`task_mcp_save`、`task_mcp_tools`、`task_questions_ask`、`task_questions_get`、`task_questions_list`、`task_runs_cancel`、`task_runs_get`、`tasks_contract`、`tasks_delete`、`tasks_get`、`tasks_list`、`tasks_run`、`tasks_save`、`tasks_validate`

关联表　`processing_tasks`、`processing_runs`、`processing_results`、`processing_data`、`task_questions`、`task_mcp_connections`

### 框架 · 模型与交互（22 项）

`ai_usage_calls`、`ai_usage_summary`、`conversations_delete`、`conversations_get`、`conversations_list`、`settings_guidance_change`、`settings_guidance_get`、`settings_language_set`、`settings_llm_adapter_change`、`settings_llm_adapter_validate`、`settings_llm_adapters`、`settings_llm_models`、`settings_llm_profiles`、`settings_llm_set`、`settings_llm_test`、`settings_method_read`、`settings_model_context`、`settings_prompt_read`、`text_embed`、`text_embedding_info`、`text_model_embed`、`text_model_embedding_info`

关联表　`agent_conversations`、`agent_messages`、`ai_model_calls`、`app_settings`

### 框架 · 发现与运维（19 项）

`context_bootstrap`、`mcp_clients_list`、`mcp_clients_revoke`、`platform_components`、`platform_contract`、`platform_docs_list`、`platform_docs_read`、`platform_errors`、`platform_feedback_get`、`platform_feedback_list`、`platform_feedback_save`、`platform_overview`、`platform_resources_read`、`platform_runtime`、`platform_tool_describe`、`platform_tools_find`、`settings_get`、`skills_list`、`skills_read`

关联表　`mcp_clients`、`platform_feedback`

### 框架 · 受控连接（23 项）

`browser_click`、`browser_close`、`browser_console_messages`、`browser_evaluate`、`browser_find`、`browser_handle_dialog`、`browser_navigate`、`browser_navigate_back`、`browser_network_request`、`browser_network_requests`、`browser_press_key`、`browser_select_option`、`browser_session_close`、`browser_session_open`、`browser_snapshot`、`browser_tabs`、`browser_take_screenshot`、`browser_type`、`browser_wait_for`、`http_request`、`network_diagnose`、`settings_private_network_set`、`settings_proxy_set`

关联表　—

### 连接管理与站点实现分拆（25 项）

`auth_application_secrets_delete`、`auth_application_secrets_list`、`auth_application_secrets_set`、`auth_connections_delete`、`auth_connections_get`、`auth_connections_list`、`auth_connections_rename`、`auth_connections_save`、`auth_credentials_clear`、`auth_credentials_set`、`auth_drivers_delete`、`auth_drivers_get`、`auth_drivers_list`、`auth_drivers_save`、`auth_login_cancel`、`auth_login_get`、`auth_login_new`、`auth_login_start`、`auth_login_submit`、`auth_refresh`、`auth_site_setup_get`、`auth_site_setup_save`、`auth_sites_list`、`auth_sites_login`、`auth_verify`

关联表　`auth_connections`、`auth_drivers`、`auth_sites`

### 采集与内容（36 项）

`items_delete`、`items_delete_preview`、`items_exclusions_list`、`items_exclusions_remove`、`items_get`、`items_list`、`items_media`、`items_read_text`、`platform_adapters_delete`、`platform_adapters_get`、`platform_adapters_list`、`platform_adapters_save`、`platform_adapters_validate`、`runs_get`、`runs_list`、`secrets_delete`、`secrets_list`、`secrets_set`、`sources_attach_asset`、`sources_create`、`sources_delete`、`sources_get`、`sources_import_items`、`sources_list`、`sources_metrics`、`sources_preview`、`sources_run`、`sources_storage`、`sources_storage_get`、`sources_storage_status`、`sources_summary`、`sources_update`、`sources_workspace_clear`、`storage_retention_apply`、`storage_retention_get`、`storage_retention_preview`

关联表　`sources`、`source_secrets`、`collection_runs`、`collected_items`、`collected_item_exclusions`、`storage_retention`、`platform_adapters`、`collection_change_clock`、`collection_changes`、`collection_priority_receipts`

### 上报（8 项）

`report_endpoints_delete`、`report_endpoints_get`、`report_endpoints_list`、`report_endpoints_sample`、`report_endpoints_save`、`report_receipts_list`、`report_receipts_reprocess`、`report_receipts_retry`

关联表　`report_endpoints`、`report_receipts`、`report_deliveries`

### 文章翻译（5 项）

`items_translation_status`、`items_translation_statuses`、`settings_translation_set`、`task_article_translation_input`、`task_article_translation_save`

关联表　`item_translations`

### 修复（3 项）

`repairs_get`、`repairs_list`、`sources_repair`

关联表　`source_repairs`

### 调研（15 项）

`research_candidates_save`、`research_channels_search`、`research_guidance_draft`、`research_open_page`、`research_runs_cancel`、`research_runs_get`、`research_search`、`research_search_configure`、`research_search_provider`、`research_tasks_delete`、`research_tasks_get`、`research_tasks_list`、`research_tasks_run`、`research_tasks_save`、`research_topic_plan`

关联表　`research_tasks`、`research_candidates`、`research_runs`

### 专题（6 项）

`topics_delete`、`topics_directory`、`topics_get`、`topics_list`、`topics_page_template`、`topics_save`

关联表　`topics`、`topic_tasks`、`topic_research_tasks`

### 随修复和调研迁移的策略（3 项）

`settings_policy_change`、`settings_policy_get`、`settings_policy_preview`

关联表　—

## 服务成员

依据 [serviceExposure](../apps/server/src/ai/tools/exposure.ts) 的公开分类。一个工具可能涉及多个成员，成员也可能映射到多个工具。宿主专用的逐项原因见源码。

| 服务 | 经工具开放 | 宿主专用 |
| --- | --- | --- |
| policies | `get`、`preview`、`change` | `snapshot` |
| guidance | `get`、`change` | — |
| adapters | `list`、`get`、`validate`、`save`、`delete` | — |
| localEmbedding | `embed`、`info` | — |
| taskQuestions | `ask`、`get`、`list` | `ownsConversation`、`captureReply` |
| feedback | `list`、`get`、`save` | — |
| aiUsage | `summary`、`list` | `start`、`recover` |
| articleTranslations | `attach`、`configure`、`getSettings`、`input`、`status`、`statuses`、`save` | `guardTaskDeletion`、`canSchedule`、`collectionGate` |
| tables | `delete`、`list`、`get`、`save`、`rows`、`counts`、`searchText`、`searchVectors`、`dataRevision`、`getRow`、`applyRows`、`commitRows`、`putRow`、`deleteRow` | — |
| topics | `directory`、`delete`、`list`、`get`、`save` | — |
| tasks | `publications`、`callService`、`serviceResult`、`list`、`get`、`validate`、`save`、`delete`、`start`、`getRun`、`dataList`、`dataGet`、`cancel` | `recover`、`tick`、`close` |
| taskMcp | `list`、`save`、`delete`、`tools` | `setToken`、`call` |
| reports | `list`、`get`、`save`、`delete`、`sample`、`receipts`、`retry`、`reprocess` | `rotateToken`、`accept`、`recover`、`tick`、`mediaBusy`、`close` |
| research | `delete`、`getSearchProvider`、`configureSearchProvider`、`search`、`searchChannels`、`openPage`、`list`、`draftGuidance`、`draftTopicPlan`、`get`、`getPage`、`save`、`update`、`start`、`getRun`、`cancel`、`saveCandidate` | `recover`、`tick`、`close` |
| sources | `list`、`catalog`、`metrics`、`storageOverview`、`storageStatus`、`retentionSettings`、`retentionPreview`、`retentionApply`、`storageDetail`、`previewItemDeletion`、`get`、`create`、`update`、`updateConfig`、`delete`、`clearWorkspace`、`preview`、`run`、`importItems`、`uploadAsset`、`repairs`、`repair`、`getRepair`、`runs`、`getRun`、`items`、`getItem`、`deleteItem`、`listItemExclusions`、`removeItemExclusion` | `listDue` |
| auth | `applicationSecrets`、`setApplicationSecret`、`deleteApplicationSecret`、`connections`、`sites`、`siteSetup`、`saveSiteSetup`、`siteLogin`、`renameConnection`、`connection`、`drivers`、`driver`、`saveDriver`、`deleteDriver`、`saveConnection`、`deleteConnection`、`startNew`、`credentialsSet`、`credentialsClear`、`start`、`getSession`、`submit`、`cancel`、`verify`、`refresh` | `handleOAuthCallback`、`handleCustomCallback`、`resolveCredential`、`cancelClient`、`close` |
| repair | `list`、`get`、`start` | `close`、`pruneExpiredSnapshots`、`repair`、`maybeRepair` |
| browser | `available`、`open`、`close`、`command` | `closeClient`、`shutdown` |
| llm | `embed`、`embeddingInfo`、`adapters`、`validateAdapter`、`changeAdapter`、`get`、`update`、`manage`、`test`、`discover` | `guardProfileReference`、`getPrivate` |
