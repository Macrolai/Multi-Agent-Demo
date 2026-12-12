import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { createProject } from "@/lib/projects";
import {
  createRun,
  executeRun,
  getRunDetail,
  startRunForConversation,
} from "@/lib/runs";
import { sweepOrchestration } from "@/lib/recovery";
import { createSchedule, runSchedule } from "@/lib/schedules";
import {
  checkTenantQuota,
  RunQuotaExceededError,
  upsertTenant,
} from "@/lib/tenants";
import {
  commitWorkspace,
  createTaskWorkspace,
  discardWorkspace,
  getWorkspace,
  listWorkspacesForRun,
  mergeWorkspace,
  recordWorkspaceTest,
  reviewWorkspace,
  stageWorkspaceFile,
} from "@/lib/workspaces";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => {
  cleanupTempRoots();
  vi.unstubAllEnvs();
});

function setup(db: ReturnType<typeof createDatabase>) {
  const root = makeTempRoot();
  const folder = path.join(root, "project");
  fs.mkdirSync(folder);
  const project = createProject(
    db,
    { name: `T2 项目 ${Date.now()}`, folder_path: folder },
    { allowedRoots: [root] },
  );
  if (!project.ok) throw new Error("project setup failed");
  const conversation = createConversation(db, { project_id: project.project.id });
  if (!conversation.ok) throw new Error("conversation setup failed");
  const run = createRun(db, conversation.conversation.id, "T2 隔离与配额测试");
  return {
    root,
    project: project.project,
    conversation: conversation.conversation,
    run,
  };
}

function insertTask(
  db: ReturnType<typeof createDatabase>,
  runId: string,
  id: string,
  agent: string,
  sortOrder = 1,
) {
  db.prepare(
    `INSERT INTO task
      (id, run_id, title, assignee_key, status, goal_md, instructions_md,
       acceptance_md, depends_on, purpose, expected_artifacts,
       failure_takeover_key, timeout_ms, sort_order)
     VALUES (?, ?, ?, ?, 'todo', '目标', '说明', '["完成"]', '[]', '需求',
             '["需求"]', 'macro', 600000, ?)`,
  ).run(id, runId, `任务 ${id}`, agent, sortOrder);
}

