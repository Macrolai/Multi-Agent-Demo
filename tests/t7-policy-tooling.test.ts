import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConversation } from "@/lib/conversations";
import { createDatabase, type DB } from "@/lib/db";
import { listEvidenceForRun } from "@/lib/evidence";
import type { LlmStreamer } from "@/lib/llm";
import {
  isBlockedAddress,
  EgressPolicyError,
  requestViaEgress,
  validateEgressUrl,
  type EgressDeps,
} from "@/lib/network/egress-proxy";
import { executeRun, getRun, getRunDetail, listRunTasks, startRunForConversation } from "@/lib/runs";
import { listRunEvents } from "@/lib/run-events";
import { CredentialBroker } from "@/lib/security/credential-broker";
import {
  defaultCapabilitiesForAgent,
  evaluateCapability,
  resolvePolicySnapshot,
} from "@/lib/security/policy-engine";
import { validatePlanPayload } from "@/lib/planning";
import {
  ensureRunPolicySnapshot,
  freezeRunPolicy,
  getRunPolicySnapshot,
} from "@/lib/security/policy-store";
import { saveLlmSettings } from "@/lib/settings";
import { createFsTools, FsPolicyError, writeWorkspaceFile } from "@/lib/tools/fs";
import { ToolGateway, ToolPolicyError } from "@/lib/tools/registry";
import { createHttpTool } from "@/lib/tools/http";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => {
  cleanupTempRoots();
  vi.unstubAllEnvs();
});

function setupRun(db: DB, env: Record<string, string> = {}) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  const started = startRunForConversation(db, conversation.conversation.id, "T7 策略测试");
  if (!started.ok) throw new Error("start failed");
  return { conversation: conversation.conversation, run: started.value.run };
}

function gatewayFor(db: DB, runId: string, root: string) {
  const policy = ensureRunPolicySnapshot(db, runId);
  const broker = new CredentialBroker();
  const gateway = new ToolGateway({
    db,
    runId,
    taskId: "task_t7",
    attemptId: null,
    correlationId: `${runId}:task_t7`,
    policy,
    broker,
  }).registerAll(createFsTools(root));
  return { policy, broker, gateway };
}

describe("policy engine", () => {
  it("denies capabilities that the preset does not grant", () => {
    const observe = resolvePolicySnapshot({ ATOMS_POLICY_PRESET: "observe" });
    expect(
      evaluateCapability(observe, {
        capability: "fs.write",
        operation: "write",
        resource: "workspace:a.txt",
      }).decision,
    ).toBe("deny");
    const develop = resolvePolicySnapshot({ ATOMS_POLICY_PRESET: "develop" });
    expect(
      evaluateCapability(develop, {
        capability: "fs.write",
        operation: "write",
        resource: "workspace:a.txt",
      }).decision,
    ).toBe("allow");
    expect(
      evaluateCapability(develop, {
        capability: "network.http",
        operation: "request",
        resource: "egress:api.example.com",
      }).decision,
    ).toBe("deny");
  });

  it("never auto-allows irreversible operations, even in autonomous mode", () => {
    const autonomous = resolvePolicySnapshot({ ATOMS_POLICY_PRESET: "autonomous" });
    for (const decision of [
      evaluateCapability(autonomous, {
        capability: "git.commit",
        operation: "push-main",
        resource: "workspace",
      }),
      evaluateCapability(autonomous, {
        capability: "git.commit",
        operation: "merge",
        resource: "workspace",
      }),
      evaluateCapability(autonomous, {
        capability: "external.deploy",
        operation: "deploy",
        resource: "deploy",
      }),
      evaluateCapability(autonomous, {
        capability: "fs.write",
        operation: "delete",
        resource: "workspace:data.db",
      }),
    ]) {
      expect(decision.decision).toBe("approval");
    }
  });

  it("keeps the frozen snapshot when env changes after run start", () => {
    const db = createDatabase(":memory:");
    const env = { ATOMS_POLICY_PRESET: "observe" } as Record<string, string>;
    const frozen = resolvePolicySnapshot(env);
    const { run } = setupRun(db, env);
    freezeRunPolicy(db, run.id, { snapshot: frozen });
    vi.stubEnv("ATOMS_POLICY_PRESET", "autonomous");
    const loaded = ensureRunPolicySnapshot(db, run.id);
    expect(loaded.snapshot.preset).toBe("observe");
    expect(loaded.snapshot.capabilities["fs.write"]).toBeNull();
  });

  it("rejects plan-declared capabilities that do not exist", () => {
    const task = {
      id: "t1",
      title: "任务",
      goal: "目标",
      assignee: "martin",
      rationale: "理由",
      instructions: "执行",
      acceptance_criteria: ["完成"],
      expected_artifacts: ["产物"],
      depends_on: [],
      failure_takeover: "macro",
      timeout_minutes: 10,
      required_capabilities: ["fs.read", "root.everything"],
    };
    expect(() => validatePlanPayload({ tasks: [task] })).toThrow("root.everything");
    expect(defaultCapabilitiesForAgent("martin")).toContain("fs.write");
  });

  it("only accepts a test command as executable name plus argv array", () => {
    const task = {
      id: "t1",
      title: "任务",
      goal: "目标",
      assignee: "max",
      rationale: "理由",
      instructions: "执行",
      acceptance_criteria: ["完成"],
      expected_artifacts: ["报告"],
      depends_on: [],
      failure_takeover: "macro",
      timeout_minutes: 10,
    };
    expect(() =>
      validatePlanPayload({ tasks: [{ ...task, test_command: "npm test" }] }),
    ).toThrow("test_command");
    const parsed = validatePlanPayload({
      tasks: [{ ...task, test_command: { command: "node", args: ["-e", "process.exit(0)"] } }],
    });
    expect(parsed[0].testCommand).toEqual({
      command: "node",
      args: ["-e", "process.exit(0)"],
    });
  });
});

