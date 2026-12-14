import { getDb } from "@/lib/db";
import { applyRunAcceptanceGate, applyTaskAcceptanceGate } from "@/lib/evidence";
import { fail, ok, readJson } from "@/lib/http";
import { getRun } from "@/lib/runs";
import {
  resolveSandboxPolicy,
  runSandboxCommand,
  sandboxNetworkEnforcement,
  SandboxPolicyError,
  type SandboxEvidenceKind,
} from "@/lib/sandbox";
import { getWorkspace } from "@/lib/workspaces";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** T6：返回当前生效的命令白名单、超时与网络策略，便于调用方构造请求。 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!getRun(getDb(), id)) return fail("run_not_found", "执行不存在", 404);
  const policy = resolveSandboxPolicy();
  return ok({
    allowedCommands: policy.allowedCommands,
    timeoutMs: policy.timeoutMs,
    maxTimeoutMs: policy.maxTimeoutMs,
    maxOutputBytes: policy.maxOutputBytes,
    network: policy.network,
    networkEnforcement: sandboxNetworkEnforcement(),
  });
}

/**
 * 在任务隔离工作区内执行白名单命令，并把退出码/输出作为平台事实写入证据账本。
 * 策略拒绝发生在启动进程之前；执行结果会立即刷新 Task/Run 验收门禁。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  if (!getRun(db, id)) return fail("run_not_found", "执行不存在", 404);

  const body = (await readJson(request)) ?? {};
  const workspaceId = body.workspace_id;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) {
    return fail("invalid_sandbox_request", "workspace_id 为必填字段", 400);
  }
  const workspace = getWorkspace(db, workspaceId);
  // 工作区属于其他 Run 时同样按不存在处理，避免跨 Run 探测。
  if (!workspace || workspace.runId !== id) {
    return fail("workspace_not_found", "隔离工作区不存在", 404);
  }
  if (typeof body.command !== "string") {
    return fail("invalid_sandbox_request", "command 为必填字段", 400);
  }
  if (body.args !== undefined && !Array.isArray(body.args)) {
    return fail("invalid_sandbox_request", "args 必须是数组", 400);
  }
  const kind: SandboxEvidenceKind = body.kind === "build" ? "build" : "test";

  try {
    const execution = await runSandboxCommand(db, {
      workspaceId: workspace.id,
      command: body.command,
      args: Array.isArray(body.args) ? (body.args as string[]) : [],
      kind,
      timeoutMs: typeof body.timeout_ms === "number" ? body.timeout_ms : undefined,
      cwd: typeof body.cwd === "string" ? body.cwd : undefined,
      collector: typeof body.collector === "string" ? body.collector : "sandbox-runner",
      correlationId:
        typeof body.correlation_id === "string" ? body.correlation_id : null,
      evidenceKey: typeof body.evidence_key === "string" ? body.evidence_key : null,
    });
    const taskGate = applyTaskAcceptanceGate(db, workspace.taskId);
    const runGate = applyRunAcceptanceGate(db, id);
    return ok({ ...execution, taskGate, runGate });
  } catch (error) {
    if (error instanceof SandboxPolicyError) {
      return fail(error.code, error.message, 400, { issues: error.issues });
    }
    throw error;
  }
}
