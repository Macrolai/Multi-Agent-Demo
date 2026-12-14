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
  tenant_id TEXT NOT NULL DEFAULT 'default',
  bound_at TEXT NOT NULL,
  last_verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_folder_path ON project(folder_path);

CREATE TABLE IF NOT EXISTS conversation (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '新任务',
  project_id TEXT REFERENCES project(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_conversation_project ON conversation(project_id);
CREATE INDEX IF NOT EXISTS idx_conversation_updated ON conversation(updated_at DESC);

CREATE TABLE IF NOT EXISTS message (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  sender_type TEXT NOT NULL,
  sender_key TEXT,
  content_md TEXT NOT NULL DEFAULT '',
  thinking_md TEXT,
  reply_to_message_id TEXT,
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

CREATE TABLE IF NOT EXISTS message_context_ref_message (
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  ref_message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, ref_message_id)
);

CREATE TABLE IF NOT EXISTS run (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  trigger_type TEXT NOT NULL DEFAULT 'user',
  trigger_id TEXT,
  trigger_message_id TEXT,
  user_input TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'decompose',
  status TEXT NOT NULL DEFAULT 'queued',
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  artifact_write_status TEXT,
  plan_source TEXT,
  plan_error TEXT,
  error_message TEXT,
  orchestrator_id TEXT,
  orchestrator_lease_until TEXT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  plan_version INTEGER NOT NULL DEFAULT 1,
  trace_id TEXT,
  usage_recorded INTEGER NOT NULL DEFAULT 0,
  -- T4：完成门禁的人工验收状态。
  acceptance_status TEXT NOT NULL DEFAULT 'pending',
  -- T5：Run 级风险分级（任务风险聚合 + 跨租户等 Run 级信号）。
  risk_level TEXT NOT NULL DEFAULT 'low',
  risk_reasons_json TEXT NOT NULL DEFAULT '[]',
  risk_scored_at TEXT,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS run_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  agent_key TEXT,
  task_id TEXT,
  attempt_id TEXT,
  correlation_id TEXT,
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
  goal_md TEXT,
  rationale TEXT,
  instructions_md TEXT,
  acceptance_md TEXT,
  depends_on TEXT,
  purpose TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  plan_version INTEGER NOT NULL DEFAULT 1,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  -- T3：任务信封。预期产物、失败接管人与单次执行超时预算。
  expected_artifacts TEXT NOT NULL DEFAULT '[]',
  failure_takeover_key TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 600000,
  -- T4：任务完成门禁结果（pending / ready / blocked）。
  acceptance_status TEXT NOT NULL DEFAULT 'pending',
  -- T5：风险分级输入与持久化判定结果。
  external_side_effects INTEGER NOT NULL DEFAULT 0,
  sensitive_data INTEGER NOT NULL DEFAULT 0,
  token_budget INTEGER NOT NULL DEFAULT 0,
  risk_level TEXT NOT NULL DEFAULT 'low',
  risk_reasons_json TEXT NOT NULL DEFAULT '[]',
  risk_scored_at TEXT,
  error_class TEXT,
  error_message TEXT,
  -- T7：任务声明的能力与可选的真实测试命令（argv 数组，不经 shell）。
  required_capabilities TEXT NOT NULL DEFAULT '[]',
  test_command TEXT,
  test_args_json TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_order ON task(run_id, sort_order);

CREATE TABLE IF NOT EXISTS task_attempt (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  worker_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'leased',
  error_class TEXT,
  error_code TEXT,
  error_message TEXT,
  idempotency_key TEXT NOT NULL,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  lease_until TEXT,
  heartbeat_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_attempt_no ON task_attempt(task_id, attempt_no);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_attempt_idem ON task_attempt(idempotency_key);
-- 同一 Task 任意时刻最多一个有效（leased/running）Attempt。
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_attempt_active
  ON task_attempt(task_id) WHERE status IN ('leased', 'running');

CREATE TABLE IF NOT EXISTS task_checkpoint (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES task(id) ON DELETE CASCADE,
  attempt_id TEXT,
  kind TEXT NOT NULL,
  digest TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_checkpoint_run ON task_checkpoint(run_id, created_at);

CREATE TABLE IF NOT EXISTS side_effect_log (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES task(id) ON DELETE SET NULL,
  attempt_id TEXT,
  kind TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  target TEXT,
  status TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_side_effect_key ON side_effect_log(idempotency_key);

CREATE TABLE IF NOT EXISTS agent_message (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  from_agent TEXT,
  to_agent TEXT,
  from_task_id TEXT,
  to_task_id TEXT,
  kind TEXT NOT NULL DEFAULT 'event',
  correlation_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT,
  consumed_at TEXT,
  acknowledged_at TEXT,
  dead_lettered_at TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_message_correlation ON agent_message(correlation_id);
CREATE INDEX IF NOT EXISTS idx_agent_message_target ON agent_message(run_id, to_task_id, state);

CREATE TABLE IF NOT EXISTS agent_message_delivery (
  message_id TEXT NOT NULL REFERENCES agent_message(id) ON DELETE CASCADE,
  consumer_id TEXT NOT NULL,
  consumed_at TEXT NOT NULL,
  PRIMARY KEY (message_id, consumer_id)
);

-- 阶段 3：快照与事件归档（additive，可安全回滚删除）。
CREATE TABLE IF NOT EXISTS run_snapshot (
  run_id TEXT PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  tasks_json TEXT NOT NULL DEFAULT '[]',
  attempts_json TEXT NOT NULL DEFAULT '[]',
  messages_json TEXT NOT NULL DEFAULT '{}',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_event_archive (
  seq INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  agent_key TEXT,
  task_id TEXT,
  attempt_id TEXT,
  correlation_id TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL,
  archived_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_run_event_archive_run ON run_event_archive(run_id, seq);

-- 阶段 4：计划版本、审批/策略门禁、租户配额、补偿工作流（additive）。
CREATE TABLE IF NOT EXISTS run_plan (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'llm',
  title TEXT NOT NULL DEFAULT '',
  rationale TEXT,
  replaces_version INTEGER,
  tasks_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_run_plan_version ON run_plan(run_id, version);

CREATE TABLE IF NOT EXISTS run_decision (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES task(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'approval',
  status TEXT NOT NULL DEFAULT 'pending',
  question TEXT NOT NULL,
  risk TEXT,
  options_json TEXT NOT NULL DEFAULT '[]',
  payload_json TEXT NOT NULL DEFAULT '{}',
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  note TEXT,
  -- T5：审批状态机（pending → approved | rejected | expired | escalated）。
  risk_level TEXT,
  deadline_at TEXT,
  decided_basis TEXT,
  escalation_id TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_run_decision_pending
  ON run_decision(run_id, task_id, kind) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_run_decision_run ON run_decision(run_id, requested_at);

CREATE TABLE IF NOT EXISTS tenant (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  monthly_budget_usd REAL NOT NULL DEFAULT 10,
  max_concurrent_runs INTEGER NOT NULL DEFAULT 4,
  max_plan_tasks INTEGER NOT NULL DEFAULT 8,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant_usage (
  tenant_id TEXT NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  tasks INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, period)
);

CREATE TABLE IF NOT EXISTS compensation_action (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES task(id) ON DELETE SET NULL,
  attempt_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  idempotency_key TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error_message TEXT,
  -- T5：补偿状态机与重试预算（pending / running / succeeded / failed / unknown）。
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_attempt_at TEXT,
  lease_until TEXT,
  unknown_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_compensation_key ON compensation_action(idempotency_key);

-- T5：超时升级链（重试耗尽 → 失败接管人 → 人工决策 → 终态）。
-- 记录持久化，恢复扫描后仍能还原升级状态；同一任务最多一条未结升级。
CREATE TABLE IF NOT EXISTS run_escalation (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES task(id) ON DELETE CASCADE,
  attempt_id TEXT,
  stage TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  level INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL,
  error_class TEXT,
  error_code TEXT,
  takeover_key TEXT,
  decision_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  deadline_at TEXT,
  resolved_at TEXT,
  resolved_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_run_escalation_run ON run_escalation(run_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_escalation_pending
  ON run_escalation(task_id) WHERE status IN ('open', 'waiting_input');

-- T2：每个 Task/Attempt 的隔离执行工作区（additive，可安全回滚删除）。
-- 记录基线提交、负责人、创建时间与生命周期；工作区目录按 Attempt 唯一。
CREATE TABLE IF NOT EXISTS task_workspace (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  attempt_id TEXT,
  owner TEXT NOT NULL,
  baseline_commit TEXT NOT NULL,
  root_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  diff_text TEXT,
  test_status TEXT NOT NULL DEFAULT 'not_run',
  test_command TEXT,
  test_exit_code INTEGER,
  test_output TEXT,
  review_decision TEXT NOT NULL DEFAULT 'pending',
  reviewer TEXT,
  review_note TEXT,
  discard_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  released_at TEXT
);

-- T4：统一证据账本（additive，可安全回滚删除）。
-- 每条证据只追加、不覆盖；content_digest 为 content 的 sha256，可在重启后校验。
CREATE TABLE IF NOT EXISTS evidence_record (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES task(id) ON DELETE CASCADE,
  attempt_id TEXT,
  kind TEXT NOT NULL,
  source_level TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT 'info',
  collector TEXT NOT NULL,
  command TEXT,
  exit_code INTEGER,
  summary TEXT,
  content TEXT,
  content_digest TEXT NOT NULL,
  uri TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  evidence_key TEXT,
  correlation_id TEXT,
  collected_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_evidence_key
  ON evidence_record(evidence_key) WHERE evidence_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_evidence_run ON evidence_record(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_evidence_task ON evidence_record(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_evidence_attempt ON evidence_record(attempt_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_workspace_path ON task_workspace(root_path);
CREATE INDEX IF NOT EXISTS idx_task_workspace_run ON task_workspace(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_workspace_attempt ON task_workspace(attempt_id);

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

CREATE TABLE IF NOT EXISTS run_context (
  run_id TEXT PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  source_message_id TEXT,
  source TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  budget_chars INTEGER NOT NULL,
  used_chars INTEGER NOT NULL,
  truncated INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  sections_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS message_context_snapshot (
  message_id TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1,
  budget_chars INTEGER NOT NULL,
  used_chars INTEGER NOT NULL,
  truncated INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  sections_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'send',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_summary (
  conversation_id TEXT PRIMARY KEY REFERENCES conversation(id) ON DELETE CASCADE,
  through_message_id TEXT NOT NULL,
  through_rowid INTEGER NOT NULL,
  summary_md TEXT NOT NULL,
  source_count INTEGER NOT NULL,
  estimated_chars INTEGER NOT NULL,
  model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifact (
  id TEXT PRIMARY KEY,
  -- 项目产出必须归属项目并落到本地目录；普通会话没有项目，project_id 为空，仅由服务端持久化。
  project_id TEXT REFERENCES project(id) ON DELETE CASCADE,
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
-- 普通会话产出没有项目归属，按服务端路径保证幂等覆盖。
CREATE UNIQUE INDEX IF NOT EXISTS idx_artifact_cloud_path ON artifact(relative_path) WHERE project_id IS NULL;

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

CREATE TABLE IF NOT EXISTS app_setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- T7：Run 启动时冻结的策略快照（只追加，运行期配置变化不扩大权限）。
CREATE TABLE IF NOT EXISTS run_policy_snapshot (
  run_id TEXT PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  preset TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- T7：一次性、短期、参数绑定的审批令牌。
CREATE TABLE IF NOT EXISTS approval_grant (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_id TEXT,
  capability TEXT NOT NULL,
  target TEXT NOT NULL,
  arg_digest TEXT NOT NULL,
  policy_digest TEXT NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_approval_grant_run ON approval_grant(run_id, expires_at);
`;

export const AGENT_PROFILES = [
  { key: "macro", name: "Macro", role: "拆解与协调", color: "#425ce1", sortOrder: 0 },
  { key: "mark", name: "Mark", role: "产品与需求", color: "#8a5cf6", sortOrder: 1 },
  { key: "michael", name: "Michael", role: "架构与技术方案", color: "#0e8a8a", sortOrder: 2 },
  { key: "martin", name: "Martin", role: "实现与交付", color: "#c26a1f", sortOrder: 3 },
  { key: "max", name: "Max", role: "测试与质量", color: "#2f7d4f", sortOrder: 4 },
] as const;