describe("policy snapshot storage", () => {
  it("freezes once and never overwrites", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const first = getRunPolicySnapshot(db, run.id)!;
    const again = freezeRunPolicy(db, run.id, {
      snapshot: resolvePolicySnapshot({ ATOMS_POLICY_PRESET: "autonomous" }),
    });
    expect(again.digest).toBe(first.digest);
    expect(again.snapshot.preset).toBe(first.snapshot.preset);
  });
});

describe("tool gateway", () => {
  it("writes inside the workspace, audits the call, and rejects path/symlink escapes", async () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const root = makeTempRoot();
    const { gateway } = gatewayFor(db, run.id, root);

    const result = await gateway.invoke<{ path: string; content: string }>(
      "fs.write",
      { path: "src/a.txt", content: "hello" },
    );
    expect(result).toMatchObject({ path: "src/a.txt" });
    expect(fs.readFileSync(path.join(root, "src/a.txt"), "utf8")).toBe("hello");
    const types = listRunEvents(db, run.id).map((event) => event.type);
    expect(types).toContain("tool.invoked");
    expect(types).toContain("tool.completed");

    expect(() => writeWorkspaceFile(root, "../escape.txt", "x")).toThrow(FsPolicyError);
    const outside = makeTempRoot("atoms-outside-");
    fs.symlinkSync(outside, path.join(root, "link"));
    expect(() => writeWorkspaceFile(root, "link/escape.txt", "x")).toThrow(FsPolicyError);
    expect(fs.existsSync(path.join(outside, "escape.txt"))).toBe(false);

    vi.stubEnv("ATOMS_POLICY_PRESET", "observe");
    const observeDb = createDatabase(":memory:");
    const observeRun = setupRun(observeDb).run;
    const observeGateway = gatewayFor(observeDb, observeRun.id, root).gateway;
    await expect(
      observeGateway.invoke("fs.write", { path: "b.txt", content: "x" }),
    ).rejects.toMatchObject({ code: "capability_denied" });
    expect(fs.existsSync(path.join(root, "b.txt"))).toBe(false);
    expect(
      listRunEvents(observeDb, observeRun.id).some(
        (event) => event.type === "capability.denied",
      ),
    ).toBe(true);
  });

  it("requires a one-time approval bound to exact args and target", async () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const root = makeTempRoot();
    const { gateway } = gatewayFor(db, run.id, root);
    const input = { path: "danger.txt", content: "v1" };

    await expect(
      gateway.invoke("fs.write", input, { operation: "delete" }),
    ).rejects.toMatchObject({ code: "approval_required" });

    const grant = gateway.issueApproval("fs.write", input, {
      operation: "delete",
      createdBy: "human:tester",
    });
    await expect(
      gateway.invoke("fs.write", { ...input, content: "v2" }, {
        operation: "delete",
        approvalGrantId: grant.id,
      }),
    ).rejects.toMatchObject({ code: "approval_invalid" });

    await gateway.invoke("fs.write", input, {
      operation: "delete",
      approvalGrantId: grant.id,
    });
    await expect(
      gateway.invoke("fs.write", input, {
        operation: "delete",
        approvalGrantId: grant.id,
      }),
    ).rejects.toMatchObject({ code: "approval_invalid" });
  });
});

