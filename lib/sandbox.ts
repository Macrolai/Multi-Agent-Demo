import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DB } from "@/lib/db";
import { recordEvidence } from "@/lib/evidence";
import { getWorkspace, type TaskWorkspace } from "@/lib/workspaces";

/**
 * T6：真实 sandbox 执行能力（最小纵向切片）。
 *
 * 命令在 Attempt 的隔离工作区内、以清洗后的环境变量执行：
 * - 不经过 shell，参数按数组直传，shell 元字符不会被解释；
 * - 命令必须命中白名单，cwd 必须位于工作区内；
 * - 默认拒绝网络，macOS 用 sandbox-exec、Linux 用 unshare 强制；
 * - 墙钟超时后杀死整个进程组，stdout/stderr 按字节封顶并保留头尾；
 * - 退出码、信号、耗时、截断状态与输出自动写入 T4 证据账本（platform_fact）。
 *
 * 已知边界：内存/CPU 的硬限额需要 cgroup/rlimit，不在本切片范围；这里通过超时、
 * 输出上限、进程组终止与环境清洗提供执行级资源约束。
 */
export const SANDBOX_TRUNCATION_MARKER = "\n…[truncated]…\n";

const DEFAULT_ALLOWED_COMMANDS = [
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "python",
  "python3",
  "pytest",
  "go",
  "cargo",
  "make",
  "tsc",
  "vitest",
  "jest",
];

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_OUTPUT_BYTES = 12_000;
const MIN_TIMEOUT_MS = 100;
const MAX_OUTPUT_BYTES_CEILING = 32_000;
const NETWORK_DENY_PROFILE = "(version 1)(allow default)(deny network*)";

export type SandboxNetworkPolicy = "deny" | "allow";
export type SandboxNetworkMechanism =
  | "darwin-sandbox-exec"
  | "linux-unshare"
  | "unavailable";
export type SandboxNetworkEnforcement = SandboxNetworkMechanism | "none";
export type SandboxEvidenceKind = "test" | "build";

export interface SandboxPolicy {
  allowedCommands: string[];
  timeoutMs: number;
  maxTimeoutMs: number;
  maxOutputBytes: number;
  network: SandboxNetworkPolicy;
}

export type SandboxIssueCode =
  | "invalid_command"
  | "command_not_allowed"
  | "invalid_arguments"
  | "cwd_outside_workspace"
  | "cwd_not_found"
  | "network_isolation_unavailable";

export class SandboxPolicyError extends Error {
  readonly code: SandboxIssueCode;
  readonly issues: string[];

  constructor(code: SandboxIssueCode, message: string, issues: string[] = []) {
    super(message);
    this.name = "SandboxPolicyError";
    this.code = code;
    this.issues = issues;
  }
}

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

/** 读取执行策略；调用方可直接读取用于展示或覆盖。 */
export function resolveSandboxPolicy(
  env: Record<string, string | undefined> = process.env,
): SandboxPolicy {
  const configured = env.ATOMS_SANDBOX_ALLOWED_COMMANDS;
  const allowedCommands = (configured === undefined
    ? DEFAULT_ALLOWED_COMMANDS
    : configured.split(",")
  )
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const maxTimeoutMs = clampInt(
    env.ATOMS_SANDBOX_MAX_TIMEOUT_MS,
    DEFAULT_MAX_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    DEFAULT_MAX_TIMEOUT_MS,
  );
  return {
    allowedCommands,
    timeoutMs: clampInt(
      env.ATOMS_SANDBOX_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS,
      MIN_TIMEOUT_MS,
      maxTimeoutMs,
    ),
    maxTimeoutMs,
    maxOutputBytes: clampInt(
      env.ATOMS_SANDBOX_MAX_OUTPUT_BYTES,
      DEFAULT_MAX_OUTPUT_BYTES,
      512,
      MAX_OUTPUT_BYTES_CEILING,
    ),
    network: env.ATOMS_SANDBOX_NETWORK === "allow" ? "allow" : "deny",
  };
}

let cachedNetworkEnforcement: SandboxNetworkMechanism | null = null;

