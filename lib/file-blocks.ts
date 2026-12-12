/**
 * Agent 交付代码文件的约定：带 `file=<相对路径>` 的代码块。
 *
 * 例如：
 *   ```python file=crawl_github_trending.py
 *   print("hi")
 *   ```
 *
 * 只有带 `file=` 的代码块会被交付；普通代码块仍只作为说明展示。
 * 交付严格按声明保真：目录、文件名、扩展名与大小写都不改写；无扩展名保持无扩展名。
 * 未闭合的 `file=` 围栏、非法/歧义路径与平台保留路径都会被显式拒绝，
 * 由调用方把整次交付标记为失败，避免写入半截内容或错误文件。
 */
export interface FileBlock {
  path: string;
  content: string;
}

export type FileBlockErrorCode =
  | "unclosed_file_block"
  | "invalid_path"
  | "reserved_path"
  | "path_conflict";

export interface FileBlockError {
  code: FileBlockErrorCode;
  message: string;
  path?: string;
}

export interface FileBlockParseResult {
  blocks: FileBlock[];
  errors: FileBlockError[];
}

/** 平台维护的绑定标记：任何大小写变体都不允许被 Agent 覆盖。 */
const RESERVED_MARKER = ".atoms-project.json";
/** `.git` 目录（含大小写变体）一律拒绝，避免破坏仓库元数据。 */
const RESERVED_DIRECTORY = ".git";

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FILE_DIRECTIVE_RE = /(?:^|\s)file=(?:"([^"]*)"|'([^']*)'|([^\s]+))/;

function fileDirective(info: string): string | null {
  const match = info.match(FILE_DIRECTIVE_RE);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

function pathError(raw: string): FileBlockError | null {
  if (!raw.trim()) return { code: "invalid_path", message: "文件路径为空" };
  if (raw !== raw.trim()) {
    return {
      code: "invalid_path",
      message: `文件路径首尾不能有空白（声明为 ${JSON.stringify(raw)}）`,
    };
  }
  const value = raw;
  if (value.includes("\0") || value.includes("\\")) {
    return { code: "invalid_path", message: `文件路径不合法：${raw}` };
  }
  if (pathIsAbsolute(value)) {
    return { code: "invalid_path", message: `必须使用项目内相对路径：${raw}` };
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return { code: "invalid_path", message: `文件路径不能包含空段、. 或 ..：${raw}` };
  }
  if (segments.some((segment) => segment.toLowerCase() === RESERVED_DIRECTORY)) {
    return { code: "reserved_path", message: `不能写入 .git 目录：${raw}` };
  }
  if (segments.some((segment) => segment.toLowerCase() === RESERVED_MARKER)) {
    return {
      code: "reserved_path",
      message: `不能覆盖平台维护的 ${RESERVED_MARKER}：${raw}`,
    };
  }
  return null;
}

function pathIsAbsolute(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    // Windows UNC 路径
    value.startsWith("//")
  );
}

/**
 * 解析回复中的文件块。完全相同的路径出现多次时以最后一次内容为准（覆盖语义）；
 * 仅大小写不同的路径视为冲突并报错。未闭合的 `file=` 围栏显式报错且不产出该文件，
 * 避免把后续正文当成文件内容。
 */
export function parseFileBlocks(markdown: string): FileBlockParseResult {
  const lines = markdown.split(/\r?\n/);
  const blocks = new Map<string, string>();
  const declaredPaths = new Map<string, string>();
  const errors: FileBlockError[] = [];
  let index = 0;

  while (index < lines.length) {
    const open = lines[index].match(FENCE_RE);
    if (!open) {
      index += 1;
      continue;
    }
    const fence = open[1];
    const marker = fence[0] === "~" ? "~" : "\\u0060";
    const closeRe = new RegExp(`^ {0,3}${marker}{${fence.length},}\\s*$`);
    const declared = fileDirective(open[2] ?? "");
    const body: string[] = [];
    let cursor = index + 1;
    let closed = false;
    while (cursor < lines.length) {
      if (closeRe.test(lines[cursor])) {
        closed = true;
        break;
      }
      body.push(lines[cursor]);
      cursor += 1;
    }

    if (declared !== null) {
      if (!closed) {
        errors.push({
          code: "unclosed_file_block",
          message: `文件块未闭合：${declared}`,
          path: declared,
        });
      } else {
        const invalid = pathError(declared);
        if (invalid) {
          errors.push({ ...invalid, path: declared });
        } else {
          const canonical = declared.toLowerCase();
          const existing = declaredPaths.get(canonical);
          if (existing && existing !== declared) {
            errors.push({
              code: "path_conflict",
              message: `路径仅大小写不同，无法在大小写不敏感的文件系统上区分：${existing} / ${declared}`,
              path: declared,
            });
          } else {
            declaredPaths.set(canonical, declared);
            // 完全相同的路径重复声明时以最后一次内容为准（明确覆盖语义）。
            blocks.set(declared, body.join("\n"));
          }
        }
      }
    }
    index = closed ? cursor + 1 : lines.length;
  }

  return {
    blocks: [...blocks.entries()].map(([blockPath, content]) => ({ path: blockPath, content })),
    errors,
  };
}
