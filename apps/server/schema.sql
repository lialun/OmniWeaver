-- Current development schema. Apply to an empty database with `npm run db:schema`.
-- This project has no migration history: change the database directly during development.

-- Capture pre-existing installations before creating any business tables.
CREATE TABLE IF NOT EXISTS application_installation (
  id integer PRIMARY KEY CHECK (id=1),
  legacy boolean NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  applications jsonb
);
ALTER TABLE application_installation ADD COLUMN IF NOT EXISTS hidden_views text[] NOT NULL DEFAULT '{}';
ALTER TABLE application_installation ADD COLUMN IF NOT EXISTS paused_automations text[] NOT NULL DEFAULT '{}';
ALTER TABLE application_installation ADD COLUMN IF NOT EXISTS view_titles jsonb NOT NULL DEFAULT '{}';
ALTER TABLE application_installation ADD COLUMN IF NOT EXISTS view_sections jsonb NOT NULL DEFAULT '{}';
ALTER TABLE application_installation ADD COLUMN IF NOT EXISTS operation_overrides jsonb NOT NULL DEFAULT '{}';
INSERT INTO application_installation(id,legacy)
SELECT 1, to_regclass('public.app_settings') IS NOT NULL OR to_regclass('public.sources') IS NOT NULL
  OR to_regclass('public.topics') IS NOT NULL
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS application_packages (
  id text PRIMARY KEY,
  manifest jsonb NOT NULL,
  modules jsonb NOT NULL,
  installed_commit text,
  CHECK (id = manifest->>'id')
);

