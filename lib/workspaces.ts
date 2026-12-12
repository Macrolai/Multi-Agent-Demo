import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";

/**
 * T2：每个 Task/Attempt 的隔离执行工作区。
 *
 * 这里采用“等价隔离工作区”而不是 git worktree：Atoms 的 Agent 产出是 Markdown
 * 产物，不是仓库源码补丁。每个 Attempt 拥有唯一目录与数据库记录，记录基线提交
 * （创建时的 `git rev-parse HEAD`）、负责人、创建时间与生命周期，写入只发生在本
 * 工作区内；完成后按“产出 → diff → 测试 → 审查 → 合并或丢弃”推进。
 *
 * 生命周期：
 *   active → committed → under_review → merged
 *                     ↘ discarded（失败、取消、租约丢失或审查拒绝）
 *
 * 多个 Agent 并行时各自持有不同目录，因此不会互相覆盖；合并是唯一的显式落盘步骤。
 */
export type WorkspaceStatus =
  | "active"
  | "committed"
  | "under_review"
  | "merged"
  | "discarded";

export type WorkspaceTestStatus = "not_run" | "passed" | "failed";
export type WorkspaceReviewDecision = "pending" | "approved" | "rejected";

export interface TaskWorkspace {
  id: string;
  runId: string;
  taskId: string;
  attemptId: string | null;
  owner: string;
  baselineCommit: string;
  rootPath: string;
  status: WorkspaceStatus;
  diffText: string | null;
  testStatus: WorkspaceTestStatus;
  testCommand: string | null;
  testExitCode: number | null;
  testOutput: string | null;
  reviewDecision: WorkspaceReviewDecision;
  reviewer: string | null;
  reviewNote: string | null;
  discardReason: string | null;
  createdAt: string;
  updatedAt: string;
  releasedAt: string | null;
}

interface WorkspaceRow {
  id: string;
  run_id: string;
  task_id: string;
  attempt_id: string | null;
  owner: string;
  baseline_commit: string;
  root_path: string;
  status: WorkspaceStatus;
  diff_text: string | null;
  test_status: WorkspaceTestStatus;
  test_command: string | null;
  test_exit_code: number | null;
  test_output: string | null;
  review_decision: WorkspaceReviewDecision;
  reviewer: string | null;
  review_note: string | null;
  discard_reason: string | null;
  created_at: string;
  updated_at: string;
  released_at: string | null;
}

const baselineCommits = new Map<string, string>();

/** 工作区根目录；生产可通过 ATOMS_WORKSPACE_ROOT 指向持久卷。 */
export function workspaceRootDir(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.ATOMS_WORKSPACE_ROOT ?? path.join(os.tmpdir(), "atoms-workspaces");
}

/**
 * 读取创建时的基线提交。不依赖 Git 的部署返回 "unversioned"，
 * 仍然记录一个可追溯的基线标识，而不是留空。
 */
export function resolveBaselineCommit(cwd: string = process.cwd()): string {
  const cached = baselineCommits.get(cwd);
  if (cached) return cached;
  let commit = "unversioned";
  try {
    commit =
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || "unversioned";
  } catch {
    commit = "unversioned";
  }
  baselineCommits.set(cwd, commit);
  return commit;
}

function toWorkspace(row: WorkspaceRow): TaskWorkspace {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    owner: row.owner,
    baselineCommit: row.baseline_commit,
    rootPath: row.root_path,
    status: row.status,
    diffText: row.diff_text,
    testStatus: row.test_status,
    testCommand: row.test_command,
    testExitCode: row.test_exit_code,
    testOutput: row.test_output,
    reviewDecision: row.review_decision,
    reviewer: row.reviewer,
    reviewNote: row.review_note,
    discardReason: row.discard_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    releasedAt: row.released_at,
  };
}

export function getWorkspace(db: DB, workspaceId: string): TaskWorkspace | null {
  const row = db.prepare("SELECT * FROM task_workspace WHERE id = ?").get(workspaceId) as
    | WorkspaceRow
    | undefined;
  return row ? toWorkspace(row) : null;
}

export function listWorkspacesForRun(db: DB, runId: string): TaskWorkspace[] {
  const rows = db
    .prepare("SELECT * FROM task_workspace WHERE run_id = ? ORDER BY created_at ASC")
    .all(runId) as WorkspaceRow[];
  return rows.map(toWorkspace);
}

export function listWorkspacesForTask(db: DB, taskId: string): TaskWorkspace[] {
  const rows = db
    .prepare("SELECT * FROM task_workspace WHERE task_id = ? ORDER BY created_at ASC")
    .all(taskId) as WorkspaceRow[];
  return rows.map(toWorkspace);
}

