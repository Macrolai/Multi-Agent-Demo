import fs from "node:fs";
import path from "node:path";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import {
  type FolderStatus,
  allowedRootsFromEnv,
  deleteMarker,
  validateFolderPath,
  verifyProjectFolder,
  writeMarker,
} from "@/lib/folders";

export interface ProjectSummary {
  id: string;
  name: string;
  description: string | null;
  folderPath: string;
  folderName: string;
  folderStatus: FolderStatus;
  boundAt: string;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  taskCount: number;
  lastActivityAt: string | null;
}

interface ProjectRow {
  id: string;
  name: string;
  description: string | null;
  folder_path: string;
  folder_name: string;
  folder_marker_id: string;
  folder_status: FolderStatus;
  bound_at: string;
  last_verified_at: string | null;
  created_at: string;
  updated_at: string;
  task_count: number;
  last_activity_at: string | null;
}

export interface ProjectError {
  code: string;
  message: string;
}

export type CreateProjectResult =
  | { ok: true; project: ProjectSummary }
  | { ok: false; errors: ProjectError[] };

const PROJECT_SELECT = `
  SELECT p.*,
    (SELECT COUNT(*) FROM conversation c WHERE c.project_id = p.id) AS task_count,
    (SELECT MAX(c.updated_at) FROM conversation c WHERE c.project_id = p.id) AS last_activity_at
  FROM project p
`;

function toSummary(row: ProjectRow): ProjectSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    folderPath: row.folder_path,
    folderName: row.folder_name,
    folderStatus: row.folder_status,
    boundAt: row.bound_at,
    lastVerifiedAt: row.last_verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    taskCount: row.task_count ?? 0,
    lastActivityAt: row.last_activity_at,
  };
}

/** Sidebar list (plan §11.2). Verifies each bound folder and persists the status. */
export function listProjects(
  db: DB,
  options: { verify?: boolean; allowedRoots?: string[] } = {},
): ProjectSummary[] {
  const { verify = true, allowedRoots = allowedRootsFromEnv() } = options;
  const rows = db
    .prepare(`${PROJECT_SELECT} ORDER BY p.created_at DESC`)
    .all() as ProjectRow[];

  return rows.map((row) => {
    if (!verify) return toSummary(row);
    const status = verifyProjectFolder(row, allowedRoots);
    if (status !== row.folder_status) {
      db.prepare(
        "UPDATE project SET folder_status = ?, last_verified_at = ? WHERE id = ?",
      ).run(status, nowIso(), row.id);
      row.folder_status = status;
      row.last_verified_at = nowIso();
    }
    return toSummary(row);
  });
}

export function getProject(db: DB, id: string): ProjectSummary | null {
  const row = db
    .prepare(`${PROJECT_SELECT} WHERE p.id = ?`)
    .get(id) as ProjectRow | undefined;
  return row ? toSummary(row) : null;
}

/** Re-check a single project's folder (plan §5.5) and persist the result. */
export function verifyProject(db: DB, id: string, allowedRoots = allowedRootsFromEnv()): FolderStatus | null {
  const row = db
    .prepare("SELECT folder_path, folder_marker_id FROM project WHERE id = ?")
    .get(id) as { folder_path: string; folder_marker_id: string } | undefined;
  if (!row) return null;

  const status = verifyProjectFolder(row, allowedRoots);
  db.prepare(
    "UPDATE project SET folder_status = ?, last_verified_at = ? WHERE id = ?",
  ).run(status, nowIso(), id);
  return status;
}

export interface CreateProjectInput {
  name?: unknown;
  description?: unknown;
  folder_path?: unknown;
}

function readProjectName(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function createProject(
  db: DB,
  input: CreateProjectInput,
  options: { allowedRoots?: string[] } = {},
): CreateProjectResult {
  const errors: ProjectError[] = [];
  const name = readProjectName(input.name);
  const description =
    typeof input.description === "string" ? input.description.trim() : "";
  const folderPath = typeof input.folder_path === "string" ? input.folder_path.trim() : "";

  if (name.length === 0 || name.length > 40) {
    errors.push({ code: "invalid_name", message: "项目名称需为 1–40 个字符" });
  }
  if (description.length > 200) {
    errors.push({ code: "invalid_description", message: "项目描述不能超过 200 个字符" });
  }
  if (name) {
    const duplicate = db
      .prepare("SELECT id FROM project WHERE name = ? COLLATE NOCASE")
      .get(name) as { id: string } | undefined;
    if (duplicate) {
      errors.push({ code: "duplicate_name", message: "已存在同名项目" });
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const allowedRoots = options.allowedRoots ?? allowedRootsFromEnv();
  const check = validateFolderPath(folderPath, { db, allowedRoots });
  if (!check.ok || !check.realPath) {
    return {
      ok: false,
      errors: check.errors.length
        ? check.errors
        : [{ code: "folder_required", message: "请选择项目文件夹" }],
    };
  }

  const now = nowIso();
  const id = `prj_${crypto.randomUUID()}`;
  const markerId = crypto.randomUUID();
  const realPath = check.realPath;

  try {
    writeMarker(realPath, {
      schema: 1,
      project_id: id,
      project_name: name,
      marker_id: markerId,
      created_at: now,
    });
  } catch {
    return {
      ok: false,
      errors: [{ code: "folder_write_failed", message: "无法写入项目标记文件" }],
    };
  }

  try {
    fs.mkdirSync(path.join(realPath, "runs"), { recursive: true });
    fs.writeFileSync(
      path.join(realPath, "README.md"),
      projectReadme(name),
      { encoding: "utf8", flag: "wx" },
    );
  } catch {
    // README/runs are best-effort (plan §5.3 step 4).
  }

  try {
    db.prepare(
      `INSERT INTO project
        (id, name, description, folder_path, folder_name, folder_marker_id,
         folder_status, bound_at, last_verified_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ok', ?, ?, ?, ?)`,
    ).run(
      id,
      name,
      description || null,
      realPath,
      path.basename(realPath),
      markerId,
      now,
      now,
      now,
      now,
    );
  } catch (error) {
    deleteMarker(realPath);
    const message = error instanceof Error ? error.message : String(error);
    const code = message.includes("UNIQUE") ? "duplicate_name" : "folder_write_failed";
    return {
      ok: false,
      errors: [{ code, message: code === "duplicate_name" ? "已存在同名项目" : "创建项目失败" }],
    };
  }

  return { ok: true, project: getProject(db, id)! };
}

function projectReadme(name: string): string {
  return [
    `# ${name}`,
    "",
    "这是 Atoms 项目文件夹。Agent 产出会写入 `runs/` 目录。",
    "",
    "## 最近运行",
    "",
    "暂无运行。",
    "",
  ].join("\n");
}
