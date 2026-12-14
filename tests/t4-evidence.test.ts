import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as evidenceGet, POST as evidencePost } from "@/app/api/runs/[id]/evidence/route";
import { beginTaskAttempt, claimTaskAttempt } from "@/lib/attempts";
import { resetConcurrencyPoolsForTests } from "@/lib/concurrency";
import { createConversation } from "@/lib/conversations";
import { createDatabase, getDb, resetDbForTests } from "@/lib/db";
import { decideRun, requestApproval } from "@/lib/decisions";
import {
  applyRunAcceptanceGate,
  applyTaskAcceptanceGate,
  evaluateTaskCompletionGate,
  EvidenceValidationError,
  getEvidenceChain,
  listEvidenceForRun,
  recordEvidence,
  verifyEvidenceDigest,
} from "@/lib/evidence";
import type { LlmStreamer } from "@/lib/llm";
import { listRunEvents } from "@/lib/run-events";
import { createRun, executeRun, getRunDetail, startRunForConversation } from "@/lib/runs";
import { saveLlmSettings } from "@/lib/settings";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

type TestDb = ReturnType<typeof createDatabase>;

afterEach(() => {
  cleanupTempRoots();
  resetConcurrencyPoolsForTests();
  vi.unstubAllEnvs();
});

function setupRun(db: TestDb) {
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  return { conversation: conversation.conversation, run: createRun(db, conversation.conversation.id, "T4 证据") };
}