CREATE TABLE IF NOT EXISTS auth_drivers (
  key text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  definition jsonb NOT NULL,
  code text NOT NULL,
  computations jsonb NOT NULL DEFAULT '{}',
  code_hash text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_connections (
  id text PRIMARY KEY,
  driver_key text NOT NULL REFERENCES auth_drivers(key),
  label text NOT NULL,
  config jsonb NOT NULL,
  credentials_encrypted text,
  account_key text,
  account_name text,
  auth_context_key text NOT NULL,
  last_completed_method text,
  verified_at timestamptz,
  last_checked_at timestamptz,
  last_error text,
  credential_set_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (driver_key, auth_context_key, account_key)
);

-- A site's reusable installation policy survives deletion of its last account.
CREATE TABLE IF NOT EXISTS auth_sites (
  driver_key text PRIMARY KEY REFERENCES auth_drivers(key) ON DELETE CASCADE,
  config jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  url text NOT NULL,
  type text NOT NULL CHECK (type IN ('rss','web','api','custom','report')),
  code text NOT NULL,
  code_hash text NOT NULL,
  config jsonb NOT NULL DEFAULT '{}',
  use_proxy boolean NOT NULL DEFAULT false,
  auth_driver_key text,
  auth_connection_id text REFERENCES auth_connections(id),
  enabled boolean NOT NULL DEFAULT false,
  interval_seconds integer NOT NULL CHECK (interval_seconds >= 0),
  consecutive_failures integer NOT NULL DEFAULT 0,
  failing_since timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  next_run_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE sources ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';
ALTER TABLE sources ADD COLUMN IF NOT EXISTS dependencies jsonb NOT NULL DEFAULT '{}';
ALTER TABLE sources ADD COLUMN IF NOT EXISTS report jsonb;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS schedule_group text;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS last_poll_started_at timestamptz;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS content_kind text NOT NULL DEFAULT 'document' CHECK (content_kind IN ('document','message','record')); 
ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_type_check;
ALTER TABLE sources ADD CONSTRAINT sources_type_check CHECK (type IN ('rss','web','api','custom','report'));
ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_interval_seconds_check;
ALTER TABLE sources ADD CONSTRAINT sources_interval_seconds_check CHECK (interval_seconds >= 0);

CREATE TABLE IF NOT EXISTS report_endpoints (
  id uuid PRIMARY KEY, name text NOT NULL, description text NOT NULL DEFAULT '',
  code text NOT NULL, token_hash text, enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE report_endpoints ADD COLUMN IF NOT EXISTS auth_mode text NOT NULL DEFAULT 'bearer' CHECK (auth_mode IN ('bearer','hmac-sha1'));
ALTER TABLE report_endpoints ALTER COLUMN token_hash DROP NOT NULL;
ALTER TABLE report_endpoints DROP CONSTRAINT IF EXISTS report_endpoints_auth_mode_check;
ALTER TABLE report_endpoints ADD CONSTRAINT report_endpoints_auth_mode_check CHECK (auth_mode IN ('none','bearer','hmac-sha1'));
ALTER TABLE report_endpoints ALTER COLUMN auth_mode SET DEFAULT 'none';
ALTER TABLE report_endpoints ADD COLUMN IF NOT EXISTS secret_ciphertext text;
ALTER TABLE report_endpoints ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
ALTER TABLE report_endpoints ADD COLUMN IF NOT EXISTS parser_headers text[] NOT NULL DEFAULT '{}';
ALTER TABLE report_endpoints ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'async' CHECK (mode IN ('async','dynamic'));
ALTER TABLE sources ADD COLUMN IF NOT EXISTS report_endpoint_id uuid
  GENERATED ALWAYS AS ((report->>'endpointId')::uuid) STORED;
ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_report_endpoint_fk;
ALTER TABLE sources ADD CONSTRAINT sources_report_endpoint_fk FOREIGN KEY (report_endpoint_id) REFERENCES report_endpoints(id);
CREATE INDEX IF NOT EXISTS sources_report_endpoint ON sources(report_endpoint_id) WHERE report_endpoint_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS report_receipts (
  id uuid PRIMARY KEY, endpoint_id uuid NOT NULL REFERENCES report_endpoints(id),
  body jsonb NOT NULL, parser_code text NOT NULL, normalized jsonb, received_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','succeeded','failed')),
  attempts integer NOT NULL DEFAULT 0, error text, next_attempt_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS report_receipts_due ON report_receipts(next_attempt_at) WHERE status IN ('pending','failed');
ALTER TABLE report_receipts ADD COLUMN IF NOT EXISTS reprocessed_from uuid;
ALTER TABLE report_receipts ADD COLUMN IF NOT EXISTS request jsonb;
ALTER TABLE report_receipts ALTER COLUMN body DROP NOT NULL;
ALTER TABLE report_receipts DROP CONSTRAINT IF EXISTS report_receipts_input_check;
ALTER TABLE report_receipts ADD CONSTRAINT report_receipts_input_check CHECK (num_nonnulls(body, request) = 1);
ALTER TABLE report_receipts ADD COLUMN IF NOT EXISTS idempotency_key_hash text;
ALTER TABLE report_receipts ADD COLUMN IF NOT EXISTS response jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS report_receipts_idempotency ON report_receipts(endpoint_id, idempotency_key_hash) WHERE idempotency_key_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS report_receipts_recent ON report_receipts(endpoint_id, received_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS report_deliveries (
  receipt_id uuid NOT NULL REFERENCES report_receipts(id) ON DELETE CASCADE,
  source_id uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending', error text, filter_code text NOT NULL DEFAULT '',
  PRIMARY KEY(receipt_id, source_id)
);
ALTER TABLE report_deliveries ADD COLUMN IF NOT EXISTS item_count integer CHECK (item_count >= 0);
CREATE INDEX IF NOT EXISTS report_deliveries_by_source ON report_deliveries(source_id);

CREATE INDEX IF NOT EXISTS sources_auth_connection ON sources (auth_connection_id);
CREATE INDEX IF NOT EXISTS sources_due ON sources (next_run_at) WHERE enabled;
CREATE INDEX IF NOT EXISTS sources_schedule_group ON sources (schedule_group, next_run_at, id)
  WHERE schedule_group IS NOT NULL AND type <> 'report';

ALTER TABLE sources ADD COLUMN IF NOT EXISTS use_proxy boolean NOT NULL DEFAULT false;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS browser_provider text CHECK (browser_provider IN ('obscura','chrome'));
ALTER TABLE sources ADD COLUMN IF NOT EXISTS consecutive_failures integer NOT NULL DEFAULT 0;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS failing_since timestamptz;

CREATE TABLE IF NOT EXISTS source_secrets (
  source_id uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  name text NOT NULL,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, name)
);

CREATE TABLE IF NOT EXISTS app_settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS collection_runs (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES sources(id),
  code_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('running','succeeded','failed','interrupted')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  item_count integer NOT NULL DEFAULT 0,
  error text,
  logs text NOT NULL DEFAULT ''
);
-- The ID tie-breaker lets a one-row lookup stop immediately, even for simultaneous starts.
CREATE INDEX IF NOT EXISTS source_run_head ON collection_runs (source_id, started_at DESC, id DESC);
DROP INDEX IF EXISTS runs_by_source;
CREATE INDEX IF NOT EXISTS successful_runs_by_source
  ON collection_runs (source_id, finished_at DESC) WHERE status='succeeded';
DROP INDEX IF EXISTS runs_success_by_source_finished;

CREATE TABLE IF NOT EXISTS collected_items (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES sources(id),
  external_id text NOT NULL,
  title text,
  author text,
  url text,
  summary text,
  content text,
  content_html text,
  published_at timestamptz,
  source_updated_at timestamptz,
  extra jsonb NOT NULL DEFAULT '{}',
  content_hash text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  run_id uuid NOT NULL REFERENCES collection_runs(id),
  UNIQUE (source_id, external_id)
);
ALTER TABLE collected_items ADD COLUMN IF NOT EXISTS content_kind text CHECK (content_kind IN ('document','message','record'));
ALTER TABLE collected_items ADD COLUMN IF NOT EXISTS message jsonb;
ALTER TABLE collected_items ADD COLUMN IF NOT EXISTS attachments jsonb;
CREATE TABLE IF NOT EXISTS collected_item_exclusions (
  source_id uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  external_id text NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source_id, external_id)
);
CREATE INDEX IF NOT EXISTS collected_item_exclusions_by_source
  ON collected_item_exclusions (source_id, deleted_at DESC, external_id);
ALTER TABLE sources ADD COLUMN IF NOT EXISTS retention_days integer CHECK (retention_days BETWEEN 0 AND 36500);
ALTER TABLE collected_item_exclusions ADD COLUMN IF NOT EXISTS expires_at timestamptz;
CREATE TABLE IF NOT EXISTS storage_retention (
  id integer PRIMARY KEY CHECK (id=1),
  days integer NOT NULL DEFAULT 0 CHECK (days BETWEEN 0 AND 36500),
  revision integer NOT NULL DEFAULT 1,
  last_run_at timestamptz,
  last_deleted integer NOT NULL DEFAULT 0
);
INSERT INTO storage_retention(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS media_cleanup (
  source_id uuid,
  asset_id text NOT NULL CHECK (asset_id ~ '^[0-9a-f]{64}$'),
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0
);
-- NULL denotes a report file without a source hard link. Reuse the same durable
-- reclamation owner; source IDs still identify only actual source namespaces.
ALTER TABLE media_cleanup DROP CONSTRAINT IF EXISTS media_cleanup_pkey;
ALTER TABLE media_cleanup ALTER COLUMN source_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS media_cleanup_owner_asset ON media_cleanup(source_id,asset_id) NULLS NOT DISTINCT;
CREATE INDEX IF NOT EXISTS media_cleanup_due ON media_cleanup(retry_at);
CREATE INDEX IF NOT EXISTS items_by_source
  ON collected_items (source_id, first_seen_at DESC, id DESC);
-- Run deletion checks this foreign key once per historical run, including runs
-- with no remaining items. Avoid scanning every other source's content each time.
CREATE INDEX IF NOT EXISTS items_by_run ON collected_items(run_id);
CREATE INDEX IF NOT EXISTS items_by_source_order
  ON collected_items (
    source_id,
    (COALESCE(published_at, first_seen_at)) DESC,
    first_seen_at DESC,
    id DESC
  );

CREATE INDEX IF NOT EXISTS document_items_by_first_seen
  ON collected_items (first_seen_at, id)
  WHERE content_kind IS NULL OR content_kind = 'document';
DROP INDEX IF EXISTS document_items_by_last_seen;

CREATE TABLE IF NOT EXISTS item_translations (
  item_id uuid NOT NULL REFERENCES collected_items(id) ON DELETE CASCADE,
  target_language text NOT NULL CHECK (target_language IN ('zh', 'en')),
  content_hash text NOT NULL,
  translation jsonb,
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz,
  PRIMARY KEY (item_id, target_language)
);
ALTER TABLE item_translations ADD COLUMN IF NOT EXISTS status text CHECK (status IN ('translated', 'skipped', 'failed'));
ALTER TABLE item_translations ADD COLUMN IF NOT EXISTS reason text;
UPDATE item_translations
   SET status = CASE WHEN translation IS NOT NULL THEN 'translated' WHEN attempts > 0 THEN 'failed' ELSE 'skipped' END,
       reason = CASE WHEN translation IS NOT NULL THEN NULL WHEN attempts > 0 THEN 'previous_failure' ELSE 'previous_skip' END
 WHERE status IS NULL;
ALTER TABLE item_translations ALTER COLUMN status SET NOT NULL;

CREATE TABLE IF NOT EXISTS platform_adapters (
  key text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL,
  code text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE platform_adapters ADD COLUMN IF NOT EXISTS auth_requirement jsonb;

CREATE TABLE IF NOT EXISTS source_repairs (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  status text NOT NULL,
  failure_code text,
  failure_message text,
  diagnosis text,
  model text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  committed boolean NOT NULL DEFAULT false,
  trigger text NOT NULL DEFAULT 'manual' CHECK (trigger IN ('auto','manual')),
  source_updated_at timestamptz,
  run_id uuid,
  conversation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE source_repairs ADD COLUMN IF NOT EXISTS started_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE source_repairs ADD COLUMN IF NOT EXISTS finished_at timestamptz;
ALTER TABLE source_repairs ADD COLUMN IF NOT EXISTS committed boolean NOT NULL DEFAULT false;
ALTER TABLE source_repairs ADD COLUMN IF NOT EXISTS trigger text NOT NULL DEFAULT 'manual';
ALTER TABLE source_repairs ADD COLUMN IF NOT EXISTS source_updated_at timestamptz;
ALTER TABLE source_repairs ADD COLUMN IF NOT EXISTS run_id uuid;
ALTER TABLE source_repairs ADD COLUMN IF NOT EXISTS conversation_id uuid;
ALTER TABLE source_repairs ADD COLUMN IF NOT EXISTS report jsonb;
ALTER TABLE source_repairs DROP CONSTRAINT IF EXISTS source_repairs_status_check;
ALTER TABLE source_repairs ADD CONSTRAINT source_repairs_status_check CHECK (status IN ('succeeded','no_change','maintenance','needs_user','unfixable','failed'));
CREATE INDEX IF NOT EXISTS repairs_by_source ON source_repairs (source_id, created_at DESC);
CREATE INDEX IF NOT EXISTS repairs_by_conversation ON source_repairs (conversation_id, created_at DESC, id DESC) WHERE conversation_id IS NOT NULL;

-- OAuth application secrets remain encrypted, namespaced by driver key in app_settings.

CREATE TABLE IF NOT EXISTS mcp_clients (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_used_at timestamptz
);

-- A physical model request is recorded once, independently of deletable business records.
CREATE TABLE IF NOT EXISTS ai_model_calls (
  id uuid PRIMARY KEY,
  operation_id text NOT NULL,
  module text NOT NULL CHECK(module IN ('chat','repair','research','task','connection_test','unclassified')),
  phase text NOT NULL,
  profile_id text,
  profile_name text NOT NULL DEFAULT '',
  requested_model text NOT NULL,
  actual_model text,
  protocol text NOT NULL,
  logical_call_id uuid NOT NULL,
  attempt integer NOT NULL CHECK(attempt>0),
  reason text NOT NULL DEFAULT 'initial',
  context jsonb NOT NULL DEFAULT '{}',
  diagnostics jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'running' CHECK(status IN ('running','succeeded','failed','aborted','interrupted')),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  duration_ms integer,
  first_output_ms integer,
  input_tokens bigint CHECK(input_tokens>=0),
  output_tokens bigint CHECK(output_tokens>=0),
  reported_total_tokens bigint CHECK(reported_total_tokens>=0),
  uncached_tokens bigint CHECK(uncached_tokens>=0),
  cache_read_tokens bigint CHECK(cache_read_tokens>=0),
  cache_write_tokens bigint CHECK(cache_write_tokens>=0),
  reasoning_tokens bigint CHECK(reasoning_tokens>=0),
  text_tokens bigint CHECK(text_tokens>=0),
  usage_details jsonb NOT NULL DEFAULT '{}',
  finish_reason text,
  request_id text,
  error_code text
);
CREATE INDEX IF NOT EXISTS ai_usage_by_time ON ai_model_calls(started_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS ai_usage_by_module ON ai_model_calls(module,started_at DESC);
CREATE INDEX IF NOT EXISTS ai_usage_by_operation ON ai_model_calls(operation_id,started_at DESC);
CREATE INDEX IF NOT EXISTS ai_usage_by_profile ON ai_model_calls(profile_id,started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ai_usage_by_logical_call ON ai_model_calls(logical_call_id,attempt);

CREATE TABLE IF NOT EXISTS agent_conversations (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('internal_chat','auto_repair')),
  source_id uuid REFERENCES sources(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('running','completed','failed','aborted')),
  title text NOT NULL,
  compaction jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversations_by_source ON agent_conversations (source_id, created_at DESC);
ALTER TABLE agent_conversations DROP CONSTRAINT IF EXISTS agent_conversations_status_check;
ALTER TABLE agent_conversations ADD CONSTRAINT agent_conversations_status_check CHECK (status IN ('running','completed','failed','aborted'));

CREATE TABLE IF NOT EXISTS agent_messages (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
  sequence integer NOT NULL,
  role text NOT NULL CHECK (role IN ('system','user','assistant','tool')),
  content jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, sequence)
);
-- Topic discovery is separate from deterministic source collection.
CREATE TABLE IF NOT EXISTS research_tasks (
  id uuid PRIMARY KEY,
  definition jsonb NOT NULL,
  summary text NOT NULL DEFAULT '',
  next_actions jsonb NOT NULL DEFAULT '[]',
  next_run_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE research_tasks ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS research_candidates (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
  url text NOT NULL,
  details jsonb NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','ready','rejected','needs_user','integrated','failed')),
  source_id uuid,
  source_run_id uuid,
  error_code text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(task_id,url)
);
CREATE TABLE IF NOT EXISTS research_runs (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
  trigger text NOT NULL CHECK(trigger IN ('manual','scheduled')),
  status text NOT NULL DEFAULT 'running' CHECK(status IN ('running','succeeded','partial','failed','interrupted')),
  summary text NOT NULL DEFAULT '',
  error_code text,
  tool_calls integer NOT NULL DEFAULT 0,
  tokens integer NOT NULL DEFAULT 0,
  usage_estimated boolean NOT NULL DEFAULT false,
  source_ids jsonb NOT NULL DEFAULT '[]',
  details jsonb NOT NULL DEFAULT '{"steps":[]}',
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz
);
-- The platform has one process; discovery consumes a single background slot.
CREATE UNIQUE INDEX IF NOT EXISTS research_one_running ON research_runs((true)) WHERE status='running';
CREATE INDEX IF NOT EXISTS research_runs_history ON research_runs(task_id,started_at DESC,id DESC);

-- User-authored processing tasks. Graph and execution share the same definition.
CREATE TABLE IF NOT EXISTS processing_tasks (
  id uuid PRIMARY KEY,
  revision integer NOT NULL DEFAULT 1,
  definition jsonb NOT NULL,
  next_run_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS processing_runs (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES processing_tasks(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  definition jsonb NOT NULL,
  request_id uuid NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('manual','schedule','collection','table','retry','source_failure')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','cancelled','interrupted')),
  input jsonb NOT NULL,
  steps jsonb NOT NULL,
  error_code text,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  UNIQUE(task_id,request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS processing_runs_active ON processing_runs(task_id) WHERE status='running';
ALTER TABLE item_translations ADD COLUMN IF NOT EXISTS task_run_id uuid REFERENCES processing_runs(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS item_translations_task_run ON item_translations(task_run_id) WHERE task_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS processing_runs_history ON processing_runs(task_id,started_at DESC);
-- Automatic admission and the workbench must find the latest automatic
-- attempt without scanning an arbitrarily long history of manual runs.
CREATE INDEX IF NOT EXISTS automatic_runs_by_task
  ON processing_runs(task_id,started_at DESC,id DESC) WHERE trigger <> 'manual';
CREATE TABLE IF NOT EXISTS processing_results (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES processing_tasks(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES processing_runs(id) ON DELETE CASCADE,
  node_id text NOT NULL,
  key text NOT NULL,
  title text NOT NULL,
  content jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(run_id,node_id,key)
);
CREATE INDEX IF NOT EXISTS processing_results_task ON processing_results(task_id);
CREATE TABLE IF NOT EXISTS task_mcp_connections (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  url text NOT NULL,
  token text
);

-- Transactional change order: unlike a sequence, this row lock cannot publish a
-- later committed change ahead of an earlier, still uncommitted transaction.
CREATE TABLE IF NOT EXISTS collection_change_clock (
  id integer PRIMARY KEY CHECK (id=1), value bigint NOT NULL DEFAULT 0
);
INSERT INTO collection_change_clock(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS collection_changes (
  sequence bigint PRIMARY KEY,
  item_id uuid NOT NULL REFERENCES collected_items(id) ON DELETE CASCADE,
  source_id uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  content_hash text NOT NULL,
  content_kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE collection_changes ADD COLUMN IF NOT EXISTS is_new boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS collection_changes_new_items ON collection_changes (sequence) WHERE is_new;
CREATE OR REPLACE FUNCTION record_collection_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE change_sequence bigint;
BEGIN
  IF current_setting('omniweaver.historical_import', true) = 'on' THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    IF NEW.content_hash IS NOT DISTINCT FROM OLD.content_hash
       AND NEW.content_kind IS NOT DISTINCT FROM OLD.content_kind THEN RETURN NEW; END IF;
  END IF;
  UPDATE collection_change_clock SET value=value+1 WHERE id=1 RETURNING value INTO change_sequence;
  INSERT INTO collection_changes(sequence,item_id,source_id,content_hash,content_kind,is_new)
    VALUES(change_sequence,NEW.id,NEW.source_id,NEW.content_hash,
      COALESCE(NEW.content_kind,(SELECT content_kind FROM sources WHERE id=NEW.source_id),'document'),
      TG_OP = 'INSERT');
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS collected_item_change ON collected_items;
CREATE TRIGGER collected_item_change AFTER INSERT OR UPDATE ON collected_items
  FOR EACH ROW EXECUTE FUNCTION record_collection_change();

ALTER TABLE processing_tasks ADD COLUMN IF NOT EXISTS failure_since timestamptz NOT NULL DEFAULT clock_timestamp();
CREATE INDEX IF NOT EXISTS failed_source_events ON collection_runs(finished_at,id) WHERE status='failed';
ALTER TABLE processing_tasks ADD COLUMN IF NOT EXISTS collection_cursor bigint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS collection_priority_receipts (
  task_id uuid NOT NULL REFERENCES processing_tasks(id) ON DELETE CASCADE,
  sequence bigint NOT NULL REFERENCES collection_changes(sequence) ON DELETE CASCADE,
  PRIMARY KEY(task_id, sequence)
);
CREATE INDEX IF NOT EXISTS collection_changes_source_sequence ON collection_changes(source_id, sequence);
CREATE INDEX IF NOT EXISTS collection_changes_by_item ON collection_changes(item_id);
CREATE INDEX IF NOT EXISTS collection_priority_receipts_by_sequence ON collection_priority_receipts(sequence);
ALTER TABLE processing_tasks DROP COLUMN IF EXISTS collection_blocked;
ALTER TABLE processing_runs ADD COLUMN IF NOT EXISTS collection_event jsonb;
ALTER TABLE processing_runs DROP CONSTRAINT IF EXISTS processing_runs_trigger_check;
ALTER TABLE processing_runs ADD CONSTRAINT processing_runs_trigger_check CHECK (trigger IN ('manual','schedule','collection','table','retry','source_failure'));

-- Durable, task-owned data is independent of per-run results. Business schemas,
-- normalization, deduplication and annotations remain in database task code.
CREATE TABLE IF NOT EXISTS processing_data (
  task_id uuid NOT NULL REFERENCES processing_tasks(id) ON DELETE CASCADE,
  dataset text NOT NULL, key text NOT NULL, title text NOT NULL,
  value jsonb NOT NULL, search_text text NOT NULL DEFAULT '',
  run_id uuid NOT NULL REFERENCES processing_runs(id) ON DELETE CASCADE,
  node_id text NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(task_id,dataset,key)
);
CREATE INDEX IF NOT EXISTS processing_data_run ON processing_data(run_id);
CREATE INDEX IF NOT EXISTS processing_data_search ON processing_data USING gin(to_tsvector('simple',search_text));
-- Recent bounded reads must not fetch and sort every dataset value first.
CREATE INDEX IF NOT EXISTS processing_data_recent ON processing_data(task_id,updated_at DESC,dataset,key);
CREATE INDEX IF NOT EXISTS processing_data_dataset_recent ON processing_data(task_id,dataset,updated_at DESC,key);

-- User-declared logical tables are independent of task lifetime. No guest SQL/DDL.
CREATE TABLE IF NOT EXISTS data_tables (
  id text PRIMARY KEY, revision integer NOT NULL DEFAULT 1, definition jsonb NOT NULL
);
-- One guard per currently deleted name. Re-creation consumes the guard.
-- Neither prior definitions nor rows are retained.
CREATE TABLE IF NOT EXISTS data_table_revision_floors (
  id text PRIMARY KEY, revision integer NOT NULL, data_revision bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS topics (
  id uuid PRIMARY KEY,
  revision integer NOT NULL DEFAULT 1,
  name text NOT NULL,
  objective text NOT NULL DEFAULT '',
  research_task_id uuid REFERENCES research_tasks(id),
  views jsonb NOT NULL DEFAULT '[]',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE topics ADD COLUMN IF NOT EXISTS page jsonb;
CREATE INDEX IF NOT EXISTS topics_research_task ON topics(research_task_id) WHERE research_task_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS topic_research_tasks (
  topic_id uuid NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  research_task_id uuid NOT NULL REFERENCES research_tasks(id),
  position integer NOT NULL,
  PRIMARY KEY(topic_id,research_task_id),
  UNIQUE(topic_id,position)
);
CREATE INDEX IF NOT EXISTS topic_research_tasks_research_task ON topic_research_tasks(research_task_id);
INSERT INTO topic_research_tasks(topic_id,research_task_id,position)
SELECT id,research_task_id,0 FROM topics WHERE research_task_id IS NOT NULL
ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS topic_tasks (
  topic_id uuid NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  task_id uuid PRIMARY KEY REFERENCES processing_tasks(id),
  position integer NOT NULL
);
CREATE INDEX IF NOT EXISTS topic_tasks_order ON topic_tasks(topic_id,position);
CREATE TABLE IF NOT EXISTS data_change_clock (id integer PRIMARY KEY CHECK(id=1), value bigint NOT NULL DEFAULT 0);
INSERT INTO data_change_clock(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS data_rows (
  table_id text NOT NULL REFERENCES data_tables(id), key text NOT NULL, value jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(table_id,key)
);
CREATE INDEX IF NOT EXISTS data_rows_value ON data_rows USING gin(value);
CREATE INDEX IF NOT EXISTS data_rows_recent ON data_rows(table_id,updated_at DESC,key);
CREATE TABLE IF NOT EXISTS data_changes (
  sequence bigint PRIMARY KEY, table_id text NOT NULL REFERENCES data_tables(id), key text NOT NULL,
  operation text NOT NULL CHECK(operation IN ('put','delete')), value jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS data_changes_table_sequence ON data_changes(table_id,sequence);
CREATE TABLE IF NOT EXISTS table_priority_receipts (
  task_id uuid NOT NULL REFERENCES processing_tasks(id) ON DELETE CASCADE,
  sequence bigint NOT NULL REFERENCES data_changes(sequence) ON DELETE CASCADE,
  PRIMARY KEY(task_id,sequence)
);
CREATE INDEX IF NOT EXISTS table_priority_receipts_by_sequence ON table_priority_receipts(sequence);
ALTER TABLE data_tables ADD COLUMN IF NOT EXISTS data_revision bigint NOT NULL DEFAULT 0;
UPDATE data_tables t SET data_revision=coalesce((SELECT max(version) FROM data_rows r WHERE r.table_id=t.id),0)
WHERE t.data_revision=0;
CREATE OR REPLACE FUNCTION record_data_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE seq bigint;
BEGIN
  IF TG_OP='UPDATE' AND NEW.value IS NOT DISTINCT FROM OLD.value THEN RETURN NEW; END IF;
  UPDATE data_change_clock SET value=value+1 WHERE id=1 RETURNING value INTO seq;
  IF TG_OP='DELETE' THEN
    UPDATE data_tables SET data_revision=seq WHERE id=OLD.table_id;
    INSERT INTO data_changes(sequence,table_id,key,operation,value) VALUES(seq,OLD.table_id,OLD.key,'delete',OLD.value);
    RETURN OLD;
  END IF;
  UPDATE data_tables SET data_revision=seq WHERE id=NEW.table_id;
  INSERT INTO data_changes(sequence,table_id,key,operation,value) VALUES(seq,NEW.table_id,NEW.key,'put',NEW.value);
  UPDATE data_rows SET version=seq WHERE table_id=NEW.table_id AND key=NEW.key;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS data_row_change ON data_rows;
CREATE TRIGGER data_row_change AFTER INSERT OR UPDATE OR DELETE ON data_rows FOR EACH ROW EXECUTE FUNCTION record_data_change();
ALTER TABLE processing_tasks ADD COLUMN IF NOT EXISTS table_cursor bigint NOT NULL DEFAULT 0;
ALTER TABLE processing_tasks DROP COLUMN IF EXISTS table_blocked;
ALTER TABLE processing_runs ADD COLUMN IF NOT EXISTS table_event jsonb;
ALTER TABLE processing_runs ADD COLUMN IF NOT EXISTS schedule_event jsonb;
ALTER TABLE processing_runs ADD COLUMN IF NOT EXISTS retry_of_run_id uuid;
ALTER TABLE processing_runs ADD COLUMN IF NOT EXISTS retry_attempt integer NOT NULL DEFAULT 0;
ALTER TABLE processing_runs ADD COLUMN IF NOT EXISTS retry_at timestamptz;
CREATE INDEX IF NOT EXISTS processing_runs_retry_due ON processing_runs(task_id,retry_at) WHERE retry_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS processing_runs_automatic_retry_parent ON processing_runs(retry_of_run_id) WHERE trigger='retry';
-- Retain pending attempts while moving only the former default deadlines.
UPDATE processing_runs SET retry_at=finished_at + CASE WHEN retry_attempt=0 THEN interval '5 minutes' ELSE interval '25 minutes' END
  WHERE NOT (definition ? 'retryMinutes') AND retry_at IS NOT NULL AND retry_attempt<2 AND retry_at=finished_at + CASE WHEN retry_attempt=0 THEN interval '1 minute' ELSE interval '5 minutes' END;

-- One failure policy: every automatic batch is claimed with its durable run.
-- Historical snapshots remain unchanged; only obsolete current options are removed.
UPDATE processing_tasks SET definition=(definition - 'resumeInterrupted') #- '{onCollection,acknowledge}',
  revision=revision+1,updated_at=clock_timestamp()
  WHERE definition ? 'resumeInterrupted' OR definition->'onCollection' ? 'acknowledge';
ALTER TABLE processing_runs ADD COLUMN IF NOT EXISTS item_failures integer NOT NULL DEFAULT 0;

-- Maintenance evidence is reviewed before it becomes shared guidance.
CREATE TABLE IF NOT EXISTS platform_feedback (
  id uuid PRIMARY KEY, revision integer NOT NULL DEFAULT 1, definition jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS platform_feedback_status ON platform_feedback((definition->>'status'),updated_at DESC);

-- A workflow may wait for an owner reply without keeping an execution/model alive.
CREATE TABLE IF NOT EXISTS task_questions (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES processing_tasks(id) ON DELETE CASCADE,
  question_key text NOT NULL,
  title text NOT NULL,
  question text NOT NULL,
  evidence text NOT NULL DEFAULT '',
  asset_ids jsonb NOT NULL DEFAULT '[]',
  context jsonb NOT NULL DEFAULT 'null',
  conversation_id uuid REFERENCES agent_conversations(id) ON DELETE SET NULL,
  answer_text text,
  answer_message_id text,
  answer_sequence integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(task_id,question_key)
);
CREATE INDEX IF NOT EXISTS task_questions_conversation ON task_questions(conversation_id);
CREATE INDEX IF NOT EXISTS task_questions_updated ON task_questions(task_id,updated_at DESC,id DESC);

-- Optional native vector execution for the generic logical-table search API.
DO $$
DECLARE existed boolean; projection_version text;
BEGIN
  IF EXISTS(SELECT 1 FROM pg_available_extensions WHERE name='vector') THEN
    EXECUTE 'CREATE EXTENSION IF NOT EXISTS vector';
    EXECUTE $function$
      CREATE OR REPLACE FUNCTION logical_row_embedding(value jsonb) RETURNS vector
      LANGUAGE plpgsql IMMUTABLE STRICT AS $body$
      DECLARE result vector; scale numeric; normalized real[];
      BEGIN
        IF jsonb_typeof(value)<>'array' OR jsonb_array_length(value)<1
           OR jsonb_array_length(value)>4096 THEN RETURN NULL; END IF;
        IF EXISTS(SELECT 1 FROM jsonb_array_elements(value) entry
          WHERE jsonb_typeof(entry)<>'number' OR CASE WHEN jsonb_typeof(entry)='number'
            THEN abs((entry #>> '{}')::numeric)>1000000 ELSE true END) THEN RETURN NULL; END IF;
        SELECT max(abs((entry #>> '{}')::numeric)) INTO scale
          FROM jsonb_array_elements(value) entry;
        IF scale=0 THEN RETURN NULL; END IF;
        -- A shared finite representation avoids float underflow in either backend.
        SELECT array_agg(CASE WHEN abs((entry #>> '{}')::numeric / scale)<1e-30
            THEN 0::real ELSE ((entry #>> '{}')::numeric / scale)::real END ORDER BY ordinality)
          INTO normalized FROM jsonb_array_elements(value) WITH ORDINALITY e(entry,ordinality);
        result := normalized::vector;
        IF vector_norm(result)=0 THEN RETURN NULL; END IF;
        RETURN result;
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR data_exception THEN
        RETURN NULL;
      END;
      $body$;
    $function$;
    SELECT col_description('data_rows'::regclass,attnum),true INTO projection_version,existed
      FROM pg_attribute WHERE attrelid='data_rows'::regclass AND attname='search_embedding' AND NOT attisdropped;
    EXECUTE 'ALTER TABLE data_rows ADD COLUMN IF NOT EXISTS search_embedding vector
      GENERATED ALWAYS AS (logical_row_embedding(value->''embedding'')) STORED';
    IF existed AND projection_version IS DISTINCT FROM 'logical-row-embedding-v2' THEN
      -- Recompute derived storage without changing business values or emitting row events.
      UPDATE data_rows SET value=value WHERE value ? 'embedding';
    END IF;
    EXECUTE 'COMMENT ON COLUMN data_rows.search_embedding IS ''logical-row-embedding-v2''';
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS data_rows_embedding_space
  ON data_rows(table_id,(value->>'embeddingSpace'))
  WHERE jsonb_typeof(value->'embedding')='array';
