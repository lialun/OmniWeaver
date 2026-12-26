-- OmniWeaver Microkernel Base Schema
-- Platform metadata stays in public; all app-owned business tables live in app_data as native PostgreSQL tables.

CREATE SCHEMA IF NOT EXISTS app_data;
CREATE SCHEMA IF NOT EXISTS extensions;

CREATE TABLE IF NOT EXISTS app_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS mcp_clients (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  token_prefix text NOT NULL DEFAULT '',
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS platform_secrets (
  key text PRIMARY KEY,
  ciphertext text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS platform_apps (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  version text NOT NULL DEFAULT '1.0.0',
  origin text NOT NULL DEFAULT 'local' CHECK (origin IN ('builtin', 'local', 'store')),
  protected boolean NOT NULL DEFAULT false,
  auto_installed boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1,
  files jsonb NOT NULL DEFAULT '{}',
  installed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO platform_apps (id, name, description, version, origin, protected, auto_installed)
VALUES
  ('workspace', '自定义应用', '存放您在平台中自行创建的业务能力、配置记录与数据表', '1.0.0', 'builtin', true, false)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS platform_app_revisions (
  app_id text NOT NULL REFERENCES platform_apps(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  version text NOT NULL DEFAULT '1.0.0',
  kind text NOT NULL DEFAULT 'snapshot' CHECK (kind IN ('package_base', 'pre_upgrade', 'snapshot')),
  bundle jsonb NOT NULL,
  actor text NOT NULL DEFAULT 'system',
  summary text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (app_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_platform_app_revisions_kind
  ON platform_app_revisions (app_id, kind, revision DESC);

CREATE TABLE IF NOT EXISTS platform_records (
  id text PRIMARY KEY,
  host_app text NOT NULL REFERENCES platform_apps(id) ON DELETE CASCADE,
  record_type text NOT NULL,
  table_name text NOT NULL,
  record_key text NOT NULL,
  title text NOT NULL DEFAULT '',
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (host_app, record_type, record_key)
);

CREATE INDEX IF NOT EXISTS idx_platform_records_host_type
  ON platform_records (host_app, record_type);

CREATE TABLE IF NOT EXISTS platform_record_revisions (
  record_id text NOT NULL REFERENCES platform_records(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  snapshot jsonb NOT NULL,
  actor text NOT NULL DEFAULT 'system',
  summary text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (record_id, revision)
);

CREATE TABLE IF NOT EXISTS platform_edges (
  from_kind text NOT NULL CHECK (from_kind IN ('app', 'record')),
  from_id text NOT NULL,
  to_kind text NOT NULL CHECK (to_kind IN ('app', 'record', 'table')),
  to_id text NOT NULL,
  via text NOT NULL DEFAULT '',
  origin text NOT NULL DEFAULT 'computed' CHECK (origin IN ('computed', 'package', 'local')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (from_kind, from_id, to_kind, to_id)
);

CREATE INDEX IF NOT EXISTS idx_platform_edges_to
  ON platform_edges (to_kind, to_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_platform_edges_table_single_owner
  ON platform_edges (to_id)
  WHERE to_kind = 'table';

CREATE TABLE IF NOT EXISTS platform_audit (
  id text PRIMARY KEY,
  actor text NOT NULL,
  action text NOT NULL,
  target_kind text NOT NULL,
  target_id text NOT NULL,
  summary text NOT NULL DEFAULT '',
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_platform_audit_created_at
  ON platform_audit (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_platform_audit_target
  ON platform_audit (target_kind, target_id, created_at DESC);