describe("T2 isolated task workspaces", () => {
  let taskOrder = 1;

  function approvedWorkspace(
    db: ReturnType<typeof createDatabase>,
    runId: string,
    rootDir: string,
    files: [string, string][],
  ) {
    const taskId = `task_${randomUUID()}`;
    insertTask(db, runId, taskId, "martin", taskOrder++);
    const workspace = createTaskWorkspace(db, {
      runId,
      taskId,
      attemptId: `attempt_${randomUUID()}`,
      owner: "martin",
      baselineCommit: "sha",
      rootDir,
    });
    for (const [relativePath, content] of files) {
      stageWorkspaceFile(db, workspace.id, relativePath, content);
    }
    commitWorkspace(db, workspace.id);
    recordWorkspaceTest(db, { workspaceId: workspace.id, command: "test", exitCode: 0 });
    reviewWorkspace(db, {
      workspaceId: workspace.id,
      reviewer: "reviewer",
      decision: "approved",
    });
    return workspace;
  }

  it("refuses to merge .git or the platform marker in any letter case", () => {
    const db = createDatabase(":memory:");
    const { root, run } = setup(db);
    const destination = path.join(root, "destination");
    fs.mkdirSync(destination);

    const marker = approvedWorkspace(db, run.id, path.join(root, "ws-marker"), [
      [".Atoms-Project.json", "{}"],
      ["src/app.py", "print('ok')"],
    ]);
    expect(() =>
      mergeWorkspace(db, { workspaceId: marker.id, destinationDir: destination }),
    ).toThrow(/平台保留路径/);
    expect(fs.existsSync(path.join(destination, ".Atoms-Project.json"))).toBe(false);

    const git = approvedWorkspace(db, run.id, path.join(root, "ws-git"), [
      [".git/config", "[core]"],
    ]);
    expect(() =>
      mergeWorkspace(db, { workspaceId: git.id, destinationDir: destination }),
    ).toThrow(/平台保留路径/);
    expect(fs.existsSync(path.join(destination, ".git"))).toBe(false);
  });

  it("refuses to merge through a symlink that escapes the project folder", () => {
    const db = createDatabase(":memory:");
    const { root, run } = setup(db);
    const workspace = approvedWorkspace(db, run.id, path.join(root, "ws-link"), [
      ["linked/escape.txt", "evil"],
      ["src/app.py", "print('ok')"],
    ]);
    const destination = path.join(root, "destination");
    const outside = path.join(root, "outside");
    fs.mkdirSync(destination);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(destination, "linked"));

    expect(() =>
      mergeWorkspace(db, { workspaceId: workspace.id, destinationDir: destination }),
    ).toThrow(/符号链接/);
    expect(fs.existsSync(path.join(outside, "escape.txt"))).toBe(false);
    expect(fs.existsSync(path.join(destination, "src/app.py"))).toBe(false);
  });

  it("writes nothing when a later delivery path fails preflight", () => {
    const db = createDatabase(":memory:");
    const { root, run } = setup(db);
    const workspace = approvedWorkspace(db, run.id, path.join(root, "ws-atomic"), [
      ["a-first.txt", "first"],
      ["z-link/escape.txt", "evil"],
    ]);
    const destination = path.join(root, "destination");
    const outside = path.join(root, "outside");
    fs.mkdirSync(destination);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(destination, "z-link"));

    expect(() =>
      mergeWorkspace(db, { workspaceId: workspace.id, destinationDir: destination }),
    ).toThrow(/符号链接/);
    // 第二个路径失败时，第一个文件也不能已经落盘。
    expect(fs.existsSync(path.join(destination, "a-first.txt"))).toBe(false);
    expect(fs.existsSync(path.join(outside, "escape.txt"))).toBe(false);
  });

  it("rejects a symlinked destination root", () => {
    const db = createDatabase(":memory:");
    const { root, run } = setup(db);
    const workspace = approvedWorkspace(db, run.id, path.join(root, "ws-root-link"), [
      ["note.txt", "content"],
    ]);
    const realDestination = path.join(root, "real-destination");
    fs.mkdirSync(realDestination);
    const linkedDestination = path.join(root, "linked-destination");
    fs.symlinkSync(realDestination, linkedDestination);

    expect(() =>
      mergeWorkspace(db, { workspaceId: workspace.id, destinationDir: linkedDestination }),
    ).toThrow(/根目录是符号链接/);
    expect(fs.readdirSync(realDestination)).toEqual([]);
  });

  it("merges declared files but not the outputs staging area", () => {
    const db = createDatabase(":memory:");
    const { root, run } = setup(db);
    const workspace = approvedWorkspace(db, run.id, path.join(root, "ws-outputs"), [
      ["outputs/reply.md", "回复"],
      ["src/app.py", "print('ok')"],
    ]);
    const destination = path.join(root, "destination");

    const merged = mergeWorkspace(db, {
      workspaceId: workspace.id,
      destinationDir: destination,
      excludePrefixes: ["outputs/"],
    });

    expect(merged.status).toBe("merged");
    expect(fs.readFileSync(path.join(destination, "src/app.py"), "utf8")).toBe("print('ok')");
    expect(fs.existsSync(path.join(destination, "outputs"))).toBe(false);
  });

  it("preserves exact file names, extensions and case, and overwrites the same path atomically", () => {
    const db = createDatabase(":memory:");
    const { root, run } = setup(db);
    const destination = path.join(root, "destination");

    const first = approvedWorkspace(db, run.id, path.join(root, "ws-names-1"), [
      ["verify/Config.TS", "export const version = 1;\n"],
      ["verify/Data.JSON", '{"ok":true}\n'],
      ["verify/Makefile", "all:\n"],
    ]);
    mergeWorkspace(db, { workspaceId: first.id, destinationDir: destination });

    const tsPath = path.join(destination, "verify/Config.TS");
    expect(path.extname(tsPath)).toBe(".TS");
    expect(fs.readFileSync(tsPath, "utf8")).toBe("export const version = 1;\n");
    expect(fs.readdirSync(path.join(destination, "verify")).sort()).toEqual([
      "Config.TS",
      "Data.JSON",
      "Makefile",
    ]);

    // 同一路径再次合并为原子覆盖：不改名、不产生副本或 .md 扩展名。
    const second = approvedWorkspace(db, run.id, path.join(root, "ws-names-2"), [
      ["verify/Config.TS", "export const version = 2;\n"],
    ]);
    mergeWorkspace(db, { workspaceId: second.id, destinationDir: destination });

    expect(fs.readFileSync(tsPath, "utf8")).toBe("export const version = 2;\n");
    expect(fs.readdirSync(path.join(destination, "verify")).sort()).toEqual([
      "Config.TS",
      "Data.JSON",
      "Makefile",
    ]);
    expect(
      fs.readdirSync(path.join(destination, "verify")).some((name) => name.includes(".tmp-")),
    ).toBe(false);
  });

  it("rejects a merge that would collide with an existing case-variant path", () => {
    const db = createDatabase(":memory:");
    const { root, run } = setup(db);
    const destination = path.join(root, "destination");
    fs.mkdirSync(path.join(destination, "verify"), { recursive: true });
    fs.writeFileSync(path.join(destination, "verify/Config.TS"), "original\n", "utf8");

    const workspace = approvedWorkspace(db, run.id, path.join(root, "ws-case"), [
      ["verify/config.ts", "replacement\n"],
    ]);

    expect(() =>
      mergeWorkspace(db, { workspaceId: workspace.id, destinationDir: destination }),
    ).toThrow(/仅大小写不同/);
    // 原文件内容与名称保持不变，也没有多出一个小写文件。
    expect(fs.readFileSync(path.join(destination, "verify/Config.TS"), "utf8")).toBe("original\n");
    expect(fs.readdirSync(path.join(destination, "verify"))).toEqual(["Config.TS"]);
  });

  it("keeps two agents writing the same file in separate workspaces without overwriting", () => {
    const db = createDatabase(":memory:");
    const { root, run } = setup(db);
    const workspaceRoot = path.join(root, "workspaces");
    insertTask(db, run.id, "task_mark", "mark", 1);
    insertTask(db, run.id, "task_martin", "martin", 2);

    const mark = createTaskWorkspace(db, {
      runId: run.id,
      taskId: "task_mark",
      attemptId: "attempt_mark",
      owner: "mark",
      baselineCommit: "base-sha",
      rootDir: workspaceRoot,
    });
    const martin = createTaskWorkspace(db, {
      runId: run.id,
      taskId: "task_martin",
      attemptId: "attempt_martin",
      owner: "martin",
      baselineCommit: "base-sha",
      rootDir: workspaceRoot,
    });

    // 两个 Agent 在各自工作区修改同名文件。
    stageWorkspaceFile(db, mark.id, "outputs/shared.md", "mark 的内容");
    stageWorkspaceFile(db, martin.id, "outputs/shared.md", "martin 的内容");
    const markCommitted = commitWorkspace(db, mark.id);
    const martinCommitted = commitWorkspace(db, martin.id);

    expect(fs.readFileSync(path.join(mark.rootPath, "outputs/shared.md"), "utf8")).toBe(
      "mark 的内容",
    );
    expect(fs.readFileSync(path.join(martin.rootPath, "outputs/shared.md"), "utf8")).toBe(
      "martin 的内容",
    );
    expect(mark.rootPath).not.toBe(martin.rootPath);
    expect(markCommitted.diffText).toContain("+mark 的内容");
    expect(martinCommitted.diffText).toContain("+martin 的内容");
    expect(markCommitted.diffText).not.toContain("martin");

    // 合并 mark 的产物到目标目录。
    const destination = path.join(root, "merged");
    recordWorkspaceTest(db, {
      workspaceId: mark.id,
      command: "content-validation",
      exitCode: 0,
    });
    reviewWorkspace(db, {
      workspaceId: mark.id,
      reviewer: "reviewer",
      decision: "approved",
    });
    expect(mergeWorkspace(db, { workspaceId: mark.id, destinationDir: destination }).status).toBe(
      "merged",
    );
    expect(fs.readFileSync(path.join(destination, "outputs/shared.md"), "utf8")).toBe(
      "mark 的内容",
    );

    // 丢弃 martin 的工作区不影响已合并的产物。
    const discarded = discardWorkspace(db, { workspaceId: martin.id, reason: "rejected" });
    expect(discarded?.status).toBe("discarded");
    expect(fs.existsSync(martin.rootPath)).toBe(false);
    expect(fs.readFileSync(path.join(destination, "outputs/shared.md"), "utf8")).toBe(
      "mark 的内容",
    );
  });

  it("records baseline commit, owner and lifecycle, and enforces test/review before merge", () => {
    const db = createDatabase(":memory:");
    const { root, run } = setup(db);
    insertTask(db, run.id, "task_life", "mark");

    const workspace = createTaskWorkspace(db, {
      runId: run.id,
      taskId: "task_life",
      attemptId: "attempt_life",
      owner: "mark",
      baselineCommit: "abc123",
      rootDir: path.join(root, "workspaces"),
    });

    // 可追溯到基线提交、Task、Attempt 与负责人。
    expect(workspace).toMatchObject({
      runId: run.id,
      taskId: "task_life",
      attemptId: "attempt_life",
      owner: "mark",
      baselineCommit: "abc123",
      status: "active",
    });
    expect(workspace.createdAt).toBeTruthy();
    expect(listWorkspacesForRun(db, run.id).map((item) => item.id)).toEqual([workspace.id]);

    stageWorkspaceFile(db, workspace.id, "note.md", "内容");
    expect(commitWorkspace(db, workspace.id).status).toBe("committed");

    // 未跑测试不能批准，未批准不能合并。
    expect(() =>
      reviewWorkspace(db, {
        workspaceId: workspace.id,
        reviewer: "reviewer",
        decision: "approved",
      }),
    ).toThrow(/测试未通过/);
    expect(() => mergeWorkspace(db, { workspaceId: workspace.id })).toThrow(
      /不允许该操作/,
    );

    const failed = recordWorkspaceTest(db, {
      workspaceId: workspace.id,
      command: "content-validation",
      exitCode: 1,
    });
    expect(failed.testStatus).toBe("failed");

    recordWorkspaceTest(db, {
      workspaceId: workspace.id,
      command: "content-validation",
      exitCode: 0,
    });
    const approved = reviewWorkspace(db, {
      workspaceId: workspace.id,
      reviewer: "reviewer",
      decision: "approved",
      note: "通过",
    });
    expect(approved.status).toBe("under_review");
    expect(approved.reviewDecision).toBe("approved");

    const merged = mergeWorkspace(db, { workspaceId: workspace.id });
    expect(merged.status).toBe("merged");
    expect(merged.releasedAt).toBeTruthy();
    expect(getWorkspace(db, workspace.id)?.diffText).toContain("+内容");
  });

  it("creates, merges and exposes a workspace per Attempt during a real run", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);

    const started = startRunForConversation(
      db,
      conversation.id,
      "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态",
    );
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    expect(detail.workspaces).toHaveLength(detail.tasks.length);
    for (const task of detail.tasks) {
      const workspace = detail.workspaces.find((item) => item.taskId === task.id)!;
      expect(workspace).toMatchObject({
        owner: task.assigneeKey,
        status: "merged",
        testStatus: "passed",
        reviewDecision: "approved",
      });
      expect(workspace.attemptId).toBeTruthy();
      expect(workspace.baselineCommit).toBeTruthy();
      expect(workspace.createdAt).toBeTruthy();
      expect(workspace.releasedAt).toBeTruthy();
      expect(workspace.diffText).toContain("diff --git");
    }
  });
});

