import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  finalizeRunArtifactStatus,
  getArtifact,
  listArtifacts,
  listConversationArtifacts,
  rebuildProjectReadme,
  retryArtifact,
  writeArtifact,
} from "@/lib/artifacts";
import { createConversation, deleteConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { listEvidenceForAttempt } from "@/lib/evidence";
import { parseFileBlocks } from "@/lib/file-blocks";
import type { LlmStreamer } from "@/lib/llm";
import { createProject } from "@/lib/projects";
import { createRun, executeRun, getRun, startRunForConversation } from "@/lib/runs";
import { saveLlmSettings } from "@/lib/settings";
import { listWorkspacesForRun } from "@/lib/workspaces";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => cleanupTempRoots());

function setup(db: ReturnType<typeof createDatabase>, withProject = true) {
  const root = makeTempRoot();
  let projectId: string | null = null;
  if (withProject) {
    const folder = path.join(root, "project");
    fs.mkdirSync(folder);
    const project = createProject(db, { name: "产出项目", folder_path: folder }, { allowedRoots: [root] });
    if (!project.ok) throw new Error("project setup failed");
    projectId = project.project.id;
  }
  const conversation = createConversation(db, { project_id: projectId });
  if (!conversation.ok) throw new Error("conversation setup failed");
  return { root, projectId, conversation: conversation.conversation };
}

function findFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const result: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...findFiles(full));
    else result.push(full);
  }
  return result;
}

