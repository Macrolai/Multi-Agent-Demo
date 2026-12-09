/**
 * SQLite schema for the Atoms demo. Mirrors plan §10; tables not yet used by
 * the D1 slice are created up front so later stages only add behavior.
 */
export const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agent_profile (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  color TEXT NOT NULL,
  system_prompt TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT,
  folder_path TEXT NOT NULL,
  folder_name TEXT NOT NULL,
  folder_marker_id TEXT NOT NULL,
  folder_status TEXT NOT NULL DEFAULT 'ok',
  bound_at TEXT NOT NULL,
  last_verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_folder_path ON project(folder_path);

CREATE TABLE IF NOT EXISTS conversation (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '新任务',
  project_id TEXT REFERENCES project(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversation_project ON conversation(project_id);
CREATE INDEX IF NOT EXISTS idx_conversation_updated ON conversation(updated_at DESC);

CREATE TABLE IF NOT EXISTS message (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  sender_type TEXT NOT NULL,
  sender_key TEXT,
  content_md TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_message_conversation ON message(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS attachment (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES project(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversation(id) ON DELETE SET NULL,
  message_id TEXT REFERENCES message(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  kind TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  content_text TEXT,
  status TEXT NOT NULL DEFAULT 'uploading',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS message_attachment (
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  attachment_id TEXT NOT NULL REFERENCES attachment(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, attachment_id)
);

CREATE TABLE IF NOT EXISTS message_context_ref (
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  ref_conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, ref_conversation_id)
);

CREATE TABLE IF NOT EXISTS run (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  trigger_type TEXT NOT NULL DEFAULT 'user',
  trigger_id TEXT,
  user_input TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'decompose',
  status TEXT NOT NULL DEFAULT 'queued',
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  artifact_write_status TEXT,
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS run_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  agent_key TEXT,
  task_id TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_run_event_order ON run_event(run_id, seq);

CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  assignee_key TEXT,
  status TEXT NOT NULL DEFAULT 'todo',
  output_md TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_order ON task(run_id, sort_order);

CREATE TABLE IF NOT EXISTS schedule (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL,
  target_agent_key TEXT,
  input_text TEXT NOT NULL DEFAULT '',
  project_id TEXT REFERENCES project(id) ON DELETE SET NULL,
  frequency TEXT NOT NULL,
  at_time TEXT,
  cron_expr TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_run (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedule(id) ON DELETE CASCADE,
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL,
  run_id TEXT REFERENCES run(id) ON DELETE SET NULL,
  error_code TEXT,
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_run_slot ON schedule_run(schedule_id, scheduled_at);

CREATE TABLE IF NOT EXISTS artifact (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversation(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES run(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES task(id) ON DELETE SET NULL,
  agent_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  content_md TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  last_error_message TEXT,
  written_at TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_artifact_path ON artifact(project_id, relative_path);

CREATE TABLE IF NOT EXISTS file_write_log (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  duration_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS folder_check_log (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  result TEXT NOT NULL,
  duration_ms INTEGER,
  checked_at TEXT NOT NULL
);
`;

export const AGENT_PROFILES = [
  { key: "macro", name: "Macro", role: "拆解与协调", color: "#425ce1", sortOrder: 0 },
  { key: "mark", name: "Mark", role: "产品与需求", color: "#8a5cf6", sortOrder: 1 },
  { key: "michael", name: "Michael", role: "架构与技术方案", color: "#0e8a8a", sortOrder: 2 },
  { key: "martin", name: "Martin", role: "实现与交付", color: "#c26a1f", sortOrder: 3 },
  { key: "max", name: "Max", role: "测试与质量", color: "#2f7d4f", sortOrder: 4 },
] as const;