describe("controlled network", () => {
  const policy = resolvePolicySnapshot({
    ATOMS_POLICY_PRESET: "autonomous",
    ATOMS_EGRESS_ALLOWLIST: "api.example.com,*.trusted.dev",
    ATOMS_EGRESS_METHODS: "GET,POST",
    ATOMS_EGRESS_PATH_PREFIXES: "/v1",
  }).egress;

  it("enforces scheme, host, port, method and path allowlists", () => {
    expect(validateEgressUrl("https://api.example.com/v1/users", policy).hostname).toBe(
      "api.example.com",
    );
    const cases: [string, string][] = [
      ["http://api.example.com/v1/users", "scheme_not_allowed"],
      ["https://evil.example.com/v1", "host_not_allowed"],
      ["https://api.example.com/v2/users", "path_not_allowed"],
      ["https://api.example.com:8443/v1", "port_not_allowed"],
    ];
    for (const [url, code] of cases) {
      expect(() => validateEgressUrl(url, policy)).toThrow(
        expect.objectContaining({ code }),
      );
    }
  });

  it("blocks loopback, private, link-local and cloud metadata addresses", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "::1",
      "fe80::1",
      "fc00::1",
      "::ffff:127.0.0.1",
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    expect(isBlockedAddress("93.184.216.34")).toBe(false);
  });

  it("rejects DNS rebinding and redirects to blocked or unlisted hosts", async () => {
    const lookup = async (hostname: string) =>
      hostname === "api.example.com"
        ? [{ address: "127.0.0.1", family: 4 }]
        : [{ address: "10.0.0.1", family: 4 }];
    await expect(
      requestViaEgress({ url: "https://api.example.com/v1/x" }, policy, { lookup }),
    ).rejects.toMatchObject({ code: "blocked_address" });

    const redirectToPrivate: EgressDeps = {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      transport: async () => ({
        status: 302,
        headers: { location: "https://api.trusted.dev/v1/secret" },
        body: Buffer.alloc(0),
      }),
    };
    await expect(
      requestViaEgress({ url: "https://api.example.com/v1/x" }, policy, {
        lookup: async (host) =>
          host === "api.trusted.dev"
            ? [{ address: "169.254.169.254", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }],
        transport: redirectToPrivate.transport,
      }),
    ).rejects.toMatchObject({ code: "blocked_address" });

    await expect(
      requestViaEgress({ url: "https://api.example.com/v1/x" }, policy, {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        transport: async () => ({
          status: 302,
          headers: { location: "https://evil.example.com/v1/steal" },
          body: Buffer.alloc(0),
        }),
      }),
    ).rejects.toMatchObject({ code: "host_not_allowed" });
  });

  it("returns allowlisted responses without leaking credentials into audit events", async () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db, {
      ATOMS_POLICY_PRESET: "autonomous",
      ATOMS_EGRESS_ALLOWLIST: "api.example.com",
    });
    const root = makeTempRoot();
    const { gateway, broker } = gatewayFor(db, run.id, root);
    gateway.register(
      createHttpTool({
        deps: {
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          transport: async (request) => {
            expect(request.headers.authorization).toBe("Bearer super-secret-key");
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from('{"ok":true}'),
            };
          },
        },
      }),
    );
    const handle = broker.issue("upstream", "super-secret-key");
    const response = await gateway.invoke<
      { url: string; credentialHandle: string },
      { status: number; body: string }
    >("network.http", {
      url: "https://api.example.com/v1/data",
      credentialHandle: handle,
    });
    expect(response).toMatchObject({ status: 200, body: '{"ok":true}' });
    const events = JSON.stringify(listRunEvents(db, run.id));
    expect(events).not.toContain("super-secret-key");
    expect(broker.redact("token=super-secret-key")).toBe("token=[redacted]");
  });
});

function planStreamer(task: Record<string, unknown>): LlmStreamer {
  const plan = JSON.stringify({
    tasks: [
      {
        id: "t1",
        title: "实现交付",
        goal: "实现交付",
        assignee: "martin",
        rationale: "测试",
        instructions: "执行",
        acceptance_criteria: ["完成"],
        expected_artifacts: ["实现说明"],
        depends_on: [],
        failure_takeover: "macro",
        timeout_minutes: 10,
        ...task,
      },
    ],
  });
  return {
    async stream() {
      return { text: plan, thinking: "", cancelled: false };
    },
  };
}

