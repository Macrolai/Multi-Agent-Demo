import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as policyGet, POST as sandboxPost } from "@/app/api/runs/[id]/sandbox/route";
import { createConversation } from "@/lib/conversations";
import { createDatabase, getDb, resetDbForTests } from "@/lib/db";
import {
  applyRunAcceptanceGate,
  applyTaskAcceptanceGate,
  evaluateTaskCompletionGate,
  listEvidenceForAttempt,
} from "@/lib/evidence";
import { createRun } from "@/lib/runs";
import {
  resolveSandboxPolicy,
  runSandboxCommand,
  sandboxNetworkEnforcement,
  SandboxPolicyError,
} from "@/lib/sandbox";
import { createTaskWorkspace } from "@/lib/workspaces";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

type TestDb = ReturnType<typeof createDatabase>;

afterEach(() => {
  cleanupTempRoots();
  vi.unstubAllEnvs();
});

function setup(db: TestDb) {
  const root = makeTempRoot();
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  const run = createRun(db, conversation.conversation.id, "T6 sandbox");
  const taskId = `task_${randomUUID()}`;
  db.prepare(
    `INSERT INTO task
      (id, run_id, title, assignee_key, status, goal_md, instructions_md,
       acceptance_md, depends_on, purpose, expected_artifacts,
       failure_takeover_key, timeout_ms, sort_order)
     VALUES (?, ?, '沙箱任务', 'mark', 'todo', '目标', '说明', '["完成"]', '[]', '需求',
             '["需求"]', 'macro', 600000, 1)`,
  ).run(taskId, run.id);
  const attemptId = `attempt_${randomUUID()}`;
  db.prepare(
    `INSERT INTO task_attempt
      (id, run_id, task_id, attempt_no, status, worker_id, idempotency_key,
       fencing_token, lease_until, started_at, created_at)
     VALUES (?, ?, ?, 1, 'running', 'worker_sandbox', ?, 1, NULL, ?, ?)`,
  ).run(
    attemptId,
    run.id,
    taskId,
    `idem_${attemptId}`,
    new Date().toISOString(),
    new Date().toISOString(),
  );
  const workspace = createTaskWorkspace(db, {
    runId: run.id,
    taskId,
    attemptId,
    owner: "mark",
    baselineCommit: "sha",
    rootDir: path.join(root, "ws"),
  });
  return { root, run, taskId, attemptId, workspace };
}

function run(
  db: TestDb,
  workspaceId: string,
  command: string,
  args: string[],
  extra: { timeoutMs?: number; kind?: "test" | "build"; cwd?: string } = {},
) {
  return runSandboxCommand(db, {
    workspaceId,
    command,
    args,
    kind: extra.kind ?? "test",
    timeoutMs: extra.timeoutMs,
    cwd: extra.cwd,
    collector: "sandbox-test",
  });
}