/** 无特权用户命名空间未必可用；探测失败时按 unavailable 处理，让 deny 策略 fail closed。 */
function canCreateNetworkNamespace(unshare: string): boolean {
  try {
    execFileSync(unshare, ["-n", "true"], {
      timeout: 1_000,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

/** 解析并缓存可用的强隔离手段；deny 策略在无手段时 fail closed。 */
export function sandboxNetworkEnforcement(): SandboxNetworkMechanism {
  if (cachedNetworkEnforcement) return cachedNetworkEnforcement;
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) {
    cachedNetworkEnforcement = "darwin-sandbox-exec";
  } else if (process.platform === "linux") {
    const unshare = ["/usr/bin/unshare", "/bin/unshare"].find((candidate) =>
      fs.existsSync(candidate),
    );
    cachedNetworkEnforcement =
      unshare && canCreateNetworkNamespace(unshare) ? "linux-unshare" : "unavailable";
  } else {
    cachedNetworkEnforcement = "unavailable";
  }
  return cachedNetworkEnforcement;
}

/** 重置探测缓存；仅测试使用。 */
export function resetSandboxProbeForTests(): void {
  cachedNetworkEnforcement = null;
}

interface SandboxInvocation {
  file: string;
  args: string[];
  enforcement: SandboxNetworkEnforcement;
}

function buildInvocation(
  command: string,
  args: string[],
  policy: SandboxPolicy,
): SandboxInvocation {
  if (policy.network === "allow") {
    return { file: command, args, enforcement: "none" };
  }
  const enforcement = sandboxNetworkEnforcement();
  if (enforcement === "darwin-sandbox-exec") {
    return {
      file: "/usr/bin/sandbox-exec",
      args: ["-p", NETWORK_DENY_PROFILE, command, ...args],
      enforcement,
    };
  }
  if (enforcement === "linux-unshare") {
    const unshare = fs.existsSync("/usr/bin/unshare") ? "/usr/bin/unshare" : "/bin/unshare";
    return {
      file: unshare,
      args: ["-n", "--", command, ...args],
      enforcement,
    };
  }
  throw new SandboxPolicyError(
    "network_isolation_unavailable",
    "当前平台无法强制网络隔离；如确需联网请显式设置 ATOMS_SANDBOX_NETWORK=allow",
    ["network_isolation_unavailable"],
  );
}

function validateCommand(policy: SandboxPolicy, command: unknown): string {
  if (
    typeof command !== "string" ||
    command.length === 0 ||
    command.length > 128 ||
    command.includes("\0") ||
    command.includes("/") ||
    command.includes("\\")
  ) {
    throw new SandboxPolicyError(
      "invalid_command",
      "command 必须是白名单内的可执行文件名，不能包含路径分隔符",
    );
  }
  if (!policy.allowedCommands.includes(command)) {
    throw new SandboxPolicyError(
      "command_not_allowed",
      `命令 ${command} 不在白名单内：${policy.allowedCommands.join(", ")}`,
      ["command_not_allowed"],
    );
  }
  return command;
}

function validateArgs(args: unknown): string[] {
  if (args === undefined) return [];
  if (!Array.isArray(args) || args.length > 256) {
    throw new SandboxPolicyError("invalid_arguments", "args 必须是最多 256 项的字符串数组");
  }
  for (const arg of args) {
    if (typeof arg !== "string" || arg.length > 8192 || arg.includes("\0")) {
      throw new SandboxPolicyError(
        "invalid_arguments",
        "args 每项必须是不超过 8192 字符且不含 NUL 的字符串",
      );
    }
  }
  return args;
}

function resolveCwd(workspace: TaskWorkspace, cwdRelative: string | undefined): string {
  let root: string;
  try {
    root = fs.realpathSync(path.resolve(workspace.rootPath));
  } catch {
    throw new SandboxPolicyError("cwd_not_found", "隔离工作区目录不存在");
  }
  let target: string;
  try {
    target = fs.realpathSync(cwdRelative ? path.resolve(root, cwdRelative) : root);
  } catch {
    throw new SandboxPolicyError("cwd_not_found", `工作目录不存在：${cwdRelative ?? "."}`);
  }
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new SandboxPolicyError(
      "cwd_outside_workspace",
      `工作目录越出隔离工作区：${cwdRelative}`,
      ["cwd_outside_workspace"],
    );
  }
  if (!fs.statSync(target).isDirectory()) {
    throw new SandboxPolicyError("cwd_not_found", `工作目录不是目录：${cwdRelative ?? "."}`);
  }
  return target;
}

function sandboxEnv(tmpRoot: string): Record<string, string> {
  fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
  const pathEntries = [
    path.dirname(process.execPath),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return {
    PATH: Array.from(new Set(pathEntries)).join(path.delimiter),
    LANG: process.env.LANG ?? "C.UTF-8",
    TZ: process.env.TZ ?? "UTC",
    TMPDIR: tmpRoot,
    HOME: tmpRoot,
  };
}

interface OutputSink {
  push(chunk: Buffer): void;
  finish(): { text: string; bytes: number; truncated: boolean };
}

function createOutputSink(cap: number): OutputSink {
  const keep = Math.max(1, Math.floor((cap - SANDBOX_TRUNCATION_MARKER.length) / 2));
  let head = "";
  let tail = "";
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk: Buffer) {
      bytes += chunk.length;
      const piece = chunk.toString("utf8");
      if (!truncated) {
        head += piece;
        if (head.length > cap) {
          truncated = true;
          tail = head.slice(head.length - keep);
          head = head.slice(0, keep);
        }
        return;
      }
      tail = (tail + piece).slice(-keep);
    },
    finish() {
      return {
        text: truncated ? `${head}${SANDBOX_TRUNCATION_MARKER}${tail}` : head,
        bytes,
        truncated,
      };
    },
  };
}

function formatCommandLine(command: string, args: string[]): string {
  const line = [command, ...args].join(" ");
  return line.length > 2000 ? `${line.slice(0, 2000)}…` : line;
}

function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    child.kill("SIGKILL");
    return;
  }
  try {
    // 负 pid 表示整个进程组，孙进程也一并终止。
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // 进程已退出
    }
  }
}

