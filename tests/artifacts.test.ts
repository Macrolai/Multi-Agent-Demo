import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  finalizeRunArtifactStatus,
  getArtifact,
  listArtifacts,
  retryArtifact,
  writeArtifact,
} from "@/lib/artifacts";
import { createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { createProject } from "@/lib/projects";
import { createRun, executeRun, getRun, startRunForConversation } from "@/lib/runs";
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

  it("does not write artifacts for tasks without a project", async () => {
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
    expect(run.artifactWriteStatus).toBeNull();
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
