import { randomUUID } from "node:crypto";
import type { AgentKey } from "@/lib/agents";
import { WORKER_ORDER, AGENTS } from "@/lib/agents";
import { createConversation } from "@/lib/conversations";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { allowedRootsFromEnv, verifyProjectFolder } from "@/lib/folders";
import { folderStatusLabel } from "@/lib/folder-status";
import { createRun, executeRun } from "@/lib/runs";
import { RunQuotaExceededError } from "@/lib/tenants";

export type ScheduleFrequency = "hourly" | "daily" | "weekly" | "cron";
export type ScheduleMode = "direct" | "decompose";

export interface ScheduleView {
  id: string;
  name: string;
  mode: ScheduleMode;
  targetAgentKey: string | null;
  inputText: string;
  projectId: string | null;
  projectName: string | null;
  frequency: ScheduleFrequency;
  atTime: string | null;
  cronExpr: string | null;
  enabled: boolean;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleRunView {
  id: string;
  scheduleId: string;
  scheduledAt: string;
  status: string;
  runId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

interface ScheduleRow {
  id: string;
  name: string;
  mode: ScheduleMode;
  target_agent_key: string | null;
  input_text: string;
  project_id: string | null;
  project_name?: string | null;
  frequency: ScheduleFrequency;
  at_time: string | null;
  cron_expr: string | null;
  enabled: number;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ScheduleRunRow {
  id: string;
  schedule_id: string;
  scheduled_at: string;
  status: string;
  run_id: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
}

function toSchedule(row: ScheduleRow): ScheduleView {
  return {
    id: row.id,
    name: row.name,
    mode: row.mode,
    targetAgentKey: row.target_agent_key,
    inputText: row.input_text,
    projectId: row.project_id,
    projectName: row.project_name ?? null,
    frequency: row.frequency,
    atTime: row.at_time,
    cronExpr: row.cron_expr,
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toScheduleRun(row: ScheduleRunRow): ScheduleRunView {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    scheduledAt: row.scheduled_at,
    status: row.status,
    runId: row.run_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

const SCHEDULE_SELECT = `
  SELECT s.*, p.name AS project_name
  FROM schedule s LEFT JOIN project p ON p.id = s.project_id
`;

export function listSchedules(db: DB): ScheduleView[] {
  const rows = db
    .prepare(`${SCHEDULE_SELECT} ORDER BY s.created_at DESC`)
    .all() as ScheduleRow[];
  return rows.map(toSchedule);
}

export function getSchedule(db: DB, id: string): ScheduleView | null {
  const row = db.prepare(`${SCHEDULE_SELECT} WHERE s.id = ?`).get(id) as ScheduleRow | undefined;
  return row ? toSchedule(row) : null;
}

export function listScheduleRuns(db: DB, scheduleId: string, limit = 20): ScheduleRunView[] {
  const rows = db
    .prepare("SELECT * FROM schedule_run WHERE schedule_id = ? ORDER BY scheduled_at DESC LIMIT ?")
    .all(scheduleId, limit) as ScheduleRunRow[];
  return rows.map(toScheduleRun);
}

function parseTime(value: string): { hour: number; minute: number } | null {
  const match = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/** Compute the next local-time trigger for hourly/daily/weekly; cron is not auto-scheduled. */
export function computeNextRun(
  frequency: ScheduleFrequency,
  atTime: string | null,
  from: Date = new Date(),
): string | null {
  if (frequency === "cron") return null;
  if (frequency === "hourly") {
    const minute = Number(atTime ?? "0");
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    const next = new Date(from);
    next.setSeconds(0, 0);
    next.setMinutes(minute);
    if (next.getTime() <= from.getTime()) next.setHours(next.getHours() + 1);
    return next.toISOString();
  }
  // weekly: atTime = "<dow>,<HH:mm>"
  if (frequency === "weekly") {
    const weekly = (atTime ?? "").match(/^(\d),(\d{1,2}:\d{2})$/);
    if (!weekly) return null;
    const day = Number(weekly[1]);
    const time = parseTime(weekly[2]);
    if (!time || day < 0 || day > 6) return null;
    const next = new Date(from);
    next.setSeconds(0, 0);
    next.setHours(time.hour, time.minute, 0, 0);
    const delta = (day - next.getDay() + 7) % 7;
    next.setDate(next.getDate() + delta);
    if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 7);
    return next.toISOString();
  }

  const parsed = parseTime(atTime ?? "");
  if (!parsed) return null;
  if (frequency !== "daily") return null;
  const next = new Date(from);
  next.setSeconds(0, 0);
  next.setHours(parsed.hour, parsed.minute, 0, 0);
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1);
  return next.toISOString();
}

export type ScheduleError = { code: string; message: string; status: number };

function validateScheduleInput(
  db: DB,
  input: Record<string, unknown>,
  options: { partial?: boolean; current?: ScheduleView } = {},
): {
    ok: true;
    value: {
      name: string;
      mode: ScheduleMode;
      inputText: string;
      frequency: ScheduleFrequency;
      atTime: string | null;
      projectId: string | null;
      targetAgentKey: string | null;
      cronExpr: string | null;
    };
  } | { ok: false; error: ScheduleError } {
  const current = options.current;
  const partial = options.partial ?? false;
  const name = input.name === undefined ? current?.name : String(input.name).trim();
  const mode = (input.mode === undefined ? current?.mode ?? "direct" : input.mode) as ScheduleMode;
  const inputText = input.input_text === undefined ? current?.inputText : String(input.input_text).trim();
  const frequency = (input.frequency === undefined
    ? current?.frequency ?? "daily"
    : input.frequency) as ScheduleFrequency;
  const atTime =
    input.at === undefined
      ? current?.atTime ?? null
      : input.at === null
        ? null
        : String(input.at).trim();
  const projectId =
    input.project_id === undefined
      ? current?.projectId ?? null
      : input.project_id === null || input.project_id === ""
        ? null
        : String(input.project_id);
  const targetAgentKey =
    input.target_agent_key === undefined
      ? current?.targetAgentKey ?? null
      : input.target_agent_key === null
        ? null
        : String(input.target_agent_key);

  if (!name || name.length > 40) {
    return { ok: false, error: { code: "invalid_name", message: "名称需为 1–40 个字符", status: 400 } };
  }
  if (mode !== "direct" && mode !== "decompose") {
    return { ok: false, error: { code: "invalid_mode", message: "执行模式不正确", status: 400 } };
  }
  if (current && input.mode !== undefined && input.mode !== current.mode) {
    return { ok: false, error: { code: "invalid_mode", message: "执行模式创建后不可切换", status: 400 } };
  }
  if (!inputText || inputText.length > 2000) {
    return { ok: false, error: { code: "invalid_input_text", message: "输入内容需为 1–2000 个字符", status: 400 } };
  }
  if (!["hourly", "daily", "weekly", "cron"].includes(frequency)) {
    return { ok: false, error: { code: "invalid_frequency", message: "触发频率不正确", status: 400 } };
  }
  if (mode === "direct") {
    if (!targetAgentKey || !WORKER_ORDER.includes(targetAgentKey as Exclude<AgentKey, "macro">)) {
      return { ok: false, error: { code: "invalid_target_agent", message: "请选择直接执行的角色", status: 400 } };
    }
  } else if (targetAgentKey) {
    return { ok: false, error: { code: "invalid_target_agent", message: "Macro 拆解模式不能指定角色", status: 400 } };
  }
  if (frequency !== "cron" && computeNextRun(frequency, atTime, new Date()) === null) {
    return { ok: false, error: { code: "invalid_time", message: "触发时间格式不正确", status: 400 } };
  }
  if (projectId) {
    const project = db.prepare("SELECT id FROM project WHERE id = ?").get(projectId);
    if (!project) {
      return { ok: false, error: { code: "project_not_found", message: "项目不存在", status: 404 } };
    }
    const status = verifyProjectFolder(
      db.prepare("SELECT folder_path, folder_marker_id FROM project WHERE id = ?").get(projectId) as {
        folder_path: string;
        folder_marker_id: string;
      },
      allowedRootsFromEnv(),
    );
    if (status !== "ok") {
      return {
        ok: false,
        error: {
          code: "folder_unavailable",
          message: `项目文件夹不可用：${folderStatusLabel(status)}`,
          status: 409,
        },
      };
    }
  }
  if (partial && Object.keys(input).length === 0) {
    return { ok: false, error: { code: "invalid_body", message: "没有可更新的字段", status: 400 } };
  }

  return {
    ok: true,
    value: {
      name,
      mode,
      inputText,
      frequency,
      atTime,
      projectId,
      targetAgentKey,
      cronExpr: frequency === "cron" ? (input.cron_expr as string | null | undefined) ?? current?.cronExpr ?? null : null,
    },
  };
}

export type CreateScheduleResult =
  | { ok: true; schedule: ScheduleView }
  | { ok: false; error: ScheduleError };

export function createSchedule(db: DB, input: Record<string, unknown>): CreateScheduleResult {
  const validated = validateScheduleInput(db, input);
  if (!validated.ok) return { ok: false, error: validated.error };
  const value = validated.value;
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const now = nowIso();
  const id = `sch_${randomUUID()}`;
  const nextRunAt = enabled ? computeNextRun(value.frequency, value.atTime, new Date()) : null;
  db.prepare(
    `INSERT INTO schedule
      (id, name, mode, target_agent_key, input_text, project_id, frequency, at_time,
       cron_expr, enabled, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    value.name,
    value.mode,
    value.targetAgentKey,
    value.inputText,
    value.projectId,
    value.frequency,
    value.atTime,
    value.cronExpr,
    enabled ? 1 : 0,
    nextRunAt,
    now,
    now,
  );
  return { ok: true, schedule: getSchedule(db, id)! };
}

export type UpdateScheduleResult =
  | { ok: true; schedule: ScheduleView }
  | { ok: false; error: ScheduleError };

export function updateSchedule(
  db: DB,
  id: string,
  input: Record<string, unknown>,
): UpdateScheduleResult {
  const current = getSchedule(db, id);
  if (!current) {
    return { ok: false, error: { code: "schedule_not_found", message: "定时任务不存在", status: 404 } };
  }
  const validated = validateScheduleInput(db, input, { partial: true, current });
  if (!validated.ok) return { ok: false, error: validated.error };
  const value = validated.value;
  const enabled = input.enabled === undefined ? current.enabled : Boolean(input.enabled);
  const nextRunAt =
    enabled && value.frequency !== "cron"
      ? computeNextRun(value.frequency, value.atTime, new Date())
      : null;
  db.prepare(
    `UPDATE schedule SET name = ?, target_agent_key = ?, input_text = ?, project_id = ?,
      frequency = ?, at_time = ?, cron_expr = ?, enabled = ?, next_run_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    value.name,
    value.targetAgentKey,
    value.inputText,
    value.projectId,
    value.frequency,
    value.atTime,
    value.cronExpr,
    enabled ? 1 : 0,
    nextRunAt,
    nowIso(),
    id,
  );
  return { ok: true, schedule: getSchedule(db, id)! };
}

export function deleteSchedule(db: DB, id: string): boolean {
  return db.prepare("DELETE FROM schedule WHERE id = ?").run(id).changes > 0;
}

export interface RunScheduleResult {
  schedule: ScheduleView;
  status: "succeeded" | "failed" | "skipped";
  runId: string | null;
  conversationId: string | null;
  errorCode: string | null;
}

/** Trigger a schedule now (or from the scheduler). Folder failures never create a Run. */
export async function runSchedule(
  db: DB,
  id: string,
  options: { chunkDelayMs?: number; scheduledAt?: string } = {},
): Promise<RunScheduleResult | null> {
  const schedule = getSchedule(db, id);
  if (!schedule) return null;
  const scheduledAt = options.scheduledAt ?? nowIso();
  const scheduleRunId = `srun_${randomUUID()}`;

  db.prepare(
    `INSERT INTO schedule_run (id, schedule_id, scheduled_at, status, run_id, error_code, error_message,
       started_at, finished_at)
     VALUES (?, ?, ?, 'running', NULL, NULL, NULL, ?, NULL)`,
  ).run(scheduleRunId, id, scheduledAt, nowIso());

  function finish(
    status: "succeeded" | "failed" | "skipped",
    runId: string | null,
    conversationId: string | null,
    errorCode: string | null,
    errorMessage: string | null,
  ): RunScheduleResult {
    db.prepare(
      `UPDATE schedule_run SET status = ?, run_id = ?, error_code = ?, error_message = ?,
         finished_at = ? WHERE id = ?`,
    ).run(status, runId, errorCode, errorMessage, nowIso(), scheduleRunId);
    const next = schedule!.enabled
      ? computeNextRun(schedule!.frequency, schedule!.atTime, new Date())
      : null;
    db.prepare("UPDATE schedule SET next_run_at = ?, updated_at = ? WHERE id = ?").run(
      next,
      nowIso(),
      id,
    );
    return { schedule: getSchedule(db, id)!, status, runId, conversationId, errorCode };
  }

  if (schedule.projectId) {
    const status = verifyProjectFolder(
      db.prepare("SELECT folder_path, folder_marker_id FROM project WHERE id = ?").get(schedule.projectId) as {
        folder_path: string;
        folder_marker_id: string;
      },
      allowedRootsFromEnv(),
    );
    db.prepare("UPDATE project SET folder_status = ?, last_verified_at = ? WHERE id = ?").run(
      status,
      nowIso(),
      schedule.projectId,
    );
    if (status !== "ok") {
      return finish("failed", null, null, "folder_unavailable", `项目文件夹不可用：${folderStatusLabel(status)}`);
    }
  }

  const conversation = createConversation(db, {
    project_id: schedule.projectId,
    title: schedule.name,
  });
  if (!conversation.ok) {
    return finish("failed", null, null, conversation.code, conversation.message);
  }

  let run;
  try {
    run = createRun(db, conversation.conversation.id, schedule.inputText, {
      triggerType: "schedule",
      triggerId: schedule.id,
      mode: schedule.mode,
    });
  } catch (error) {
    // T2：定时任务与正常发送使用同一配额/预算检查；超限时不留下空会话。
    if (error instanceof RunQuotaExceededError) {
      db.prepare("DELETE FROM conversation WHERE id = ?").run(conversation.conversation.id);
      return finish("failed", null, null, error.code, error.message);
    }
    throw error;
  }

  let status: "succeeded" | "failed" = "succeeded";
  let errorMessage: string | null = null;
  try {
    const result = await executeRun(db, run.id, {
      chunkDelayMs: options.chunkDelayMs ?? 0,
      directAgent: schedule.mode === "direct" ? (schedule.targetAgentKey as Exclude<AgentKey, "macro">) : undefined,
    });
    if (result.status !== "done") {
      status = "failed";
      errorMessage = result.errorMessage ?? result.status;
    }
  } catch (error) {
    status = "failed";
    errorMessage = error instanceof Error ? error.message : "execution failed";
  }

  return finish(status, run.id, conversation.conversation.id, null, errorMessage);
}

/** Due schedules, claimed once by moving next_run_at forward before execution. */
export function dueSchedules(db: DB, now: Date = new Date()): ScheduleView[] {
  const nowIsoValue = now.toISOString();
  const rows = db
    .prepare(
      `${SCHEDULE_SELECT} WHERE s.enabled = 1 AND s.next_run_at IS NOT NULL AND s.next_run_at <= ?
       ORDER BY s.next_run_at ASC`,
    )
    .all(nowIsoValue) as ScheduleRow[];
  const claimed: ScheduleView[] = [];
  for (const row of rows) {
    const schedule = toSchedule(row);
    const next = computeNextRun(schedule.frequency, schedule.atTime, now);
    db.prepare("UPDATE schedule SET next_run_at = ?, updated_at = ? WHERE id = ?").run(
      next,
      nowIso(),
      schedule.id,
    );
    claimed.push({ ...schedule, nextRunAt: next });
  }
  return claimed;
}

export function agentLabel(key: string | null): string {
  return key && key in AGENTS ? AGENTS[key as AgentKey].name : "Macro";
}