export interface RunSandboxCommandInput {
  workspaceId: string;
  command: string;
  args?: string[];
  /** 证据类型：测试或构建；默认测试。 */
  kind?: SandboxEvidenceKind;
  timeoutMs?: number;
  /** 相对工作区根目录；必须落在工作区内。 */
  cwd?: string;
  collector?: string;
  correlationId?: string | null;
  /** 可选幂等键；同一 Attempt 内重复上报同一事实时使用。 */
  evidenceKey?: string | null;
  /** 策略覆盖，仅测试/调用方显式配置使用；缺省读取 process.env。 */
  policy?: SandboxPolicy;
}

export interface SandboxExecution {
  executionId: string;
  workspaceId: string;
  runId: string;
  taskId: string;
  attemptId: string | null;
  command: string;
  args: string[];
  commandLine: string;
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  networkPolicy: SandboxNetworkPolicy;
  networkEnforcement: SandboxNetworkEnforcement;
  result: "passed" | "failed";
  evidenceId: string;
}

function renderEvidenceContent(execution: Omit<SandboxExecution, "evidenceId">): string {
  return [
    `$ ${execution.commandLine}`,
    `cwd: ${execution.cwd}`,
    `exitCode: ${execution.exitCode === null ? "null" : execution.exitCode}`,
    `signal: ${execution.signal ?? "null"}`,
    `timedOut: ${execution.timedOut}`,
    `durationMs: ${execution.durationMs}`,
    `network: ${execution.networkPolicy}`,
    "--- stdout ---",
    execution.stdout,
    "--- stderr ---",
    execution.stderr,
  ].join("\n");
}

/**
 * 在工作区内执行一个白名单命令，并把执行事实写入证据账本。
 * 策略拒绝发生在启动进程之前，因此不会留下半条证据。
 */