export function getActiveWorkspaceForAttempt(
  db: DB,
  attemptId: string,
): TaskWorkspace | null {
  const row = db
    .prepare(
      `SELECT * FROM task_workspace
       WHERE attempt_id = ? AND status IN ('active', 'committed', 'under_review')
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(attemptId) as WorkspaceRow | undefined;
  return row ? toWorkspace(row) : null;
}

function safeRelativePath(relativePath: string): string {
  const normalized = path.posix.normalize(relativePath.replace(/\\/g, "/"));
  if (
    !normalized ||
    normalized === "." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized) ||
    normalized.split("/").includes("..")
  ) {
    throw new Error(`工作区路径越界：${relativePath}`);
  }
  return normalized;
}

function absoluteWorkspacePath(workspace: TaskWorkspace, relativePath: string): string {
  const safe = safeRelativePath(relativePath);
  const root = path.resolve(workspace.rootPath);
  const target = path.resolve(root, safe);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`工作区路径越界：${relativePath}`);
  }
  return target;
}

export interface CreateWorkspaceInput {
  runId: string;
  taskId: string;
  attemptId?: string | null;
  owner: string;
  /** 测试或恢复场景可显式传入；缺省读取当前仓库 HEAD。 */
  baselineCommit?: string;
  /** 测试注入；缺省使用 ATOMS_WORKSPACE_ROOT。 */
  rootDir?: string;
  now?: Date;
}

/** 为一次 Attempt 创建唯一隔离目录并记录基线/负责人/创建时间。 */
export function createTaskWorkspace(
  db: DB,
  input: CreateWorkspaceInput,
): TaskWorkspace {
  const id = `ws_${randomUUID()}`;
  const timestamp = (input.now ?? new Date()).toISOString();
  const root = input.rootDir ?? workspaceRootDir();
  const segment = input.attemptId ?? id;
  const rootPath = path.join(root, input.runId, input.taskId, segment);
  fs.mkdirSync(rootPath, { recursive: true, mode: 0o700 });
  try {
    db.prepare(
      `INSERT INTO task_workspace
        (id, run_id, task_id, attempt_id, owner, baseline_commit, root_path, status,
         test_status, review_decision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'not_run', 'pending', ?, ?)`,
    ).run(
      id,
      input.runId,
      input.taskId,
      input.attemptId ?? null,
      input.owner,
      input.baselineCommit ?? resolveBaselineCommit(),
      rootPath,
      timestamp,
      timestamp,
    );
  } catch (error) {
    fs.rmSync(rootPath, { recursive: true, force: true });
    throw error;
  }
  return getWorkspace(db, id)!;
}

function assertStatus(workspace: TaskWorkspace, allowed: WorkspaceStatus[]): void {
  if (!allowed.includes(workspace.status)) {
    throw new Error(
      `工作区状态 ${workspace.status} 不允许该操作（需要 ${allowed.join("/")}）`,
    );
  }
}

/** 在当前 Attempt 的隔离目录内原子写入一个文件。 */
export function stageWorkspaceFile(
  db: DB,
  workspaceId: string,
  relativePath: string,
  content: string,
): string {
  const workspace = getWorkspace(db, workspaceId);
  if (!workspace) throw new Error(`工作区不存在：${workspaceId}`);
  assertStatus(workspace, ["active", "committed"]);
  const target = absoluteWorkspacePath(workspace, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${randomUUID()}`;
  fs.writeFileSync(temporary, content, { encoding: "utf8" });
  fs.renameSync(temporary, target);
  db.prepare("UPDATE task_workspace SET updated_at = ? WHERE id = ?").run(
    nowIso(),
    workspaceId,
  );
  return safeRelativePath(relativePath);
}

export interface WorkspaceFile {
  relativePath: string;
  content: string;
  size: number;
}

/** 递归读取工作区文件，按相对路径排序，供 diff/审查/合并使用。 */
export function listWorkspaceFiles(rootPath: string): WorkspaceFile[] {
  const files: WorkspaceFile[] = [];
  const walk = (directory: string): void => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const relativePath = path
        .relative(rootPath, absolute)
        .split(path.sep)
        .join("/");
      const content = fs.readFileSync(absolute, "utf8");
      files.push({ relativePath, content, size: Buffer.byteLength(content, "utf8") });
    }
  };
  walk(rootPath);
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return files;
}

