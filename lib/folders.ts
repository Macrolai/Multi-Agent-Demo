import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DB } from "@/lib/db";

export type FolderErrorCode =
  | "folder_required"
  | "relative_path"
  | "path_not_found"
  | "not_a_directory"
  | "not_writable"
  | "outside_allowed_roots"
  | "system_directory"
  | "already_bound"
  | "marker_conflict";

export interface FolderError {
  code: FolderErrorCode;
  message: string;
}

export interface FolderMarker {
  schema?: number;
  project_id?: string;
  project_name?: string;
  marker_id?: string;
  created_at?: string;
}

export interface FolderCheck {
  ok: boolean;
  /** The path exactly as supplied. */
  path: string;
  /** Normalized absolute path (realpath) when it resolved. */
  realPath: string | null;
  writable: boolean;
  insideAllowedRoot: boolean;
  marker: { exists: boolean; projectId: string | null };
  errors: FolderError[];
}

import type { FolderStatus } from "@/lib/folder-status";

export type { FolderStatus } from "@/lib/folder-status";

const SYSTEM_DIRECTORIES = [
  "/System",
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/dev",
  "/private/etc",
  "C:\\Windows",
  "C:\\Program Files",
];

export const MARKER_FILE = ".atoms-project.json";

/** Allowed roots from ATOMS_ALLOWED_ROOTS (comma separated), defaulting to the user's home. */
export function allowedRootsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.ATOMS_ALLOWED_ROOTS;
  const roots = (raw === undefined ? [os.homedir()] : raw.split(","))
    .map((root) => root.trim())
    .filter(Boolean)
    .map((root) => {
      try {
        return fs.realpathSync(root);
      } catch {
        return path.resolve(root);
      }
    });
  return Array.from(new Set(roots));
}

function isInside(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function systemDirectoryRealPaths(): string[] {
  return SYSTEM_DIRECTORIES.map((dir) => {
    try {
      return fs.realpathSync(/* turbopackIgnore: true */ dir);
    } catch {
      return dir;
    }
  });
}

export function probeWritable(dir: string): boolean {
  const probe = path.join(dir, `.atoms-write-test-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(probe, "x");
    fs.unlinkSync(probe);
    return true;
  } catch {
    try {
      fs.unlinkSync(probe);
    } catch {
      // best effort cleanup
    }
    return false;
  }
}

export function readMarker(folderPath: string): FolderMarker | null {
  try {
    const raw = fs.readFileSync(path.join(folderPath, MARKER_FILE), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as FolderMarker) : null;
  } catch {
    return null;
  }
}

export function writeMarker(
  folderPath: string,
  marker: Required<FolderMarker>,
): void {
  fs.writeFileSync(
    path.join(folderPath, MARKER_FILE),
    `${JSON.stringify(marker, null, 2)}\n`,
    "utf8",
  );
}

export function deleteMarker(folderPath: string): void {
  try {
    fs.unlinkSync(path.join(folderPath, MARKER_FILE));
  } catch {
    // marker already gone
  }
}

export interface ValidateFolderOptions {
  db: DB;
  allowedRoots?: string[];
  /** Ignore this project when checking "already bound" / marker ownership (rebind). */
  ignoreProjectId?: string;
}

export function validateFolderPath(
  rawPath: string,
  { db, allowedRoots = allowedRootsFromEnv(), ignoreProjectId }: ValidateFolderOptions,
): FolderCheck {
  const supplied = rawPath.trim();
  const errors: FolderError[] = [];
  const result: FolderCheck = {
    ok: false,
    path: supplied,
    realPath: null,
    writable: false,
    insideAllowedRoot: false,
    marker: { exists: false, projectId: null },
    errors,
  };

  if (!supplied) {
    errors.push({ code: "folder_required", message: "请选择项目文件夹" });
    return result;
  }
  if (!path.isAbsolute(supplied)) {
    errors.push({ code: "relative_path", message: "请使用绝对路径" });
    return result;
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(supplied);
  } catch {
    errors.push({ code: "path_not_found", message: "路径不存在" });
    return result;
  }
  result.realPath = realPath;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    errors.push({ code: "path_not_found", message: "路径不存在" });
    return result;
  }
  if (!stat.isDirectory()) {
    errors.push({ code: "not_a_directory", message: "这不是一个文件夹" });
    return result;
  }

  if (systemDirectoryRealPaths().some((dir) => isInside(realPath, dir))) {
    errors.push({ code: "system_directory", message: "不能绑定系统目录" });
  }

  result.insideAllowedRoot = allowedRoots.some((root) => isInside(realPath, root));
  if (!result.insideAllowedRoot) {
    errors.push({
      code: "outside_allowed_roots",
      message: "该路径不在允许范围内",
    });
  }

  result.writable = probeWritable(realPath);
  if (!result.writable) {
    errors.push({
      code: "not_writable",
      message: "没有写入权限，请选择其他文件夹或修改权限",
    });
  }

  const bound = db
    .prepare("SELECT id, name FROM project WHERE folder_path = ? AND id != ?")
    .get(realPath, ignoreProjectId ?? "") as { id: string; name: string } | undefined;
  if (bound) {
    errors.push({
      code: "already_bound",
      message: `该文件夹已绑定到项目「${bound.name}」`,
    });
  }

  const marker = readMarker(realPath);
  result.marker = {
    exists: marker !== null,
    projectId: marker?.project_id ?? null,
  };
  if (marker && marker.project_id && marker.project_id !== ignoreProjectId) {
    errors.push({
      code: "marker_conflict",
      message: "该文件夹属于其他项目",
    });
  }

  result.ok = errors.length === 0;
  return result;
}

export interface VerifyProjectInput {
  folder_path: string;
  folder_marker_id: string;
}

/** Re-check a bound project folder per plan §5.4. Never throws. */
export function verifyProjectFolder(
  project: VerifyProjectInput,
  allowedRoots: string[] = allowedRootsFromEnv(),
): FolderStatus {
  if (!project.folder_path) return "unbound";

  let realPath: string;
  try {
    realPath = fs.realpathSync(project.folder_path);
  } catch {
    return "missing";
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return "missing";
  }
  if (!stat.isDirectory()) return "missing";

  if (systemDirectoryRealPaths().some((dir) => isInside(realPath, dir))) {
    return "outside_root";
  }
  if (!allowedRoots.some((root) => isInside(realPath, root))) {
    return "outside_root";
  }
  if (!probeWritable(realPath)) return "not_writable";

  const marker = readMarker(realPath);
  if (!marker || marker.marker_id !== project.folder_marker_id) {
    return "replaced";
  }
  return "ok";
}
