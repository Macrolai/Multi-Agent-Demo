import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ToolDefinition } from "@/lib/tools/registry";

/**
 * T7：文件工具。所有路径先规范化，再用 realpath 校验真实位置，
 * 阻止 `../`、绝对路径和符号链接逃逸到工作区之外。
 */
export type FsErrorCode =
  | "invalid_path"
  | "path_outside_workspace"
  | "symlink_escape"
  | "protected_path"
  | "not_found"
  | "not_a_file"
  | "too_large";

export class FsPolicyError extends Error {
  readonly code: FsErrorCode;

  constructor(code: FsErrorCode, message: string) {
    super(message);
    this.name = "FsPolicyError";
    this.code = code;
  }
}

export const FS_MAX_READ_BYTES = 512 * 1024;
const PROTECTED_SEGMENTS = new Set([".git", ".atoms-project.json"]);

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/** 沿路径向上找到第一个已存在的祖先，并返回其 realpath。 */
function realpathOfExistingAncestor(candidate: string): string {
  let probe = candidate;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return fs.realpathSync(probe);
}

function assertProtected(relativePath: string): void {
  const segments = relativePath.split(/[\\/]+/);
  for (const segment of segments) {
    if (PROTECTED_SEGMENTS.has(segment)) {
      throw new FsPolicyError("protected_path", `禁止访问受保护路径：${segment}`);
    }
  }
}

/**
 * 解析工作区内路径；返回绝对路径与规范化后的相对路径。
 * 已存在的符号链接一律拒绝，避免 realpath 前后不一致。
 */
export function resolveWorkspacePath(
  rootPath: string,
  relativePath: unknown,
): { absolutePath: string; relativePath: string } {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
    throw new FsPolicyError("invalid_path", "路径必须是非空字符串");
  }
  if (relativePath.includes("\0")) {
    throw new FsPolicyError("invalid_path", "路径不得包含 NUL 字节");
  }
  if (path.isAbsolute(relativePath)) {
    throw new FsPolicyError("invalid_path", "只接受工作区内的相对路径");
  }
  const realRoot = fs.realpathSync(path.resolve(rootPath));
  const candidate = path.resolve(realRoot, relativePath);
  if (!isInside(realRoot, candidate)) {
    throw new FsPolicyError("path_outside_workspace", `路径越出工作区：${relativePath}`);
  }
  const relative = path.relative(realRoot, candidate).split(path.sep).join("/");
  assertProtected(relative);
  if (fs.existsSync(candidate)) {
    const entry = fs.lstatSync(candidate);
    if (entry.isSymbolicLink()) {
      throw new FsPolicyError("symlink_escape", `拒绝访问符号链接：${relative}`);
    }
  }
  // 父目录可能包含符号链接；按真实路径再次确认仍在工作区内。
  const ancestorReal = realpathOfExistingAncestor(candidate);
  if (!isInside(realRoot, ancestorReal)) {
    throw new FsPolicyError("symlink_escape", `路径经由符号链接越出工作区：${relative}`);
  }
  return { absolutePath: candidate, relativePath: relative };
}

export interface ReadFileResult {
  path: string;
  content: string;
  bytes: number;
}

export function readWorkspaceFile(
  rootPath: string,
  relativePath: string,
  maxBytes = FS_MAX_READ_BYTES,
): ReadFileResult {
  const resolved = resolveWorkspacePath(rootPath, relativePath);
  if (!fs.existsSync(resolved.absolutePath)) {
    throw new FsPolicyError("not_found", `文件不存在：${resolved.relativePath}`);
  }
  const stat = fs.statSync(resolved.absolutePath);
  if (!stat.isFile()) {
    throw new FsPolicyError("not_a_file", `不是普通文件：${resolved.relativePath}`);
  }
  if (stat.size > maxBytes) {
    throw new FsPolicyError(
      "too_large",
      `文件 ${resolved.relativePath} 超过读取上限 ${maxBytes} 字节`,
    );
  }
  const content = fs.readFileSync(resolved.absolutePath, "utf8");
  return {
    path: resolved.relativePath,
    content,
    bytes: Buffer.byteLength(content, "utf8"),
  };
}