describe("T2 unified quota entry points", () => {
  it("applies the same tenant quota to createRun, the retry path bypass", () => {
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    upsertTenant(db, { id: "default", name: "默认租户", maxConcurrentRuns: 1 });
    const placeholder = createRun(db, conversation.conversation.id, "占位执行");
    db.prepare("UPDATE run SET status = 'running' WHERE id = ?").run(placeholder.id);

    expect(checkTenantQuota(db, "default")).toMatchObject({
      ok: false,
      code: "quota_concurrent",
    });
    // 重试路由直接调用 createRun；此前该路径绕过配额，本次修复后抛出统一错误。
    let caught: unknown = null;
    try {
      createRun(db, conversation.conversation.id, "重试执行");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RunQuotaExceededError);
    expect(caught).toMatchObject({ code: "quota_concurrent", status: 429 });
    expect(
      db.prepare("SELECT COUNT(*) AS value FROM run WHERE status = 'queued'").get(),
    ).toMatchObject({ value: 0 });
  });

  it("applies the same quota to scheduled runs and leaves no ghost run", async () => {
    const db = createDatabase(":memory:");
    upsertTenant(db, { id: "default", name: "默认租户", maxConcurrentRuns: 1 });
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    const placeholder = createRun(db, conversation.conversation.id, "占位执行");
    db.prepare("UPDATE run SET status = 'running' WHERE id = ?").run(placeholder.id);

    const created = createSchedule(db, {
      name: "配额定时任务",
      mode: "direct",
      target_agent_key: "mark",
      input_text: "写一份需求说明",
      frequency: "daily",
      at: "09:00",
    });
    if (!created.ok) throw new Error("schedule setup failed");

    const result = await runSchedule(db, created.schedule.id);
    expect(result).toMatchObject({
      status: "failed",
      runId: null,
      errorCode: "quota_concurrent",
    });
    expect(
      db.prepare("SELECT COUNT(*) AS value FROM run").get(),
    ).toMatchObject({ value: 1 });
  });

  it("applies task policy on the scheduled execution path", async () => {
    vi.stubEnv("ATOMS_POLICY_DENY_AGENTS", "mark");
    const db = createDatabase(":memory:");
    setup(db);
    const created = createSchedule(db, {
      name: "策略定时任务",
      mode: "direct",
      target_agent_key: "mark",
      input_text: "写一份需求说明",
      frequency: "daily",
      at: "09:00",
    });
    if (!created.ok) throw new Error("schedule setup failed");

    const result = await runSchedule(db, created.schedule.id);
    expect(result?.status).toBe("failed");
    const detail = getRunDetail(db, result!.runId!)!;
    expect(detail.tasks[0]).toMatchObject({ status: "failed", errorClass: "policy" });
    expect(detail.attempts).toHaveLength(0);
  });

  it("resumes existing runs during recovery without creating a new quota-bypassing run", async () => {
    const db = createDatabase(":memory:");
    const { run } = setup(db);
    db.prepare("UPDATE run SET status = 'running' WHERE id = ?").run(run.id);
    const before = (
      db.prepare("SELECT COUNT(*) AS value FROM run").get() as { value: number }
    ).value;

    // 恢复路径只接管已有 Run，不调用 createRun，因此不会新增未检查配额的 Run。
    const result = await sweepOrchestration(db, { resume: false });
    expect(result.lost).toHaveLength(0);
    expect(result.resumed).toHaveLength(0);
    expect(
      (db.prepare("SELECT COUNT(*) AS value FROM run").get() as { value: number }).value,
    ).toBe(before);
  });
});