export async function runSandboxCommand(
  db: DB,
  input: RunSandboxCommandInput,
): Promise<SandboxExecution> {
  const workspace = getWorkspace(db, input.workspaceId);
  if (!workspace) {
    throw new SandboxPolicyError("cwd_not_found", `隔离工作区不存在：${input.workspaceId}`);
  }
  const policy = input.policy ?? resolveSandboxPolicy();
  const command = validateCommand(policy, input.command);
  const args = validateArgs(input.args);
  const cwd = resolveCwd(workspace, input.cwd);
  const relativeCwd = path.relative(fs.realpathSync(workspace.rootPath), cwd) || ".";
  const timeoutMs = Math.min(
    Math.max(input.timeoutMs ?? policy.timeoutMs, MIN_TIMEOUT_MS),
    policy.maxTimeoutMs,
  );
  const invocation = buildInvocation(command, args, policy);
  const kind: SandboxEvidenceKind = input.kind === "build" ? "build" : "test";
  const commandLine = formatCommandLine(command, args);
  const executionId = `sbx_${randomUUID()}`;
  const env = sandboxEnv(path.join(os.tmpdir(), "atoms-sandbox", executionId));
  const stdoutSink = createOutputSink(policy.maxOutputBytes);
  const stderrSink = createOutputSink(policy.maxOutputBytes);
  const startedAt = Date.now();

  const outcome = await new Promise<{
    code: number | null;
    signal: string | null;
    timedOut: boolean;
    spawnError: string | null;
  }>((resolve) => {
    let settled = false;
    let timedOut = false;
    let spawnError: string | null = null;
    let timer: NodeJS.Timeout | null = null;

    const child: ChildProcess = spawn(invocation.file, invocation.args, {
      cwd,
      env: env as NodeJS.ProcessEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, signal, timedOut, spawnError });
    };

    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => stdoutSink.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrSink.push(chunk));
    child.on("error", (error) => {
      spawnError = error.message;
      stderrSink.push(Buffer.from(`spawn error: ${error.message}`));
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });

  try {
    fs.rmSync(env.TMPDIR, { recursive: true, force: true });
  } catch {
    // 清理失败不影响执行事实。
  }

  const stdout = stdoutSink.finish();
  const stderr = stderrSink.finish();
  const durationMs = Date.now() - startedAt;
  const passed =
    !outcome.timedOut && outcome.spawnError === null && outcome.code === 0;
  const execution: Omit<SandboxExecution, "evidenceId"> = {
    executionId,
    workspaceId: workspace.id,
    runId: workspace.runId,
    taskId: workspace.taskId,
    attemptId: workspace.attemptId,
    command,
    args,
    commandLine,
    cwd: relativeCwd,
    exitCode: outcome.code,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    durationMs,
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutBytes: stdout.bytes,
    stderrBytes: stderr.bytes,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    networkPolicy: policy.network,
    networkEnforcement: invocation.enforcement,
    result: passed ? "passed" : "failed",
  };

  const evidence = recordEvidence(db, {
    runId: workspace.runId,
    taskId: workspace.taskId,
    attemptId: workspace.attemptId,
    kind: kind === "build" ? "build_output" : "test_output",
    sourceLevel: "platform_fact",
    result: execution.result,
    collector: input.collector ?? "sandbox-runner",
    command: commandLine,
    exitCode: execution.exitCode,
    summary: `${kind === "build" ? "构建" : "测试"}命令${
      passed ? "通过" : "失败"
    }（exit ${execution.exitCode ?? execution.signal ?? "unknown"}）`,
    content: renderEvidenceContent(execution),
    uri: `sandbox:${executionId}`,
    metadata: {
      executionId,
      workspaceId: workspace.id,
      cwd: relativeCwd,
      durationMs,
      timeoutMs,
      timedOut: execution.timedOut,
      signal: execution.signal,
      spawnError: outcome.spawnError,
      stdoutBytes: execution.stdoutBytes,
      stderrBytes: execution.stderrBytes,
      stdoutTruncated: execution.stdoutTruncated,
      stderrTruncated: execution.stderrTruncated,
      networkPolicy: execution.networkPolicy,
      networkEnforcement: execution.networkEnforcement,
    },
    evidenceKey: input.evidenceKey ?? null,
    correlationId: input.correlationId ?? null,
  });

  return { ...execution, evidenceId: evidence.id };
}