describe("artifact persistence", () => {
  it("writes plan, role outputs and summary with front-matter and README", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation, root } = setup(db);
    if (!projectId) throw new Error("missing project");

    const started = startRunForConversation(
      db,
      conversation.id,
      "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
    );
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("done");
    expect(run.artifactWriteStatus).toBe("all_written");

    const artifacts = listArtifacts(db, projectId);
    expect(artifacts).toHaveLength(6);
    expect(artifacts.filter((artifact) => artifact.status === "written")).toHaveLength(6);
    expect(artifacts.map((artifact) => artifact.fileName)).toEqual(
      expect.arrayContaining([
        "00-macro-计划.md",
        "01-mark-需求说明.md",
        "04-max-测试报告.md",
        "99-macro-汇总.md",
      ]),
    );

    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    for (const artifact of artifacts) {
      const file = path.join(project.folder_path, artifact.relativePath);
      expect(fs.existsSync(file)).toBe(true);
      const content = fs.readFileSync(file, "utf8");
      expect(content.startsWith("---\n")).toBe(true);
      expect(content).toContain(`run_id: ${run.id}`);
      expect(content).toContain(`conversation_id: ${conversation.id}`);
      expect(content).toContain(`schema: 1`);
      expect(content).toContain(artifact.fileName.includes("计划") ? "## 计划" : "");
    }
    expect(artifacts.every((artifact) => artifact.size > 0 && artifact.contentHash.length === 64)).toBe(true);

    const readme = fs.readFileSync(path.join(project.folder_path, "README.md"), "utf8");
    expect(readme).toContain("# 产出项目");
    expect(readme).toContain("00-macro-计划.md");
    expect(readme).toContain(run.id);

    const leftovers = findFiles(path.join(project.folder_path, "runs")).filter((file) =>
      file.includes(".tmp-"),
    );
    expect(leftovers).toEqual([]);
    expect(root).toBeTruthy();
  });

  it("persists artifacts server-side for conversations without a project", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db, false);
    const started = startRunForConversation(
      db,
      conversation.id,
      "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
    );
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("done");
    expect(run.artifactWriteStatus).toBe("all_written");
    // 普通会话没有项目目录：产出只由服务端持久化，项目索引保持为空。
    const cloud = listConversationArtifacts(db, conversation.id);
    expect(cloud.length).toBeGreaterThanOrEqual(3);
    expect(cloud.every((artifact) => artifact.projectId === null)).toBe(true);
    expect(cloud.every((artifact) => artifact.storage === "cloud")).toBe(true);
    expect(cloud.every((artifact) => artifact.status === "written")).toBe(true);
    expect(listArtifacts(db, "prj_none")).toEqual([]);
  });

  it("marks a failed write and succeeds after a manual retry", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    const run = createRun(db, conversation.id, "重试产出");

    const first = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "martin",
      seq: 1,
      purpose: "实现说明",
      contentMd: "## 实现说明\n\n内容",
    });
    expect(first.status).toBe("written");

    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    const target = path.join(project.folder_path, first.relativePath);
    fs.rmSync(target, { force: true });
    fs.mkdirSync(target, { recursive: true });

    const failed = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "martin",
      seq: 1,
      purpose: "实现说明",
      contentMd: "## 实现说明\n\n内容",
    });
    expect(failed.status).toBe("failed");
    expect(failed.attempts).toBe(1);

    fs.rmSync(target, { recursive: true, force: true });
    const retried = await retryArtifact(db, failed.id);
    expect(retried?.status).toBe("written");
    expect(fs.existsSync(target)).toBe(true);
    expect(finalizeRunArtifactStatus(db, run.id)).toBe("all_written");
  });

  it("leaves declared files to the attempt workspace instead of writing them directly", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    const run = createRun(db, conversation.id, "交付代码文件");
    const content = [
      "## 实现说明",
      "",
      "```python file=src/crawl.py",
      "print('hello')",
      "```",
    ].join("\n");

    const artifact = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "martin",
      seq: 1,
      purpose: "实现说明",
      contentMd: content,
    });

    expect(artifact.status).toBe("written");
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    // 文件必须经过 Attempt 工作区的审查/合并，writeArtifact 只负责 Markdown 产物。
    expect(fs.existsSync(path.join(project.folder_path, "src/crawl.py"))).toBe(false);
    expect(fs.existsSync(path.join(project.folder_path, artifact.relativePath))).toBe(true);
  });

  it("marks the artifact failed when file delivery validation fails", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    const run = createRun(db, conversation.id, "非法路径");
    const content = ["```text file=../escape.py", "evil", "```"].join("\n");
    const delivery = parseFileBlocks(content);
    expect(delivery.blocks).toEqual([]);
    expect(delivery.errors).toHaveLength(1);

    const artifact = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "martin",
      seq: 1,
      purpose: "实现说明",
      contentMd: content,
      fileDeliveryError: `文件交付未通过校验：${delivery.errors[0].message}`,
    });

    expect(artifact.status).toBe("failed");
    expect(artifact.errorCode).toBe("file_write_failed");
    expect(artifact.errorMessage).toContain("文件交付未通过校验");
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    expect(fs.existsSync(path.join(path.dirname(project.folder_path), "escape.py"))).toBe(false);
  });

  it("does not report success when retrying an artifact that still contains file delivery", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    const run = createRun(db, conversation.id, "重试文件交付");
    const content = ["```python file=src/crawl.py", "print('hello')", "```"].join("\n");

    const failed = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "martin",
      seq: 1,
      purpose: "实现说明",
      contentMd: content,
      fileDeliveryError: "文件交付暂存失败",
    });
    expect(failed.status).toBe("failed");

    // 重试只能重写 Markdown，不能绕过工作区审查/合并直接交付文件。
    const retried = await retryArtifact(db, failed.id);
    expect(retried?.status).toBe("failed");
    expect(retried?.errorMessage).toContain("需重新执行任务");
  });

  it("keeps an agent-delivered README instead of overwriting it with the index", () => {
    const db = createDatabase(":memory:");
    const { projectId } = setup(db);
    if (!projectId) throw new Error("missing project");
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    fs.writeFileSync(path.join(project.folder_path, "README.md"), "# 我自己的 README\n", "utf8");

    rebuildProjectReadme(db, projectId);

    expect(fs.readFileSync(path.join(project.folder_path, "README.md"), "utf8")).toBe(
      "# 我自己的 README\n",
    );
  });

  it("delivers Martin's file blocks into the project folder through a real run", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    const started = startRunForConversation(
      db,
      conversation.id,
      "@Martin 把爬虫实现写入项目目录",
    );
    if (!started.ok) throw new Error("start failed");

    const reply = [
      "## 实现说明",
      "",
      "```python file=src/crawl.py",
      "print('trending')",
      "```",
    ].join("\n");
    const worker: LlmStreamer = {
      async stream(_request, hooks) {
        hooks.onDelta?.(reply);
        return { text: reply, thinking: "", cancelled: false };
      },
    };
    const summary: LlmStreamer = {
      async stream() {
        return { text: "## 执行汇总\n\n完成。", thinking: "", cancelled: false };
      },
    };

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      directAgent: "martin",
      llmStreamer: worker,
      summaryStreamer: summary,
    });

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("done");
    expect(run.artifactWriteStatus).toBe("all_written");
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    expect(fs.readFileSync(path.join(project.folder_path, "src/crawl.py"), "utf8")).toBe(
      "print('trending')",
    );
    // outputs/ 只是工作区里的回复暂存区，不应出现在项目目录。
    expect(fs.existsSync(path.join(project.folder_path, "outputs"))).toBe(false);
    expect(listWorkspacesForRun(db, run.id).map((workspace) => workspace.status)).toEqual([
      "merged",
    ]);
    const attempt = db
      .prepare("SELECT id FROM task_attempt WHERE run_id = ?")
      .get(run.id) as { id: string };
    const evidence = listEvidenceForAttempt(db, attempt.id).find(
      (item) => item.kind === "artifact",
    )!;
    expect(evidence.result).toBe("passed");
    const effect = db
      .prepare("SELECT status FROM side_effect_log WHERE attempt_id = ? AND kind = 'artifact_write'")
      .get(attempt.id) as { status: string };
    expect(effect.status).toBe("succeeded");
  });

  it("fails delivery and merges nothing when a file fence is unclosed", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    const started = startRunForConversation(
      db,
      conversation.id,
      "@Martin 把爬虫实现写入项目目录",
    );
    if (!started.ok) throw new Error("start failed");

    const reply = [
      "## 实现说明",
      "",
      "```python file=src/crawl.py",
      "print('partial')",
      "",
      "后续说明不能当成文件内容。",
    ].join("\n");
    const worker: LlmStreamer = {
      async stream() {
        return { text: reply, thinking: "", cancelled: false };
      },
    };
    const summary: LlmStreamer = {
      async stream() {
        return { text: "## 执行汇总\n\n完成。", thinking: "", cancelled: false };
      },
    };

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      directAgent: "martin",
      llmStreamer: worker,
      summaryStreamer: summary,
    });

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("done");
    expect(run.artifactWriteStatus).toBe("partial");
    const martin = listArtifacts(db, projectId).find((item) => item.agentKey === "martin")!;
    expect(martin.status).toBe("failed");
    expect(martin.errorCode).toBe("file_write_failed");
    expect(martin.errorMessage).toContain("文件块未闭合");
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    expect(fs.existsSync(path.join(project.folder_path, "src/crawl.py"))).toBe(false);
    expect(listWorkspacesForRun(db, run.id).map((workspace) => workspace.status)).toEqual([
      "discarded",
    ]);
  });

  it("fails delivery when the project folder redirects a declared path through a symlink", async () => {
    const db = createDatabase(":memory:");
    const { root, projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(project.folder_path, "linked"));

    const started = startRunForConversation(db, conversation.id, "@Martin 写入项目目录");
    if (!started.ok) throw new Error("start failed");
    const reply = ["```text file=linked/escape.txt", "evil", "```"].join("\n");
    const worker: LlmStreamer = {
      async stream() {
        return { text: reply, thinking: "", cancelled: false };
      },
    };
    const summary: LlmStreamer = {
      async stream() {
        return { text: "## 执行汇总\n\n完成。", thinking: "", cancelled: false };
      },
    };

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      directAgent: "martin",
      llmStreamer: worker,
      summaryStreamer: summary,
    });

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("done");
    expect(run.artifactWriteStatus).toBe("partial");
    const martin = listArtifacts(db, projectId).find((item) => item.agentKey === "martin")!;
    expect(martin.status).toBe("failed");
    expect(martin.errorCode).toBe("file_write_failed");
    expect(martin.errorMessage).toContain("合并失败");
    expect(fs.existsSync(path.join(outside, "escape.txt"))).toBe(false);
    expect(listWorkspacesForRun(db, run.id).map((workspace) => workspace.status)).toEqual([
      "discarded",
    ]);
    const attempt = db
      .prepare("SELECT id FROM task_attempt WHERE run_id = ?")
      .get(run.id) as { id: string };
    const evidence = listEvidenceForAttempt(db, attempt.id).find(
      (item) => item.kind === "artifact",
    )!;
    expect(evidence.result).toBe("failed");
    const effect = db
      .prepare("SELECT status FROM side_effect_log WHERE attempt_id = ? AND kind = 'artifact_write'")
      .get(attempt.id) as { status: string };
    expect(effect.status).toBe("failed");
  });

  it("fails the run without delivering files when Martin's LLM times out", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    const started = startRunForConversation(db, conversation.id, "@Martin 把成果写入项目目录");
    if (!started.ok) throw new Error("start failed");

    const timeoutStreamer: LlmStreamer = {
      async stream() {
        throw new Error("timeout");
      },
    };
    const summary: LlmStreamer = {
      async stream() {
        return { text: "## 执行汇总\n\n执行失败。", thinking: "", cancelled: false };
      },
    };

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      directAgent: "martin",
      llmStreamer: timeoutStreamer,
      summaryStreamer: summary,
      retryPolicy: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0 },
    });

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("failed");
    expect(run.errorMessage).toBe("timeout");
    // 模型失败不能伪装成 Martin 产出，也不能落任何文件。
    expect(listArtifacts(db, projectId).filter((item) => item.agentKey === "martin")).toEqual([]);
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    expect(fs.existsSync(path.join(project.folder_path, "timeout-check.txt"))).toBe(false);
  });

  it("stops cleanly when the task is deleted while Martin is generating", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    const started = startRunForConversation(db, conversation.id, "@Martin 把成果写入项目目录");
    if (!started.ok) throw new Error("start failed");

    const workspaceRoots: string[] = [];
    const streamer: LlmStreamer = {
      async stream(_request, hooks) {
        // 记录本次 Attempt 的隔离目录，删除后应被清理。
        const rows = db
          .prepare("SELECT root_path FROM task_workspace WHERE run_id = ?")
          .all(started.value.run.id) as { root_path: string }[];
        workspaceRoots.push(...rows.map((row) => row.root_path));
        // 模拟用户在执行中删除任务：会话级联删除 Run/Task/Attempt。
        deleteConversation(db, conversation.id);
        hooks.onDelta?.("partial text");
        return { text: "## 实现说明\n\n正文", thinking: "", cancelled: false };
      },
    };

    await expect(
      executeRun(db, started.value.run.id, {
        chunkDelayMs: 0,
        directAgent: "martin",
        llmStreamer: streamer,
      }),
    ).resolves.toBeTruthy();

    expect(getRun(db, started.value.run.id)).toBeNull();
    // 计划产物在删除前已落盘；Martin 的产物与文件都不能再写入。
    expect(listArtifacts(db, projectId).filter((item) => item.agentKey === "martin")).toEqual([]);
    expect(workspaceRoots.length).toBeGreaterThan(0);
    expect(workspaceRoots.every((root) => !fs.existsSync(root))).toBe(true);
  });

  it("retries a retained artifact after its run and conversation are deleted", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    const run = createRun(db, conversation.id, "保留产物重试");
    const artifact = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "martin",
      seq: 1,
      purpose: "实现说明",
      contentMd: "## 实现说明\n\n内容",
    });
    expect(artifact.status).toBe("written");

    expect(deleteConversation(db, conversation.id).ok).toBe(true);
    const orphan = getArtifact(db, artifact.id)!;
    expect(orphan.runId).toBeNull();
    expect(orphan.conversationId).toBeNull();

    // 以前这里传入空字符串会触发 SQLite 外键错误。
    const retried = await retryArtifact(db, artifact.id);
    expect(retried?.status).toBe("written");
    expect(retried?.runId).toBeNull();
    expect(retried?.conversationId).toBeNull();
  });

  it("fails with folder_unavailable when the project folder disappeared", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    const run = createRun(db, conversation.id, "目录不可用");
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    fs.rmSync(project.folder_path, { recursive: true, force: true });

    const artifact = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "mark",
      seq: 1,
      purpose: "需求说明",
      contentMd: "## 需求说明\n\n内容",
    });

    expect(artifact.status).toBe("failed");
    expect(artifact.errorCode).toBe("folder_unavailable");
    expect(artifact.contentMd).toContain("需求说明");
    expect(finalizeRunArtifactStatus(db, run.id)).toBe("failed");
    expect(getArtifact(db, artifact.id)?.contentMd).toContain("需求说明");
  });

  it("skips empty content without creating a file", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    const run = createRun(db, conversation.id, "空内容");

    const artifact = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "max",
      seq: 1,
      purpose: "测试报告",
      contentMd: "   ",
    });

    expect(artifact.status).toBe("skipped");
    expect(artifact.errorCode).toBe("content_invalid");
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    expect(fs.existsSync(path.join(project.folder_path, artifact.relativePath))).toBe(false);
  });
});

