import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentKey } from "@/lib/agents";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { allowedRootsFromEnv, verifyProjectFolder } from "@/lib/folders";
import { parseFileBlocks } from "@/lib/file-blocks";
import { appendEvent } from "@/lib/run-events";

export type ArtifactStatus = "pending" | "writing" | "written" | "failed" | "skipped";

/** Agent 通过 `file=` 块生成、随产物一并交付到项目目录的单个文件。 */
export interface ArtifactFileView {
  /** 与 Agent 声明一致的项目内相对路径。 */
  path: string;
  size: number;
  /** 与产物写入状态一致：written/skipped 视为已交付。 */
  status: "delivered" | "failed" | "pending";
}

export interface ArtifactView {
  id: string;
  /** 项目产出归属项目并落本地目录；普通会话产出为空，仅由服务端持久化。 */
  projectId: string | null;
  storage: "project" | "cloud";
  conversationId: string | null;
  runId: string | null;
  taskId: string | null;
  agentKey: string;
  seq: number;
  fileName: string;
  relativePath: string;
  contentMd: string;
  contentHash: string;
  size: number;
  status: ArtifactStatus;
  attempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  writtenAt: string | null;
  createdAt: string;
  /** 该产物中声明的全部生成文件，保证会话产出能看到每个交付文件。 */
  files: ArtifactFileView[];
}

interface ArtifactRow {
  id: string;
  project_id: string;
  conversation_id: string | null;
  run_id: string | null;
  task_id: string | null;
  agent_key: string;
  seq: number;
  file_name: string;
  relative_path: string;
  content_md: string;
  content_hash: string;
  size: number;
  status: ArtifactStatus;
  attempts: number;
  last_error_code: string | null;
  last_error_message: string | null;
  written_at: string | null;
  created_at: string;
}