/** 生成相对于空基线的统一 diff；工作区文件都是新增内容。 */
export function renderWorkspaceDiff(files: WorkspaceFile[]): string {
  return files
    .map((file) => {
      const lines = file.content.split("\n");
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      return [
        `diff --git a/${file.relativePath} b/${file.relativePath}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${file.relativePath}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((line) => `+${line}`),
      ].join("\n");
    })
    .join("\n");
}

/** 完成“产出提交”：固定内容并生成 diff。 */
export function commitWorkspace(db: DB, workspaceId: string): TaskWorkspace {
  const workspace = getWorkspace(db, workspaceId);
  if (!workspace) throw new Error(`工作区不存在：${workspaceId}`);
  assertStatus(workspace, ["active"]);
  const diff = renderWorkspaceDiff(listWorkspaceFiles(workspace.rootPath));
  db.prepare(
    `UPDATE task_workspace SET status = 'committed', diff_text = ?, updated_at = ? WHERE id = ?`,
  ).run(diff, nowIso(), workspaceId);
  return getWorkspace(db, workspaceId)!;
}

export interface RecordWorkspaceTestInput {
  workspaceId: string;
  command: string;
  exitCode: number;
  output?: string;
}

/** 记录测试步骤结果；只有通过的工作区才能进入审查批准。 */
export function recordWorkspaceTest(
  db: DB,
  input: RecordWorkspaceTestInput,
): TaskWorkspace {
  const workspace = getWorkspace(db, input.workspaceId);
  if (!workspace) throw new Error(`工作区不存在：${input.workspaceId}`);
  assertStatus(workspace, ["committed"]);
  db.prepare(
    `UPDATE task_workspace
     SET test_status = ?, test_command = ?, test_exit_code = ?, test_output = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    input.exitCode === 0 ? "passed" : "failed",
    input.command,
    input.exitCode,
    input.output ?? "",
    nowIso(),
    input.workspaceId,
  );
  return getWorkspace(db, input.workspaceId)!;
}

export interface ReviewWorkspaceInput {
  workspaceId: string;
  reviewer: string;
  decision: "approved" | "rejected";
  note?: string;
}

/** 审查：批准前要求测试已通过；拒绝直接进入丢弃。 */
export function reviewWorkspace(db: DB, input: ReviewWorkspaceInput): TaskWorkspace {
  const workspace = getWorkspace(db, input.workspaceId);
  if (!workspace) throw new Error(`工作区不存在：${input.workspaceId}`);
  assertStatus(workspace, ["committed"]);
  if (input.decision === "approved" && workspace.testStatus !== "passed") {
    throw new Error("测试未通过，不能批准合并");
  }
  db.prepare(
    `UPDATE task_workspace
     SET status = ?, review_decision = ?, reviewer = ?, review_note = ?,
         released_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    input.decision === "approved" ? "under_review" : "discarded",
    input.decision,
    input.reviewer,
    input.note ?? null,
    input.decision === "rejected" ? nowIso() : null,
    nowIso(),
    input.workspaceId,
  );
  return getWorkspace(db, input.workspaceId)!;
}

export interface MergeWorkspaceInput {
  workspaceId: string;
  /** 合并目标目录；缺省表示调用方已完成落盘，仅更新状态。 */
  destinationDir?: string;
  /** 不合并的工作区相对路径前缀，例如只交付产物、不交付 `outputs/` 暂存文件。 */
  excludePrefixes?: string[];
}

const PROTECTED_SEGMENTS = new Set([".git", ".atoms-project.json"]);

/** 根目录本身是符号链接时，所有写入都会离开指定目录；直接拒绝。 */
function assertSafeDestinationRoot(root: string): void {
  let entry: fs.Stats;
  try {
    entry = fs.lstatSync(root);
  } catch {
    return; // 不存在时由调用方创建
  }
  if (entry.isSymbolicLink()) {
    throw new Error("合并目标根目录是符号链接，拒绝写入");
  }
  if (!entry.isDirectory()) {
    throw new Error("合并目标根目录不是目录");
  }
}

/**
 * 单个路径的写入前预检：保留路径、目标目录内的符号链接、
 * 中间路径不是目录、目标已存在同名目录，全部在写入前发现。
 */
function preflightMergePath(root: string, relativePath: string): void {
  const segments = relativePath.split("/");
  if (segments.some((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase()))) {
    throw new Error(`合并目标包含平台保留路径：${relativePath}`);
  }
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    // 大小写不敏感的文件系统上，仅大小写不同的路径会互相覆盖；视为歧义冲突。
    let siblings: string[] = [];
    try {
      siblings = fs.readdirSync(path.dirname(current));
    } catch {
      siblings = [];
    }
    const caseVariant = siblings.find(
      (name) => name.toLowerCase() === segments[index].toLowerCase() && name !== segments[index],
    );
    if (caseVariant) {
      throw new Error(
        `合并目标存在仅大小写不同的路径：声明 ${segments[index]}，磁盘已有 ${caseVariant}（${relativePath}）`,
      );
    }
    let entry: fs.Stats;
    try {
      entry = fs.lstatSync(current);
    } catch {
      return; // 其余路径尚不存在，后续由 mkdir 在真实目录下创建
    }
    if (entry.isSymbolicLink()) {
      throw new Error(`合并目标包含符号链接，拒绝写入：${relativePath}`);
    }
    const last = index === segments.length - 1;
    if (last && entry.isDirectory()) {
      throw new Error(`合并目标已存在同名目录：${relativePath}`);
    }
    if (!last && !entry.isDirectory()) {
      throw new Error(`合并目标中间路径不是目录：${relativePath}`);
    }
  }
}

/**
 * 合并：仅在“已提交 + 测试通过 + 审查批准”后允许。
 * 有 destinationDir 时先完成全部路径预检，再用“临时文件 + rename”落盘；
 * 任一预检失败都不会写任何文件。
 */
export function mergeWorkspace(db: DB, input: MergeWorkspaceInput): TaskWorkspace {
  const workspace = getWorkspace(db, input.workspaceId);
  if (!workspace) throw new Error(`工作区不存在：${input.workspaceId}`);
  assertStatus(workspace, ["under_review"]);
  if (workspace.reviewDecision !== "approved") {
    throw new Error("审查未批准，不能合并");
  }
  if (workspace.testStatus !== "passed") {
    throw new Error("测试未通过，不能合并");
  }
  if (input.destinationDir) {
    const destinationRoot = path.resolve(input.destinationDir);
    assertSafeDestinationRoot(destinationRoot);
    fs.mkdirSync(destinationRoot, { recursive: true });
    const excluded = input.excludePrefixes ?? [];
    const files = listWorkspaceFiles(workspace.rootPath).filter(
      (file) => !excluded.some((prefix) => file.relativePath.startsWith(prefix)),
    );

    // 第一阶段：任何一片路径不通过都直接失败，不产生半成品交付。
    for (const file of files) {
      const target = path.resolve(destinationRoot, file.relativePath);
      if (target !== destinationRoot && !target.startsWith(`${destinationRoot}${path.sep}`)) {
        throw new Error(`合并路径越界：${file.relativePath}`);
      }
      preflightMergePath(destinationRoot, file.relativePath);
    }

    // 第二阶段：先写临时文件，全部成功后再逐个 rename。
    const pending: { temporary: string; target: string }[] = [];
    try {
      for (const file of files) {
        const target = path.resolve(destinationRoot, file.relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const temporary = `${target}.tmp-${randomUUID()}`;
        fs.writeFileSync(temporary, file.content, { encoding: "utf8" });
        pending.push({ temporary, target });
      }
      for (const item of pending) {
        fs.renameSync(item.temporary, item.target);
      }
    } catch (error) {
      for (const item of pending) {
        try {
          fs.unlinkSync(item.temporary);
        } catch {
          // 已 rename 或临时文件不存在
        }
      }
      throw error;
    }
  }
  db.prepare(
    `UPDATE task_workspace SET status = 'merged', released_at = ?, updated_at = ? WHERE id = ?`,
  ).run(nowIso(), nowIso(), input.workspaceId);
  return getWorkspace(db, input.workspaceId)!;
}

/** 丢弃：清理隔离目录，绝不修改合并目标或其它工作区。 */
export function discardWorkspace(
  db: DB,
  input: { workspaceId: string; reason: string },
): TaskWorkspace | null {
  const workspace = getWorkspace(db, input.workspaceId);
  if (!workspace || workspace.status === "merged") return workspace;
  db.prepare(
    `UPDATE task_workspace
     SET status = 'discarded', discard_reason = ?, released_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(input.reason, nowIso(), nowIso(), input.workspaceId);
  try {
    fs.rmSync(workspace.rootPath, { recursive: true, force: true });
  } catch {
    // 清理失败保留目录，状态已标记 discarded。
  }
  return getWorkspace(db, input.workspaceId);
}

/** 恢复/重试时丢弃某个 Attempt 遗留的未合并工作区。 */
export function discardWorkspacesForAttempt(
  db: DB,
  attemptId: string,
  reason: string,
): number {
  const rows = db
    .prepare(
      `SELECT id FROM task_workspace
       WHERE attempt_id = ? AND status IN ('active', 'committed', 'under_review')`,
    )
    .all(attemptId) as { id: string }[];
  for (const row of rows) discardWorkspace(db, { workspaceId: row.id, reason });
  return rows.length;
}