describe("artifact retention and recovery", () => {
  it("keeps artifact rows and files when the task is deleted", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    const started = startRunForConversation(
      db,
      conversation.id,
      "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
    );
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const before = listArtifacts(db, projectId);
    expect(before.length).toBeGreaterThan(0);
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };

    const { deleteConversation } = await import("@/lib/conversations");
    expect(deleteConversation(db, conversation.id).ok).toBe(true);

    const after = listArtifacts(db, projectId);
    expect(after).toHaveLength(before.length);
    expect(after.every((artifact) => artifact.conversationId === null && artifact.runId === null)).toBe(true);
    expect(fs.existsSync(path.join(project.folder_path, before[0].relativePath))).toBe(true);
  });

  it("can rewrite failed artifacts after the folder returns", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    if (!projectId) throw new Error("missing project");
    const run = createRun(db, conversation.id, "恢复后补写");
    const project = db.prepare("SELECT folder_path FROM project WHERE id = ?").get(projectId) as {
      folder_path: string;
    };
    fs.renameSync(project.folder_path, `${project.folder_path}-moved`);

    const failed = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "mark",
      seq: 1,
      purpose: "需求说明",
      contentMd: "## 需求说明\n\n恢复内容",
    });
    expect(failed.status).toBe("failed");

    fs.mkdirSync(project.folder_path, { recursive: true });
    const restored = await import("@/lib/folders");
    // The folder no longer carries its marker, so re-bind it before retrying.
    restored.writeMarker(project.folder_path, {
      schema: 1,
      project_id: projectId,
      project_name: "产出项目",
      marker_id: (db.prepare("SELECT folder_marker_id FROM project WHERE id = ?").get(projectId) as { folder_marker_id: string }).folder_marker_id,
      created_at: new Date().toISOString(),
    });

    const { retryFailedArtifacts } = await import("@/lib/artifacts");
    const result = await retryFailedArtifacts(db, projectId);
    expect(result.failed).toBe(0);
    expect(result.written).toBe(1);
  });
});