const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const TRANSIENT_CODES = new Set(["EBUSY", "EAGAIN", "EMFILE", "ENFILE"]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function artifactFiles(contentMd: string, status: ArtifactStatus): ArtifactFileView[] {
  const fileStatus: ArtifactFileView["status"] =
    status === "written" || status === "skipped"
      ? "delivered"
      : status === "failed"
        ? "failed"
        : "pending";
  return parseFileBlocks(contentMd).blocks.map((block) => ({
    path: block.path,
    size: Buffer.byteLength(block.content, "utf8"),
    status: fileStatus,
  }));
}

function toArtifact(row: ArtifactRow): ArtifactView {
  return {
    id: row.id,
    projectId: row.project_id,
    storage: row.project_id ? "project" : "cloud",
    conversationId: row.conversation_id,
    runId: row.run_id,
    taskId: row.task_id,
    agentKey: row.agent_key,
    seq: row.seq,
    fileName: row.file_name,
    relativePath: row.relative_path,
    contentMd: row.content_md,
    contentHash: row.content_hash,
    size: row.size,
    status: row.status,
    attempts: row.attempts,
    errorCode: row.last_error_code,
    errorMessage: row.last_error_message,
    writtenAt: row.written_at,
    createdAt: row.created_at,
    files: artifactFiles(row.content_md, row.status),
  };
}

export function getArtifact(db: DB, id: string): ArtifactView | null {
  const row = db.prepare("SELECT * FROM artifact WHERE id = ?").get(id) as
    | ArtifactRow
    | undefined;
  return row ? toArtifact(row) : null;
}

export function listArtifacts(
  db: DB,
  projectId: string,
  options: { runId?: string | null } = {},
): ArtifactView[] {
  const rows = options.runId
    ? (db
        .prepare(
          "SELECT * FROM artifact WHERE project_id = ? AND run_id = ? ORDER BY created_at DESC, seq ASC",
        )
        .all(projectId, options.runId) as ArtifactRow[])
    : (db
        .prepare("SELECT * FROM artifact WHERE project_id = ? ORDER BY created_at DESC, seq ASC")
        .all(projectId) as ArtifactRow[]);
  return rows.map(toArtifact);
}

function sanitizePurpose(purpose: string): string {
  return purpose.replace(/[/\\:*?"<>|]/g, "-").replace(/\s+/g, "").slice(0, 40) || "产出";
}

export function runDirectoryName(startedAt: string | null, runId: string): string {
  const date = startedAt ? new Date(startedAt) : new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}`;
  return `${stamp}_${runId.replace(/^run_/, "").slice(0, 6)}`;
}

export function artifactFileName(seq: number, agentKey: string, purpose: string): string {
  return `${String(seq).padStart(2, "0")}-${agentKey}-${sanitizePurpose(purpose)}.md`;
}

function frontMatter(input: {
  runId: string | null;
  taskId: string | null;
  conversationId: string | null;
  agentKey: string;
  createdAt: string;
}): string {
  return [
    "---",
    `run_id: ${input.runId ?? ""}`,
    `task_id: ${input.taskId ?? ""}`,
    `conversation_id: ${input.conversationId ?? ""}`,
    `agent: ${input.agentKey}`,
    `created_at: ${input.createdAt}`,
    "schema: 1",
    "---",
    "",
  ].join("\n");
}

export interface WriteArtifactInput {
  /** 为空表示普通会话：产出只写入服务端数据库，不触碰任何项目目录。 */
  projectId: string | null;
  /** Run/会话/任务被删除后允许为空，产物按“保留产出”语义落到项目。 */
  conversationId: string | null;
  runId: string | null;
  taskId: string | null;
  agentKey: AgentKey;
  seq: number;
  purpose: string;
  contentMd: string;
  /** 阶段 1：产物写入可关联到具体 Attempt 与业务 correlation。 */
  attemptId?: string | null;
  correlationId?: string | null;
  /** Used when retrying an existing Artifact so its path never changes. */
  forcedRelativePath?: string | null;
  /**
   * 调用方校验文件交付失败时传入。Markdown 产物仍保留，但产物标记为失败，
   * 避免出现“部分文件已交付”的不一致状态。
   */
  fileDeliveryError?: string | null;
}

interface ProjectFolderRow {
  id: string;
  folder_path: string;
  folder_marker_id: string;
  folder_status: string;
}

function classifyError(error: unknown): { code: string; message: string; transient: boolean } {
  const err = error as NodeJS.ErrnoException;
  const rawCode = err?.code ?? "write_failed";
  if (TRANSIENT_CODES.has(rawCode)) {
    return { code: rawCode.toLowerCase(), message: err.message ?? rawCode, transient: true };
  }
  if (rawCode === "EACCES" || rawCode === "EPERM" || rawCode === "EROFS") {
    return { code: "permission_denied", message: "没有写入权限", transient: false };
  }
  if (rawCode === "ENOENT" || rawCode === "ENOTDIR") {
    return { code: "folder_missing", message: "项目文件夹不可用", transient: false };
  }
  if (rawCode === "ENOSPC" || rawCode === "EDQUOT") {
    return { code: "disk_full", message: "磁盘空间不足", transient: false };
  }
  return { code: "write_failed", message: err?.message ?? "写入失败", transient: false };
}

function upsertArtifact(
  db: DB,
  input: WriteArtifactInput,
  fields: {
    fileName: string;
    relativePath: string;
    contentHash: string;
    size: number;
    status: ArtifactStatus;
    errorCode?: string | null;
    errorMessage?: string | null;
    writtenAt?: string | null;
    attempts: number;
  },
): ArtifactView {
  // 普通会话产出的 project_id 为 NULL，SQL 的 `= NULL` 永远不匹配，需单独按云端路径查找。
  const existing = input.projectId
    ? (db
        .prepare("SELECT id FROM artifact WHERE project_id = ? AND relative_path = ?")
        .get(input.projectId, fields.relativePath) as { id: string } | undefined)
    : (db
        .prepare("SELECT id FROM artifact WHERE project_id IS NULL AND relative_path = ?")
        .get(fields.relativePath) as { id: string } | undefined);
  const now = nowIso();

  if (existing) {
    db.prepare(
      `UPDATE artifact
       SET conversation_id = ?, run_id = ?, task_id = ?, agent_key = ?, seq = ?, file_name = ?,
           content_md = ?, content_hash = ?, size = ?, status = ?, attempts = ?,
           last_error_code = ?, last_error_message = ?, written_at = ?
       WHERE id = ?`,
    ).run(
      input.conversationId,
      input.runId,
      input.taskId,
      input.agentKey,
      input.seq,
      fields.fileName,
      input.contentMd,
      fields.contentHash,
      fields.size,
      fields.status,
      fields.attempts,
      fields.errorCode ?? null,
      fields.errorMessage ?? null,
      fields.writtenAt ?? null,
      existing.id,
    );
    return getArtifact(db, existing.id)!;
  }

  const id = `art_${randomUUID()}`;
  db.prepare(
    `INSERT INTO artifact
      (id, project_id, conversation_id, run_id, task_id, agent_key, seq, file_name,
       relative_path, content_md, content_hash, size, status, attempts,
       last_error_code, last_error_message, written_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.projectId,
    input.conversationId,
    input.runId,
    input.taskId,
    input.agentKey,
    input.seq,
    fields.fileName,
    fields.relativePath,
    input.contentMd,
    fields.contentHash,
    fields.size,
    fields.status,
    fields.attempts,
    fields.errorCode ?? null,
    fields.errorMessage ?? null,
    fields.writtenAt ?? null,
    now,
  );
  return getArtifact(db, id)!;
}

/** 已被删除的父记录在产物里落为 NULL，避免外键错误；项目删除由 project 检查单独处理。 */
function existingParentId(
  db: DB,
  table: "run" | "conversation" | "task",
  id: string | null,
): string | null {
  if (!id) return null;
  const row = db.prepare(`SELECT 1 AS ok FROM ${table} WHERE id = ?`).get(id) as
    | { ok: number }
    | undefined;
  return row ? id : null;
}

/** Write one Markdown artifact atomically (plan §6.3), never throwing. */
export async function writeArtifact(
  db: DB,
  input: WriteArtifactInput,
): Promise<ArtifactView> {
  // 任务/项目删除后仍允许保留产物：删除的父记录按 NULL 关联，而不是触发外键错误。
  const parent: WriteArtifactInput = {
    ...input,
    runId: existingParentId(db, "run", input.runId),
    conversationId: existingParentId(db, "conversation", input.conversationId),
    taskId: existingParentId(db, "task", input.taskId),
  };

  const purpose = sanitizePurpose(input.purpose);
  const fileName = artifactFileName(input.seq, input.agentKey, purpose);
  const content = input.contentMd;
  const size = Buffer.byteLength(content, "utf8");
  const contentHash = createHash("sha256").update(content).digest("hex");
  const run = parent.runId
    ? (db.prepare("SELECT started_at FROM run WHERE id = ?").get(parent.runId) as
        | { started_at: string | null }
        | undefined)
    : undefined;
  const relativePath =
    input.forcedRelativePath ??
    path.posix.join(
      "runs",
      runDirectoryName(run?.started_at ?? null, parent.runId ?? "orphan"),
      fileName,
    );

  const base = {
    fileName: path.basename(relativePath),
    relativePath,
    contentHash,
    size,
  };

  if (!content.trim() || size > MAX_CONTENT_BYTES) {
    return upsertArtifact(db, parent, {
      ...base,
      status: "skipped",
      errorCode: "content_invalid",
      errorMessage: !content.trim() ? "内容为空" : "内容超过 2MB",
      attempts: 0,
    });
  }

  // 普通会话没有项目目录：产出只写入服务端数据库，由服务端持久化与管理。
  if (!input.projectId) {
    const stored = upsertArtifact(db, parent, {
      ...base,
      status: "written",
      writtenAt: nowIso(),
      attempts: 0,
    });
    if (parent.runId) {
      appendEvent(db, parent.runId, "artifact.written", {
        agentKey: input.agentKey,
        taskId: parent.taskId,
        attemptId: input.attemptId ?? null,
        correlationId: input.correlationId ?? null,
        payload: {
          artifact_id: stored.id,
          relative_path: relativePath,
          agent_key: input.agentKey,
          storage: "cloud",
        },
      });
    }
    return stored;
  }

  const project = db
    .prepare("SELECT id, folder_path, folder_marker_id, folder_status FROM project WHERE id = ?")
    .get(input.projectId) as ProjectFolderRow | undefined;
  if (!project) {
    return upsertArtifact(db, parent, {
      ...base,
      status: "failed",
      errorCode: "project_not_found",
      errorMessage: "项目不存在",
      attempts: 0,
    });
  }

  const status = verifyProjectFolder(project, allowedRootsFromEnv());
  if (status !== "ok") {
    db.prepare("UPDATE project SET folder_status = ?, last_verified_at = ? WHERE id = ?").run(
      status,
      nowIso(),
      input.projectId,
    );
    const failed = upsertArtifact(db, parent, {
      ...base,
      status: "failed",
      errorCode: "folder_unavailable",
      errorMessage: "项目文件夹不可用",
      attempts: 0,
    });
    if (parent.runId) {
      appendEvent(db, parent.runId, "artifact.failed", {
        agentKey: input.agentKey,
        taskId: parent.taskId,
        attemptId: input.attemptId ?? null,
        correlationId: input.correlationId ?? null,
        payload: { artifact_id: failed.id, relative_path: relativePath, error_code: "folder_unavailable" },
      });
    }
    return failed;
  }

  const target = path.join(project.folder_path, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const body = `${frontMatter({
    runId: parent.runId,
    taskId: parent.taskId,
    conversationId: parent.conversationId,
    agentKey: input.agentKey,
    createdAt: nowIso(),
  })}${content}\n`;

  let attempts = 0;
  let lastError: { code: string; message: string; transient: boolean } | null = null;

  while (attempts < 4) {
    attempts += 1;
    const temporary = `${target}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(temporary, body, { encoding: "utf8" });
      fs.renameSync(temporary, target);
      if (input.fileDeliveryError) {
        const failed = upsertArtifact(db, parent, {
          ...base,
          status: "failed",
          errorCode: "file_write_failed",
          errorMessage: input.fileDeliveryError,
          attempts,
        });
        db.prepare(
          `INSERT INTO file_write_log
            (id, artifact_id, attempt, status, error_code, error_message, duration_ms, created_at)
           VALUES (?, ?, ?, 'failed', ?, ?, 0, ?)`,
        ).run(
          `fwl_${randomUUID()}`,
          failed.id,
          attempts,
          failed.errorCode,
          failed.errorMessage,
          nowIso(),
        );
        if (parent.runId) {
          appendEvent(db, parent.runId, "artifact.failed", {
            agentKey: input.agentKey,
            taskId: parent.taskId,
            attemptId: input.attemptId ?? null,
            correlationId: input.correlationId ?? null,
            payload: {
              artifact_id: failed.id,
              relative_path: relativePath,
              error_code: "file_write_failed",
              message: input.fileDeliveryError,
            },
          });
        }
        return failed;
      }
      const written = upsertArtifact(db, parent, {
        ...base,
        status: "written",
        writtenAt: nowIso(),
        attempts,
      });
      db.prepare(
        `INSERT INTO file_write_log
          (id, artifact_id, attempt, status, error_code, error_message, duration_ms, created_at)
         VALUES (?, ?, ?, 'success', NULL, NULL, 0, ?)`,
      ).run(`fwl_${randomUUID()}`, written.id, attempts, nowIso());
      if (parent.runId) {
        appendEvent(db, parent.runId, "artifact.written", {
          agentKey: input.agentKey,
          taskId: parent.taskId,
          attemptId: input.attemptId ?? null,
          correlationId: input.correlationId ?? null,
          payload: { artifact_id: written.id, relative_path: relativePath, agent_key: input.agentKey },
        });
      }
      return written;
    } catch (error) {
      lastError = classifyError(error);
      try {
        fs.unlinkSync(temporary);
      } catch {
        // temporary file already gone
      }
      if (lastError.transient && attempts < 4) {
        await sleep([200, 600, 1500][attempts - 1] ?? 1500);
        continue;
      }
      break;
    }
  }

  if (lastError?.code === "folder_missing") {
    db.prepare("UPDATE project SET folder_status = 'missing', last_verified_at = ? WHERE id = ?").run(
      nowIso(),
      input.projectId,
    );
  }

  const failed = upsertArtifact(db, parent, {
    ...base,
    status: "failed",
    errorCode: lastError?.code ?? "write_failed",
    errorMessage: lastError?.message ?? "写入失败",
    attempts,
  });
  try {
    db.prepare(
      `INSERT INTO file_write_log
        (id, artifact_id, attempt, status, error_code, error_message, duration_ms, created_at)
       VALUES (?, ?, ?, 'failed', ?, ?, 0, ?)`,
    ).run(
      `fwl_${randomUUID()}`,
      failed.id,
      attempts,
      failed.errorCode,
      failed.errorMessage,
      nowIso(),
    );
  } catch {
    // log best effort
  }
  if (parent.runId) {
    appendEvent(db, parent.runId, "artifact.failed", {
      agentKey: input.agentKey,
      taskId: parent.taskId,
      attemptId: input.attemptId ?? null,
      correlationId: input.correlationId ?? null,
      payload: {
        artifact_id: failed.id,
        relative_path: relativePath,
        error_code: failed.errorCode,
      },
    });
  }
  return failed;
}

export function finalizeRunArtifactStatus(db: DB, runId: string): string | null {
  const rows = db
    .prepare("SELECT status, COUNT(*) AS count FROM artifact WHERE run_id = ? GROUP BY status")
    .all(runId) as { status: ArtifactStatus; count: number }[];
  if (rows.length === 0) return null;

  const counts = new Map(rows.map((row) => [row.status, row.count]));
  const written = counts.get("written") ?? 0;
  const skipped = counts.get("skipped") ?? 0;
  const failed = counts.get("failed") ?? 0;

  const status =
    failed > 0
      ? written + skipped > 0
        ? "partial"
        : "failed"
      : written + skipped > 0
        ? "all_written"
        : "pending";
  db.prepare("UPDATE run SET artifact_write_status = ? WHERE id = ?").run(status, runId);
  return status;
}

const README_INDEX_MARKER = "这是 Atoms 项目文件夹。Agent 产出会写入 `runs/` 目录。";

/** Rewrite the project README index (plan §6.2), best effort. */
export function rebuildProjectReadme(db: DB, projectId: string): void {
  const project = db
    .prepare("SELECT name, description, folder_path FROM project WHERE id = ?")
    .get(projectId) as
    | { name: string; description: string | null; folder_path: string }
    | undefined;
  if (!project) return;

  const artifacts = listArtifacts(db, projectId).slice(0, 400);
  const runs = new Map<string, ArtifactView[]>();
  for (const artifact of artifacts) {
    const key = artifact.runId ?? "unknown";
    const group = runs.get(key) ?? [];
    group.push(artifact);
    runs.set(key, group);
  }

  const lines = [`# ${project.name}`, ""];
  if (project.description) lines.push(project.description, "");
  lines.push(README_INDEX_MARKER, "", "## 最近运行", "");
  const entries = [...runs.entries()].slice(0, 20);
  if (entries.length === 0) {
    lines.push("暂无运行。");
  } else {
    for (const [runId, group] of entries) {
      const first = group[0];
      lines.push(`### ${new Date(first.createdAt).toLocaleString("zh-CN")} · ${runId}`, "");
      for (const artifact of group) {
        lines.push(`- [${artifact.fileName}](${artifact.relativePath})`);
      }
      lines.push("");
    }
  }

  const target = path.join(project.folder_path, "README.md");
  const temporary = `${target}.tmp-${randomUUID()}`;
  try {
    // Agent 或用户交付的 README 不是平台索引，改写会丢失其内容。
    const existing = fs.readFileSync(target, "utf8");
    if (!existing.includes(README_INDEX_MARKER)) return;
  } catch {
    // README 不存在：按索引生成。
  }
  try {
    fs.mkdirSync(project.folder_path, { recursive: true });
    fs.writeFileSync(temporary, `${lines.join("\n")}\n`, "utf8");
    fs.renameSync(temporary, target);
  } catch {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // ignore
    }
  }
}

export async function retryArtifact(db: DB, id: string): Promise<ArtifactView | null> {
  const artifact = getArtifact(db, id);
  if (!artifact) return null;
  const purpose = artifact.fileName.replace(/^\d+-[a-z]+-/, "").replace(/\.md$/, "");
  // 云端产物没有项目目录，重试只需重新持久化；项目产物包含文件交付时不能绕过工作区。
  const delivery = parseFileBlocks(artifact.contentMd);
  const fileDeliveryError =
    artifact.projectId === null
      ? null
      : delivery.errors.length > 0
        ? `文件交付未通过校验：${delivery.errors[0].message}`
        : delivery.blocks.length > 0
          ? "产物包含文件交付，需重新执行任务以完成工作区审查与合并"
          : null;
  return writeArtifact(db, {
    projectId: artifact.projectId,
    conversationId: artifact.conversationId,
    runId: artifact.runId,
    taskId: artifact.taskId,
    agentKey: artifact.agentKey as AgentKey,
    seq: artifact.seq,
    purpose,
    contentMd: artifact.contentMd,
    forcedRelativePath: artifact.relativePath,
    fileDeliveryError,
  });
}

export async function retryFailedArtifacts(
  db: DB,
  projectId: string,
): Promise<{ retried: number; written: number; failed: number }> {
  const rows = db
    .prepare(
      "SELECT id FROM artifact WHERE project_id = ? AND status IN ('failed','pending') ORDER BY created_at ASC",
    )
    .all(projectId) as { id: string }[];
  let written = 0;
  let failed = 0;
  for (const row of rows) {
    const result = await retryArtifact(db, row.id);
    if (result?.status === "written") written += 1;
    else failed += 1;
  }
  return { retried: rows.length, written, failed };
}

export function listConversationArtifacts(db: DB, conversationId: string): ArtifactView[] {
  const rows = db
    .prepare(
      "SELECT * FROM artifact WHERE conversation_id = ? ORDER BY created_at ASC, seq ASC",
    )
    .all(conversationId) as ArtifactRow[];
  return rows.map(toArtifact);
}