describe("T6 sandbox execution", () => {
  it("rejects a command outside the allowlist before spawning anything", async () => {
    const db = createDatabase(":memory:");
    const { attemptId, workspace } = setup(db);

    await expect(run(db, workspace.id, "sh", ["-c", "echo pwned"])).rejects.toMatchObject({
      code: "command_not_allowed",
    });
    await expect(run(db, workspace.id, "/bin/sh", ["-c", "echo pwned"])).rejects.toMatchObject({
      code: "invalid_command",
    });
    expect(listEvidenceForAttempt(db, attemptId)).toHaveLength(0);
  });

  it("rejects a working directory that escapes the workspace", async () => {
    const db = createDatabase(":memory:");
    const { workspace } = setup(db);

    await expect(
      run(db, workspace.id, "node", ["-e", "console.log(1)"], { cwd: "../.." }),
    ).rejects.toBeInstanceOf(SandboxPolicyError);
    await expect(
      run(db, workspace.id, "node", ["-e", "console.log(1)"], { cwd: "/tmp" }),
    ).rejects.toMatchObject({ code: "cwd_outside_workspace" });
  });

  it("runs a whitelisted command inside the workspace and records passed platform evidence", async () => {
    const db = createDatabase(":memory:");
    const { attemptId, workspace } = setup(db);

    const result = await run(db, workspace.id, "node", ["-e", "console.log('hello sandbox')"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("hello sandbox");
    expect(result.result).toBe("passed");

    const evidence = listEvidenceForAttempt(db, attemptId);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({
      kind: "test_output",
      sourceLevel: "platform_fact",
      result: "passed",
      exitCode: 0,
      command: "node -e console.log('hello sandbox')",
      uri: `sandbox:${result.executionId}`,
    });
    expect(evidence[0].content).toContain("hello sandbox");
    expect(evidence[0].metadata).toMatchObject({
      workspaceId: workspace.id,
      timedOut: false,
      stdoutTruncated: false,
    });
  });

  it("keeps a failed command as failed evidence so the completion gate stays blocked", async () => {
    const db = createDatabase(":memory:");
    const { run: testRun, taskId, attemptId, workspace } = setup(db);

    const result = await run(db, workspace.id, "node", ["-e", "process.exit(3)"]);
    expect(result.exitCode).toBe(3);
    expect(result.result).toBe("failed");

    const [evidence] = listEvidenceForAttempt(db, attemptId);
    expect(evidence).toMatchObject({ kind: "test_output", result: "failed", exitCode: 3 });

    db.prepare("UPDATE task SET status = 'done' WHERE id = ?").run(taskId);
    db.prepare("UPDATE run SET status = 'done' WHERE id = ?").run(testRun.id);
    const taskGate = applyTaskAcceptanceGate(db, taskId);
    expect(taskGate?.acceptanceStatus).toBe("blocked");
    expect(taskGate?.issues.map((issue) => issue.code)).toContain("verification_failed");

    const runGate = applyRunAcceptanceGate(db, testRun.id);
    expect(runGate.acceptanceStatus).toBe("blocked");
    expect(evaluateTaskCompletionGate(db, taskId)?.passed).toBe(false);
  });

  it("times out, kills the process and records a failed execution", async () => {
    const db = createDatabase(":memory:");
    const { attemptId, workspace } = setup(db);

    const startedAt = Date.now();
    const result = await run(db, workspace.id, "node", ["-e", "setTimeout(() => {}, 30000)"], {
      timeoutMs: 300,
    });
    const elapsed = Date.now() - startedAt;

    expect(result.timedOut).toBe(true);
    expect(result.result).toBe("failed");
    expect(elapsed).toBeLessThan(10_000);
    expect(listEvidenceForAttempt(db, attemptId)[0]).toMatchObject({
      result: "failed",
      exitCode: null,
    });
  });

  it("caps retained output but keeps the head and the tail", async () => {
    vi.stubEnv("ATOMS_SANDBOX_MAX_OUTPUT_BYTES", "1000");
    const db = createDatabase(":memory:");
    const { workspace } = setup(db);

    const script =
      "process.stdout.write('H'.repeat(4000) + 'MIDDLE' + 'T'.repeat(4000) + 'THE-END')";
    const result = await run(db, workspace.id, "node", ["-e", script]);

    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(1000);
    expect(result.stdout.startsWith("H")).toBe(true);
    expect(result.stdout.endsWith("THE-END")).toBe(true);
    expect(result.stdoutBytes).toBeGreaterThan(result.stdout.length);
  });

  it("scrubs host environment variables and isolates the temp directory", async () => {
    vi.stubEnv("ATOMS_SANDBOX_TEST_SECRET", "must-not-leak");
    const db = createDatabase(":memory:");
    const { workspace } = setup(db);

    const result = await run(db, workspace.id, "node", [
      "-e",
      "console.log(JSON.stringify({secret: process.env.ATOMS_SANDBOX_TEST_SECRET ?? null, tmp: process.env.TMPDIR ?? null}))",
    ]);

    const observed = JSON.parse(result.stdout.trim()) as { secret: string | null; tmp: string | null };
    expect(observed.secret).toBeNull();
    expect(observed.tmp).toBeTruthy();
    expect(observed.tmp?.startsWith(path.resolve(workspace.rootPath))).toBe(false);
  });

  it("does not interpret shell metacharacters in arguments", async () => {
    const db = createDatabase(":memory:");
    const { workspace } = setup(db);
    const canary = path.join(workspace.rootPath, "pwned");

    await run(db, workspace.id, "node", ["-e", "console.log('arg=' + process.argv[1])", `x; touch ${canary}`]);

    expect(fs.existsSync(canary)).toBe(false);
  });

  it.skipIf(sandboxNetworkEnforcement() === "unavailable")(
    "denies outbound network access by default",
    async () => {
      const db = createDatabase(":memory:");
      const { workspace } = setup(db);

      const script = [
        "const socket = require('net').connect({ host: '1.1.1.1', port: 80 });",
        "socket.on('connect', () => process.exit(0));",
        "socket.on('error', () => process.exit(7));",
        "setTimeout(() => process.exit(8), 3000);",
      ].join("");
      const result = await run(db, workspace.id, "node", ["-e", script], { timeoutMs: 6000 });

      expect(result.networkPolicy).toBe("deny");
      expect(["darwin-sandbox-exec", "linux-unshare"]).toContain(result.networkEnforcement);
      expect(result.result).toBe("failed");
      expect(result.exitCode).toBe(7);
    },
  );

  it("exposes the effective policy including the allowlist and network mode", () => {
    const policy = resolveSandboxPolicy({});
    expect(policy.allowedCommands).toContain("node");
    expect(policy.allowedCommands).not.toContain("sh");
    expect(policy.network).toBe("deny");
    expect(policy.timeoutMs).toBeGreaterThan(0);
    expect(policy.maxOutputBytes).toBeGreaterThan(0);
  });
});

describe("T6 sandbox API", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atoms-t6-api-"));
  const previousDbPath = process.env.ATOMS_DB_PATH;

  afterEach(() => {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
    if (previousDbPath === undefined) delete process.env.ATOMS_DB_PATH;
    else process.env.ATOMS_DB_PATH = previousDbPath;
  });

  it("executes a command through the HTTP boundary and persists evidence", async () => {
    process.env.ATOMS_DB_PATH = path.join(root, "sandbox.db");
    resetDbForTests();
    const db = getDb();
    const { run: testRun, taskId, attemptId, workspace } = setup(db);

    const response = await sandboxPost(
      new Request(`http://localhost/api/runs/${testRun.id}/sandbox`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspace_id: workspace.id,
          command: "node",
          args: ["-e", "console.log('via-api')"],
          kind: "test",
        }),
      }),
      { params: Promise.resolve({ id: testRun.id }) },
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      data: { result: string; stdout: string; taskGate: unknown; evidenceId: string };
    };
    expect(payload.data.result).toBe("passed");
    expect(payload.data.stdout).toContain("via-api");
    expect(listEvidenceForAttempt(db, attemptId)).toHaveLength(1);

    const rejected = await sandboxPost(
      new Request(`http://localhost/api/runs/${testRun.id}/sandbox`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspace_id: workspace.id, command: "sh", args: ["-c", "id"] }),
      }),
      { params: Promise.resolve({ id: testRun.id }) },
    );
    expect(rejected.status).toBe(400);
    expect(listEvidenceForAttempt(db, attemptId)).toHaveLength(1);

    const policy = await policyGet(
      new Request(`http://localhost/api/runs/${testRun.id}/sandbox`),
      { params: Promise.resolve({ id: testRun.id }) },
    );
    const policyPayload = (await policy.json()) as { data: { network: string } };
    expect(policyPayload.data.network).toBe("deny");
    // 任务仍未完成，门禁保持 pending 而不是提前 ready。
    const gate = evaluateTaskCompletionGate(db, taskId);
    expect(gate?.acceptanceStatus).toBe("pending");
  });
});
