import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import {
  type FolderStatus,
  allowedRootsFromEnv,
  deleteMarker,
  readMarker,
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
  archivedAt: string | null;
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
  archived_at: string | null;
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
    (SELECT COUNT(*) FROM conversation c
      WHERE c.project_id = p.id AND c.archived_at IS NULL) AS task_count,
    (SELECT MAX(c.updated_at) FROM conversation c
      WHERE c.project_id = p.id AND c.archived_at IS NULL) AS last_activity_at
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
    archivedAt: row.archived_at ?? null,
  };
}

export type ArchiveFilter = "active" | "only" | "all";

function archiveClause(column: string, filter: ArchiveFilter): string {
  if (filter === "only") return `${column} IS NOT NULL`;
  if (filter === "all") return "";
  return `${column} IS NULL`;
}

/** Sidebar list (plan §11.2). Verifies each bound folder and persists the status. */
export function listProjects(
  db: DB,
  options: {
    verify?: boolean;
    allowedRoots?: string[];
    archived?: ArchiveFilter;
  } = {},
): ProjectSummary[] {
  const { verify = true, allowedRoots = allowedRootsFromEnv(), archived = "active" } = options;
  const where = archiveClause("p.archived_at", archived);
  const rows = db
    .prepare(`${PROJECT_SELECT} ${where ? `WHERE ${where}` : ""} ORDER BY p.created_at DESC`)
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
  const markerId = randomUUID();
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

export type ProjectMutationResult =
  | { ok: true; project: ProjectSummary }
  | { ok: false; code: string; message: string; status: number };

/** Edit name/description only (plan §11.2 PATCH; folder binding is immutable here). */
export function updateProject(
  db: DB,
  id: string,
  input: { name?: unknown; description?: unknown },
): ProjectMutationResult {
  const current = getProject(db, id);
  if (!current) {
    return { ok: false, code: "project_not_found", message: "项目不存在", status: 404 };
  }

  let name = current.name;
  if (input.name !== undefined) {
    if (typeof input.name !== "string") {
      return { ok: false, code: "invalid_name", message: "项目名称格式不正确", status: 400 };
    }
    name = input.name.trim();
    if (name.length === 0 || name.length > 40) {
      return { ok: false, code: "invalid_name", message: "项目名称需为 1–40 个字符", status: 400 };
    }
    const duplicate = db
      .prepare("SELECT id FROM project WHERE name = ? COLLATE NOCASE AND id != ?")
      .get(name, id) as { id: string } | undefined;
    if (duplicate) {
      return { ok: false, code: "duplicate_name", message: "已存在同名项目", status: 409 };
    }
  }

  let description = current.description;
  if (input.description !== undefined) {
    if (input.description !== null && typeof input.description !== "string") {
      return { ok: false, code: "invalid_description", message: "项目描述格式不正确", status: 400 };
    }
    const value = typeof input.description === "string" ? input.description.trim() : "";
    if (value.length > 200) {
      return { ok: false, code: "invalid_description", message: "项目描述不能超过 200 个字符", status: 400 };
    }
    description = value || null;
  }

  db.prepare("UPDATE project SET name = ?, description = ?, updated_at = ? WHERE id = ?").run(
    name,
    description,
    nowIso(),
    id,
  );
  return { ok: true, project: getProject(db, id)! };
}

/** Archive or restore a project without touching its folder or task records. */
export function setProjectArchived(
  db: DB,
  id: string,
  archived: boolean,
): ProjectMutationResult {
  const current = getProject(db, id);
  if (!current) {
    return { ok: false, code: "project_not_found", message: "项目不存在", status: 404 };
  }
  if ((current.archivedAt !== null) === archived) {
    return { ok: true, project: current };
  }
  db.prepare("UPDATE project SET archived_at = ? WHERE id = ?").run(
    archived ? nowIso() : null,
    id,
  );
  return { ok: true, project: getProject(db, id)! };
}

export interface DeleteProjectResult {
  ok: boolean;
  code?: string;
  message?: string;
  status?: number;
  removedAttachmentFiles?: number;
}

/**
 * Delete application records only (plan §5.9). Files under the project folder
 * are never touched; only the ownership marker is removed.
 */
export function deleteProject(db: DB, id: string): DeleteProjectResult {
  const project = getProject(db, id);
  if (!project) {
    return { ok: false, code: "project_not_found", message: "项目不存在", status: 404 };
  }

  const storageKeys = db
    .prepare("SELECT storage_key FROM attachment WHERE project_id = ?")
    .all(id) as { storage_key: string }[];

  const tx = db.transaction(() => {
    db.prepare("DELETE FROM project WHERE id = ?").run(id);
  });
  tx();

  const marker = readMarker(project.folderPath);
  if (marker?.project_id === id) deleteMarker(project.folderPath);

  let removed = 0;
  for (const { storage_key } of storageKeys) {
    const file = path.isAbsolute(storage_key)
      ? storage_key
      : path.join(/* turbopackIgnore: true */ process.cwd(), storage_key);
    try {
      fs.unlinkSync(file);
      removed += 1;
    } catch {
      // best effort; attachments are application data
    }
  }

  return { ok: true, removedAttachmentFiles: removed };
}

export interface RebindProjectInput {
  folder_path?: unknown;
  migrate?: unknown;
}

export interface MigrationSummary {
  copied: number;
  skipped: number;
  conflicts: number;
  missing: number;
}

export type RebindProjectResult =
  | {
      ok: true;
      project: ProjectSummary;
      migration: MigrationSummary | null;
      warning?: string;
    }
  | { ok: false; errors: ProjectError[]; status: number };

function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function conflictPath(target: string, index: number): string {
  const parsed = path.parse(target);
  return path.join(parsed.dir, `${parsed.name}.conflict-${index}${parsed.ext}`);
}

/** Re-point a project at a new folder (plan §5.8). Old files are never deleted. */
export function rebindProject(
  db: DB,
  id: string,
  input: RebindProjectInput,
  options: { allowedRoots?: string[] } = {},
): RebindProjectResult {
  const row = db
    .prepare("SELECT * FROM project WHERE id = ?")
    .get(id) as (ProjectRow & { folder_marker_id: string }) | undefined;
  if (!row) {
    return {
      ok: false,
      errors: [{ code: "project_not_found", message: "项目不存在" }],
      status: 404,
    };
  }

  const rawPath = typeof input.folder_path === "string" ? input.folder_path.trim() : "";
  if (!rawPath) {
    return {
      ok: false,
      errors: [{ code: "folder_required", message: "请选择项目文件夹" }],
      status: 400,
    };
  }

  const allowedRoots = options.allowedRoots ?? allowedRootsFromEnv();
  const check = validateFolderPath(rawPath, { db, allowedRoots, ignoreProjectId: id });
  if (!check.ok || !check.realPath) {
    return {
      ok: false,
      errors: check.errors.length
        ? check.errors
        : [{ code: "folder_required", message: "请选择项目文件夹" }],
      status: 400,
    };
  }

  const newPath = check.realPath;
  if (newPath === row.folder_path) {
    return {
      ok: true,
      project: getProject(db, id)!,
      migration: null,
      warning: "新文件夹与当前文件夹相同，未做改动",
    };
  }

  const now = nowIso();
  const markerId = randomUUID();
  try {
    writeMarker(newPath, {
      schema: 1,
      project_id: id,
      project_name: row.name,
      marker_id: markerId,
      created_at: now,
    });
  } catch {
    return {
      ok: false,
      errors: [{ code: "folder_write_failed", message: "无法写入项目标记文件" }],
      status: 500,
    };
  }

  try {
    fs.mkdirSync(path.join(newPath, "runs"), { recursive: true });
    fs.writeFileSync(path.join(newPath, "README.md"), projectReadme(row.name), {
      encoding: "utf8",
      flag: "wx",
    });
  } catch {
    // best effort
  }

  try {
    db.prepare(
      `UPDATE project
       SET folder_path = ?, folder_name = ?, folder_marker_id = ?, folder_status = 'ok',
           bound_at = ?, last_verified_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(newPath, path.basename(newPath), markerId, now, now, now, id);
  } catch {
    deleteMarker(newPath);
    return {
      ok: false,
      errors: [{ code: "folder_write_failed", message: "更新项目文件夹失败" }],
      status: 500,
    };
  }

  const oldMarker = readMarker(row.folder_path);
  if (oldMarker?.project_id === id) deleteMarker(row.folder_path);

  let migration: MigrationSummary | null = null;
  let warning: string | undefined;
  if (input.migrate === true) {
    migration = migrateArtifacts(db, id, row.folder_path, newPath);
    if (migration === null) {
      warning = "旧文件夹不可访问，已跳过迁移";
    }
  }

  return { ok: true, project: getProject(db, id)!, migration, warning };
}

function migrateArtifacts(
  db: DB,
  projectId: string,
  oldFolder: string,
  newFolder: string,
): MigrationSummary | null {
  let oldReal: string;
  try {
    oldReal = fs.realpathSync(oldFolder);
    if (!fs.statSync(oldReal).isDirectory()) return null;
  } catch {
    return null;
  }

  const artifacts = db
    .prepare("SELECT relative_path, content_hash FROM artifact WHERE project_id = ?")
    .all(projectId) as { relative_path: string; content_hash: string }[];

  const summary: MigrationSummary = { copied: 0, skipped: 0, conflicts: 0, missing: 0 };

  for (const artifact of artifacts) {
    const source = path.join(oldReal, artifact.relative_path);
    const target = path.join(newFolder, artifact.relative_path);
    if (!fs.existsSync(source)) {
      summary.missing += 1;
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target)) {
      fs.copyFileSync(source, target);
      summary.copied += 1;
      continue;
    }
    if (sha256File(source) === sha256File(target)) {
      summary.skipped += 1;
      continue;
    }
    let index = 1;
    let candidate = conflictPath(target, index);
    while (fs.existsSync(candidate)) {
      index += 1;
      candidate = conflictPath(target, index);
    }
    fs.copyFileSync(source, candidate);
    summary.conflicts += 1;
  }

  return summary;
}