export interface WriteFileResult {
  path: string;
  bytes: number;
}

/** 原子写入；父目录不存在时创建，并在创建后重新校验真实路径。 */
export function writeWorkspaceFile(
  rootPath: string,
  relativePath: string,
  content: string,
  maxBytes = 2 * 1024 * 1024,
): WriteFileResult {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > maxBytes) {
    throw new FsPolicyError("too_large", `写入内容超过上限 ${maxBytes} 字节`);
  }
  const resolved = resolveWorkspacePath(rootPath, relativePath);
  const realRoot = fs.realpathSync(path.resolve(rootPath));
  fs.mkdirSync(path.dirname(resolved.absolutePath), { recursive: true });
  const parentReal = fs.realpathSync(path.dirname(resolved.absolutePath));
  if (!isInside(realRoot, parentReal)) {
    throw new FsPolicyError("symlink_escape", "父目录解析后越出工作区");
  }
  const temporary = `${resolved.absolutePath}.tmp-${randomUUID()}`;
  fs.writeFileSync(temporary, content, { encoding: "utf8" });
  fs.renameSync(temporary, resolved.absolutePath);
  return { path: resolved.relativePath, bytes };
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface SearchResult {
  matches: SearchMatch[];
  truncated: boolean;
}

const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", ".next"]);

/** 在工作区内做有上限的文本搜索，跳过符号链接与大目录。 */
export function searchWorkspaceFiles(
  rootPath: string,
  query: string,
  options: { maxResults?: number; maxFileBytes?: number } = {},
): SearchResult {
  if (typeof query !== "string" || query.length === 0) {
    throw new FsPolicyError("invalid_path", "搜索关键字不能为空");
  }
  const maxResults = Math.min(Math.max(options.maxResults ?? 50, 1), 200);
  const maxFileBytes = options.maxFileBytes ?? FS_MAX_READ_BYTES;
  const realRoot = fs.realpathSync(path.resolve(rootPath));
  const needle = query.toLowerCase();
  const matches: SearchMatch[] = [];
  let truncated = false;

  const walk = (directory: string): void => {
    if (truncated) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (truncated) return;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = fs.statSync(absolute);
      if (stat.size > maxFileBytes) continue;
      const relative = path.relative(realRoot, absolute).split(path.sep).join("/");
      const content = fs.readFileSync(absolute, "utf8");
      const lines = content.split("\n");
      for (const [index, line] of lines.entries()) {
        if (!line.toLowerCase().includes(needle)) continue;
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
        matches.push({ path: relative, line: index + 1, text: line.slice(0, 500) });
      }
    }
  };
  walk(realRoot);
  return { matches, truncated };
}

export interface FsToolInput {
  path: string;
}

/** 把工作区文件能力注册为 Tool Gateway 工具（能力校验与审计由网关统一处理）。 */
export function createFsTools(rootPath: string): ToolDefinition<any, any>[] {
  return [
    {
      name: "fs.read",
      capability: "fs.read",
      operation: "read",
      resource: (input) => `workspace:${(input as unknown as FsToolInput).path}`,
      execute: (_context, input) => {
        const { path: filePath } = input as FsToolInput;
        return readWorkspaceFile(rootPath, filePath);
      },
    },
    {
      name: "fs.write",
      capability: "fs.write",
      operation: "write",
      resource: (input) => `workspace:${(input as unknown as FsToolInput).path}`,
      execute: (_context, input) => {
        const { path: filePath, content } = input as FsToolInput & { content: string };
        return writeWorkspaceFile(rootPath, filePath, content);
      },
    },
    {
      name: "fs.search",
      capability: "fs.read",
      operation: "search",
      resource: () => "workspace",
      execute: (_context, input) => {
        const { query } = input as { query: string };
        return searchWorkspaceFiles(rootPath, query);
      },
    },
  ];
}