function insertTask(
  db: TestDb,
  runId: string,
  overrides: Record<string, unknown> = {},
): string {
  const id = `task_${randomUUID()}`;
  const values = {
    title: "证据任务",
    assignee: "mark",
    goal: "完成证据任务",
    acceptance: JSON.stringify(["覆盖主流程"]),
    requiresApproval: 0,
    sortOrder: 1,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO task
      (id, run_id, title, assignee_key, status, goal_md, instructions_md,
       acceptance_md, depends_on, purpose, expected_artifacts,
       failure_takeover_key, timeout_ms, requires_approval, sort_order)
     VALUES (?, ?, ?, ?, 'todo', ?, '执行说明', ?, '[]', '证据产出', '["证据产出"]',
             'macro', 600000, ?, ?)`,
  ).run(
    id,
    runId,
    values.title,
    values.assignee,
    values.goal,
    values.acceptance,
    values.requiresApproval,
    values.sortOrder,
  );
  return id;
}

function markTaskDone(db: TestDb, taskId: string): void {
  db.prepare("UPDATE task SET status = 'done', version = version + 1 WHERE id = ?").run(taskId);
}

function planTaskPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1",
    title: "梳理需求",
    goal: "梳理需求",
    assignee: "mark",
    rationale: "由产品负责",
    instructions: "输出需求说明",
    acceptance_criteria: ["覆盖主流程"],
    expected_artifacts: ["需求说明"],
    failure_takeover: "macro",
    timeout_minutes: 10,
    depends_on: [],
    ...overrides,
  };
}

function planStreamer(tasks: Record<string, unknown>[]): LlmStreamer {
  return {
    async stream() {
      return { text: JSON.stringify({ tasks }), thinking: "", cancelled: false };
    },
  };
}

function workerStreamer(): LlmStreamer {
  return {
    async stream(request) {
      return {
        text: request.system.includes("Macro") ? "汇总" : "OUTPUT",
        thinking: "",
        cancelled: false,
      };
    },
  };
}

describe("T4 completion gate", () => {
  it("rejects a completion claim that has no platform or independent evidence", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "claim",
      sourceLevel: "agent_claim",
      result: "passed",
      collector: "agent:mark",
      summary: "Agent 只写了已完成",
      content: "已完成",
      evidenceKey: `${run.id}:${taskId}:claim`,
    });
    markTaskDone(db, taskId);

    const gate = evaluateTaskCompletionGate(db, taskId)!;
    expect(gate.passed).toBe(false);
    expect(gate.acceptanceStatus).toBe("blocked");
    expect(gate.issues.map((issue) => issue.code)).toContain("claim_only");

    const applied = applyTaskAcceptanceGate(db, taskId)!;
    expect(applied.acceptanceStatus).toBe("blocked");
    expect(
      db.prepare("SELECT acceptance_status FROM task WHERE id = ?").get(taskId),
    ).toMatchObject({ acceptance_status: "blocked" });
    expect(listRunEvents(db, run.id).some((event) => event.type === "task.acceptance_blocked")).toBe(
      true,
    );

    db.prepare("UPDATE run SET status = 'done'").run();
    const runGate = applyRunAcceptanceGate(db, run.id);
    expect(runGate.acceptanceStatus).toBe("blocked");
    expect(getRunDetail(db, run.id)!.acceptanceStatus).toBe("blocked");
    expect(listRunEvents(db, run.id).some((event) => event.type === "run.acceptance_blocked")).toBe(
      true,
    );
  });

  it("passes with platform facts and preserves the full Run → Task → Attempt chain", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id, { requiresApproval: 1 });
    const attempt = claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_t4" })!;
    beginTaskAttempt(db, attempt.id);

    const base = { runId: run.id, taskId, attemptId: attempt.id, collector: "worker_t4" };
    recordEvidence(db, {
      ...base,
      kind: "commit",
      sourceLevel: "platform_fact",
      result: "info",
      content: "abc123",
      uri: "git:abc123",
      evidenceKey: `${attempt.id}:commit`,
    });
    recordEvidence(db, {
      ...base,
      kind: "test_output",
      sourceLevel: "platform_fact",
      result: "passed",
      command: "npm test",
      exitCode: 0,
      content: "41 files / 357 tests passed",
      evidenceKey: `${attempt.id}:test`,
    });
    recordEvidence(db, {
      runId: run.id,
      taskId,
      attemptId: attempt.id,
      kind: "artifact",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "worker_t4",
      content: "OUTPUT",
      uri: "runs/demo/01-mark.md",
      evidenceKey: `${attempt.id}:artifact`,
    });
    recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "approval",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "human:mika",
      content: "approved",
      evidenceKey: `decision:${taskId}`,
    });
    markTaskDone(db, taskId);

    const gate = evaluateTaskCompletionGate(db, taskId)!;
    expect(gate.passed).toBe(true);
    expect(gate.acceptanceStatus).toBe("ready");
    expect(gate.evidenceCounts).toEqual({
      agent_claim: 0,
      platform_fact: 4,
      independently_verified: 0,
    });

    const chain = getEvidenceChain(db, run.id)!;
    expect(chain.tasks).toHaveLength(1);
    expect(chain.tasks[0].attempts).toHaveLength(1);
    expect(chain.tasks[0].attempts[0].evidence.map((record) => record.kind)).toEqual([
      "commit",
      "test_output",
      "artifact",
    ]);
    expect(chain.tasks[0].evidence.every((record) => record.digestValid)).toBe(true);
    expect(verifyEvidenceDigest(chain.tasks[0].evidence[0])).toBe(true);
  });

  it("keeps conflicting evidence and blocks completion instead of overwriting", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    const claim = recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "claim",
      sourceLevel: "agent_claim",
      result: "passed",
      collector: "agent:mark",
      content: "已完成",
    });
    const claimedPass = recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "test_output",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "agent:mark",
      command: "npm test",
      exitCode: 0,
      content: "all green",
    });
    const independentFail = recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "test_output",
      sourceLevel: "independently_verified",
      result: "failed",
      collector: "verifier:qa",
      command: "npm test",
      exitCode: 1,
      content: "3 failed",
    });
    markTaskDone(db, taskId);

    const gate = evaluateTaskCompletionGate(db, taskId)!;
    expect(gate.passed).toBe(false);
    expect(gate.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["verification_failed", "evidence_conflict"]),
    );
    expect(gate.conflicts.length).toBeGreaterThan(0);

    // 所有原始记录仍在，内容未被覆盖。
    const records = listEvidenceForRun(db, run.id);
    expect(records).toHaveLength(3);
    expect(records.find((record) => record.id === claim.id)?.content).toBe("已完成");
    expect(records.find((record) => record.id === claimedPass.id)?.result).toBe("passed");
    expect(records.find((record) => record.id === independentFail.id)?.result).toBe("failed");
    expect(records.every((record) => verifyEvidenceDigest(record))).toBe(true);
  });

  it("requires independent verification when the acceptance policy raises the level", () => {
    vi.stubEnv("ATOMS_EVIDENCE_MIN_LEVEL", "independently_verified");
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "test_output",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "worker_t4",
      content: "passed",
    });
    markTaskDone(db, taskId);

    let gate = evaluateTaskCompletionGate(db, taskId)!;
    expect(gate.passed).toBe(false);
    expect(gate.issues.map((issue) => issue.code)).toContain("independent_evidence_required");

    recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "test_output",
      sourceLevel: "independently_verified",
      result: "passed",
      collector: "verifier:qa",
      command: "npm test",
      exitCode: 0,
      content: "independent rerun passed",
    });
    gate = evaluateTaskCompletionGate(db, taskId)!;
    expect(gate.passed).toBe(true);
    expect(gate.acceptanceStatus).toBe("ready");
  });
});

describe("T4 evidence ledger persistence", () => {
  it("upgrades a pre-T4 database additively on reopen", () => {
    const root = makeTempRoot("atoms-t4-");
    const dbPath = path.join(root, "atoms.db");
    let db = createDatabase(dbPath);
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    // 模拟 T4 之前的库：没有证据表与两个 acceptance 列。
    db.exec("DROP TABLE evidence_record");
    db.exec("ALTER TABLE run DROP COLUMN acceptance_status");
    db.exec("ALTER TABLE task DROP COLUMN acceptance_status");
    db.close();

    db = createDatabase(dbPath);
    const runColumns = (
      db.prepare("PRAGMA table_info(run)").all() as { name: string }[]
    ).map((column) => column.name);
    const taskColumns = (
      db.prepare("PRAGMA table_info(task)").all() as { name: string }[]
    ).map((column) => column.name);
    expect(runColumns).toContain("acceptance_status");
    expect(taskColumns).toContain("acceptance_status");
    expect(db.prepare("SELECT status FROM task WHERE id = ?").get(taskId)).toMatchObject({
      status: "todo",
    });
    // 旧库升级后可以正常写入证据并评估门禁。
    recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "test_output",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "worker_t4",
      content: "upgraded",
    });
    markTaskDone(db, taskId);
    expect(evaluateTaskCompletionGate(db, taskId)!.passed).toBe(true);
    db.close();
  });

  it("survives a process restart and detects digest tampering", () => {
    const root = makeTempRoot("atoms-t4-");
    const dbPath = path.join(root, "atoms.db");
    let db = createDatabase(dbPath);
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    const record = recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "test_output",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "worker_t4",
      command: "npm run typecheck",
      exitCode: 0,
      content: "no type errors",
      evidenceKey: "restart-key",
    });
    // 同一幂等键重放不新增、也不覆盖原记录。
    const replay = recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "test_output",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "worker_t4",
      content: "different content",
      evidenceKey: "restart-key",
    });
    expect(replay.id).toBe(record.id);
    db.close();

    db = createDatabase(dbPath);
    const restored = listEvidenceForRun(db, run.id);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ id: record.id, exitCode: 0, command: "npm run typecheck" });
    expect(verifyEvidenceDigest(restored[0])).toBe(true);

    db.prepare("UPDATE evidence_record SET content = 'tampered' WHERE id = ?").run(record.id);
    markTaskDone(db, taskId);
    const gate = evaluateTaskCompletionGate(db, taskId)!;
    expect(gate.passed).toBe(false);
    expect(gate.issues.map((issue) => issue.code)).toContain("evidence_digest_mismatch");
    expect(
      getEvidenceChain(db, run.id)!.tasks[0].evidence[0].digestValid,
    ).toBe(false);
    db.close();
  });

  it("records approvals as immutable evidence", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id, { requiresApproval: 1 });
    const decision = requestApproval(db, {
      runId: run.id,
      taskId,
      title: "证据任务",
      agentKey: "mark",
      reason: "需要人工批准",
    });
    const result = decideRun(db, decision.id, { status: "approved", decidedBy: "mika" });
    expect(result.ok).toBe(true);

    const approvals = listEvidenceForRun(db, run.id).filter(
      (record) => record.kind === "approval",
    );
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "human:mika",
      evidenceKey: `decision:${decision.id}`,
    });
    expect(verifyEvidenceDigest(approvals[0])).toBe(true);
    // 重复决策不会重复入账。
    decideRun(db, decision.id, { status: "approved" });
    expect(
      listEvidenceForRun(db, run.id).filter((record) => record.kind === "approval"),
    ).toHaveLength(1);
  });
});

describe("T4 evidence during real execution", () => {
  it("records claim, workspace and artifact evidence and marks the run acceptance-ready", async () => {
    const db = createDatabase(":memory:");
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    const started = startRunForConversation(db, conversation.conversation.id, "完成证据链交付");
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planStreamer([planTaskPayload()]),
      llmStreamer: workerStreamer(),
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    expect(detail.acceptanceStatus).toBe("ready");
    expect(detail.tasks[0].acceptanceStatus).toBe("ready");
    const kinds = detail.evidence.map((record) => record.kind);
    // T7：内容非空检查不再伪装成 test_output；真实测试由沙箱执行后才入账。
    expect(kinds).toEqual(expect.arrayContaining(["claim", "commit", "diff", "artifact"]));
    expect(detail.evidence.every((record) => verifyEvidenceDigest(record))).toBe(true);
    expect(
      detail.evidence.every((record) => record.attemptId === detail.attempts[0].id),
    ).toBe(true);
  });
});

describe("T4 evidence API", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atoms-t4-api-"));
  const previousDbPath = process.env.ATOMS_DB_PATH;

  afterEach(() => {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
    if (previousDbPath === undefined) delete process.env.ATOMS_DB_PATH;
    else process.env.ATOMS_DB_PATH = previousDbPath;
  });

  it("returns the evidence chain and accepts independently verified evidence", async () => {
    process.env.ATOMS_DB_PATH = path.join(root, "api.db");
    resetDbForTests();
    const db = getDb();
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    db.prepare("UPDATE run SET status = 'done'").run();
    markTaskDone(db, taskId);

    const post = await evidencePost(
      new Request(`http://localhost/api/runs/${run.id}/evidence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task_id: taskId,
          kind: "build_output",
          source_level: "independently_verified",
          result: "passed",
          collector: "verifier:ci",
          command: "npm run build",
          exit_code: 0,
          content: "build succeeded",
          evidence_key: "api-build",
        }),
      }),
      { params: Promise.resolve({ id: run.id }) },
    );
    expect(post.status).toBe(200);
    const posted = (await post.json()) as {
      data: { record: { sourceLevel: string }; runGate: { acceptanceStatus: string } };
    };
    expect(posted.data.record.sourceLevel).toBe("independently_verified");
    expect(posted.data.runGate.acceptanceStatus).toBe("ready");

    const get = await evidenceGet(
      new Request(`http://localhost/api/runs/${run.id}/evidence`),
      { params: Promise.resolve({ id: run.id }) },
    );
    expect(get.status).toBe(200);
    const chain = (await get.json()) as {
      data: { acceptanceStatus: string; tasks: { evidence: { kind: string; digestValid: boolean }[] }[] };
    };
    expect(chain.data.acceptanceStatus).toBe("ready");
    expect(chain.data.tasks[0].evidence[0]).toMatchObject({
      kind: "build_output",
      digestValid: true,
    });

    const invalid = await evidencePost(
      new Request(`http://localhost/api/runs/${run.id}/evidence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "not-a-kind", source_level: "platform_fact", collector: "x" }),
      }),
      { params: Promise.resolve({ id: run.id }) },
    );
    expect(invalid.status).toBe(400);
  });
});

describe("T4 evidence validation", () => {
  it("rejects evidence that points at a task from another run", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const { run: otherRun } = setupRun(db);
    const foreignTask = insertTask(db, otherRun.id);
    expect(() =>
      recordEvidence(db, {
        runId: run.id,
        taskId: foreignTask,
        kind: "test_output",
        sourceLevel: "platform_fact",
        collector: "worker_t4",
      }),
    ).toThrow(EvidenceValidationError);
  });
});
