import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getArtifact,
  listArtifacts,
  listConversationArtifacts,
  writeArtifact,
} from "@/lib/artifacts";
import { createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import type { LlmStreamer } from "@/lib/llm";
import { createProject } from "@/lib/projects";
import { createRun, executeRun, getRun, startRunForConversation } from "@/lib/runs";
import { saveLlmSettings } from "@/lib/settings";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => cleanupTempRoots());

function setup(db: ReturnType<typeof createDatabase>) {
  const root = makeTempRoot();
  const folder = path.join(root, "project");
  fs.mkdirSync(folder);
  const project = createProject(
    db,
    { name: `产出文件 ${Date.now()}`, folder_path: folder },
    { allowedRoots: [root] },
  );
  if (!project.ok) throw new Error("project setup failed");
  const conversation = createConversation(db, { project_id: project.project.id });
  if (!conversation.ok) throw new Error("conversation setup failed");
  return {
    root,
    folder,
    projectId: project.project.id,
    conversation: conversation.conversation,
  };
}

function enableLlm(db: ReturnType<typeof createDatabase>) {
  saveLlmSettings(db, {
    baseUrl: "https://page.example.com/v1",
    apiKey: "page-key",
    model: "page-model",
    maxTokens: 8000,
  });
}

describe("generated files in conversation artifacts", () => {
  it("shows every file an agent generated in the conversation output", async () => {
    const db = createDatabase(":memory:");
    const { folder, projectId, conversation } = setup(db);
    enableLlm(db);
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
      "",
      "```json file=config/defaults.json",
      '{"limit": 20}',
      "```",
      "",
      "```markdown file=docs/使用说明.md",
      "# 使用说明",
      "```",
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

    expect(getRun(db, started.value.run.id)!.status).toBe("done");
    const expected = ["src/crawl.py", "config/defaults.json", "docs/使用说明.md"];

    // 会话页与产出抽屉分别读取这两个列表，两者都必须能看到全部生成文件。
    const conversationArtifact = listConversationArtifacts(db, conversation.id).find(
      (artifact) => artifact.agentKey === "martin",
    )!;
    const projectArtifact = listArtifacts(db, projectId).find(
      (artifact) => artifact.agentKey === "martin",
    )!;
    for (const artifact of [conversationArtifact, projectArtifact, getArtifact(db, conversationArtifact.id)!]) {
      expect(artifact.files.map((file) => file.path)).toEqual(expected);
      expect(artifact.files.every((file) => file.status === "delivered")).toBe(true);
      expect(artifact.files.map((file) => file.size)).toEqual([
        Buffer.byteLength("print('trending')", "utf8"),
        Buffer.byteLength('{"limit": 20}', "utf8"),
        Buffer.byteLength("# 使用说明", "utf8"),
      ]);
    }
    for (const relativePath of expected) {
      expect(fs.existsSync(path.join(folder, relativePath))).toBe(true);
    }
  });

  it("keeps files visible as not delivered when the artifact failed", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    const run = createRun(db, conversation.id, "交付失败");
    const content = [
      "## 实现说明",
      "",
      "```text file=src/app.ts",
      "export {};",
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
      fileDeliveryError: "文件交付合并失败：没有写入权限",
    });

    expect(artifact.status).toBe("failed");
    expect(artifact.files).toEqual([
      { path: "src/app.ts", size: Buffer.byteLength("export {};", "utf8"), status: "failed" },
    ]);
  });

  it("does not invent files for plain markdown output", async () => {
    const db = createDatabase(":memory:");
    const { projectId, conversation } = setup(db);
    const run = createRun(db, conversation.id, "普通产出");
    const artifact = await writeArtifact(db, {
      projectId,
      conversationId: conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "mark",
      seq: 1,
      purpose: "需求说明",
      contentMd: "## 需求说明\n\n只有 Markdown 正文。",
    });

    expect(artifact.status).toBe("written");
    expect(artifact.files).toEqual([]);
  });
});