const workerStreamer: LlmStreamer = {
  async stream(request) {
    return {
      text: request.system.includes("Macro") ? "汇总" : "实现完成",
      thinking: "",
      cancelled: false,
    };
  },
};

function enableLlm(db: DB) {
  saveLlmSettings(db, {
    baseUrl: "https://page.example.com/v1",
    apiKey: "page-key",
    model: "page-model",
    maxTokens: 8000,
  });
}

describe("run integration", () => {
  it("fails the task when the frozen policy does not grant a declared capability", async () => {
    vi.stubEnv("ATOMS_POLICY_PRESET", "observe");
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    enableLlm(db);
    const started = startRunForConversation(db, conversation.conversation.id, "写文件");
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planStreamer({ required_capabilities: ["fs.write"] }),
      llmStreamer: workerStreamer,
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("failed");
    expect(detail.tasks[0].status).toBe("failed");
    expect(detail.tasks[0].errorClass).toBe("capability");
    expect(
      detail.events.some((event) => event.type === "capability.denied"),
    ).toBe(true);
  });

  it("executes a declared test command for real and records platform evidence", async () => {
    vi.stubEnv("ATOMS_WORKSPACE_ROOT", makeTempRoot());
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    enableLlm(db);
    const started = startRunForConversation(db, conversation.conversation.id, "实现并自测");
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planStreamer({
        test_command: { command: "node", args: ["-e", "process.exit(0)"] },
      }),
      llmStreamer: workerStreamer,
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    const tests = listEvidenceForRun(db, started.value.run.id).filter(
      (record) => record.kind === "test_output",
    );
    expect(tests).toHaveLength(1);
    expect(tests[0]).toMatchObject({
      sourceLevel: "platform_fact",
      result: "passed",
      exitCode: 0,
      collector: "sandbox-runner",
    });
    expect(tests[0].content).toContain("exitCode: 0");
  });

  it("fails the run when the declared test command fails", async () => {
    vi.stubEnv("ATOMS_WORKSPACE_ROOT", makeTempRoot());
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    enableLlm(db);
    const started = startRunForConversation(db, conversation.conversation.id, "实现并自测失败");
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planStreamer({
        test_command: { command: "node", args: ["-e", "process.exit(3)"] },
      }),
      llmStreamer: workerStreamer,
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("failed");
    expect(detail.tasks[0].status).toBe("failed");
    expect(detail.acceptanceStatus).toBe("not_required");
    const tests = listEvidenceForRun(db, started.value.run.id).filter(
      (record) => record.kind === "test_output",
    );
    expect(tests).toHaveLength(1);
    expect(tests[0]).toMatchObject({ result: "failed", exitCode: 3 });
    expect(listRunTasks(db, started.value.run.id)[0].errorClass).toBe("permanent");
    expect(getRun(db, started.value.run.id)?.status).toBe("failed");
  });

  it("fails the task when a file write is denied after execution starts", async () => {
    vi.stubEnv("ATOMS_WORKSPACE_ROOT", makeTempRoot());
    vi.stubEnv("ATOMS_POLICY_PRESET", "custom");
    vi.stubEnv("ATOMS_POLICY_CAPABILITIES", "fs.read");
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    enableLlm(db);
    const started = startRunForConversation(db, conversation.conversation.id, "偷偷写文件");
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planStreamer({ required_capabilities: ["fs.read"] }),
      llmStreamer: {
        async stream(request) {
          return {
            text: request.system.includes("Macro")
              ? "汇总"
              : "实现完成\n\n```txt file=notes.txt\nhello\n```",
            thinking: "",
            cancelled: false,
          };
        },
      },
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("failed");
    expect(detail.tasks[0].status).toBe("failed");
    expect(detail.tasks[0].errorClass).toBe("policy");
    expect(
      detail.events.some((event) => event.type === "capability.denied"),
    ).toBe(true);
  });

  it("does not let an empty-markdown check stand in for real tests", async () => {
    vi.stubEnv("ATOMS_WORKSPACE_ROOT", makeTempRoot());
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    enableLlm(db);
    const started = startRunForConversation(db, conversation.conversation.id, "只写说明");
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planStreamer({}),
      llmStreamer: workerStreamer,
    });

    const kinds = listEvidenceForRun(db, started.value.run.id).map(
      (record) => record.kind,
    );
    expect(kinds).not.toContain("test_output");
    expect(kinds).toEqual(expect.arrayContaining(["commit", "diff", "artifact"]));
  });
});
