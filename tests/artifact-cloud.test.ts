import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getArtifact,
  listConversationArtifacts,
  retryArtifact,
  writeArtifact,
} from "@/lib/artifacts";
import { createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import type { LlmStreamer } from "@/lib/llm";
import { createRun, executeRun, getRun, startRunForConversation } from "@/lib/runs";
import { saveLlmSettings } from "@/lib/settings";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => cleanupTempRoots());

function enableLlm(db: ReturnType<typeof createDatabase>) {
  saveLlmSettings(db, {
    baseUrl: "https://page.example.com/v1",
    apiKey: "page-key",
    model: "page-model",
    maxTokens: 8000,
  });
}

describe("server-managed artifacts for ordinary conversations", () => {
  it("persists every output and generated file without touching a project folder", async () => {
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    enableLlm(db);
    const started = startRunForConversation(
      db,
      conversation.conversation.id,
      "@Martin 把爬虫实现写入项目目录",
    );
    if (!started.ok) throw new Error("start failed");

    const reply = [
      "## 实现说明",
      "",
      "```python file=cloud-only/crawl.py",
      "print('trending')",
      "```",
      "",
      "```json file=cloud-only/defaults.json",
      '{"limit": 20}',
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

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("done");
    expect(run.artifactWriteStatus).toBe("all_written");

    const artifacts = listConversationArtifacts(db, conversation.conversation.id);
    expect(artifacts.length).toBeGreaterThanOrEqual(3);
    expect(
      artifacts.every((artifact) => artifact.projectId === null && artifact.storage === "cloud"),
    ).toBe(true);
    expect(artifacts.every((artifact) => artifact.status === "written")).toBe(true);

    const martin = artifacts.find((artifact) => artifact.agentKey === "martin")!;
    expect(martin.files.map((file) => file.path)).toEqual([
      "cloud-only/crawl.py",
      "cloud-only/defaults.json",
    ]);
    expect(martin.files.every((file) => file.status === "delivered")).toBe(true);

    // 普通会话没有项目目录：生成文件只由数据库承载，不能写到进程目录。
    expect(fs.existsSync(path.join(process.cwd(), "cloud-only"))).toBe(false);
    expect(fs.existsSync(path.join(process.cwd(), martin.relativePath))).toBe(false);
  });

  it("retries a cloud artifact without requiring a project folder", async () => {
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    const run = createRun(db, conversation.conversation.id, "云端产出重试");
    const content = ["```python file=cloud-only/retry.py", "print('ok')", "```"].join("\n");

    const stored = await writeArtifact(db, {
      projectId: null,
      conversationId: conversation.conversation.id,
      runId: run.id,
      taskId: null,
      agentKey: "martin",
      seq: 1,
      purpose: "实现说明",
      contentMd: content,
    });
    expect(stored.status).toBe("written");
    expect(stored.storage).toBe("cloud");
    expect(stored.files).toEqual([
      { path: "cloud-only/retry.py", size: Buffer.byteLength("print('ok')", "utf8"), status: "delivered" },
    ]);

    const retried = await retryArtifact(db, stored.id);
    expect(retried?.status).toBe("written");
    expect(retried?.storage).toBe("cloud");
    expect(retried?.files.map((file) => file.path)).toEqual(["cloud-only/retry.py"]);
  });

  it("migrates the legacy artifact table without losing rows", async () => {
    const root = makeTempRoot();
    const file = path.join(root, "legacy.db");
    const legacy = createDatabase(file);
    // 模拟旧版 artifact 表：project_id NOT NULL，且没有云端部分索引。
    legacy.pragma("foreign_keys = OFF");
    legacy.exec(`
      CREATE TABLE artifact_legacy (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
        conversation_id TEXT REFERENCES conversation(id) ON DELETE SET NULL,
        run_id TEXT REFERENCES run(id) ON DELETE SET NULL,
        task_id TEXT REFERENCES task(id) ON DELETE SET NULL,
        agent_key TEXT NOT NULL,
        seq INTEGER NOT NULL,
        file_name TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        content_md TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        size INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error_code TEXT,
        last_error_message TEXT,
        written_at TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO artifact_legacy SELECT * FROM artifact;
      DROP TABLE artifact;
      ALTER TABLE artifact_legacy RENAME TO artifact;
      CREATE UNIQUE INDEX idx_artifact_path ON artifact(project_id, relative_path);
    `);
    legacy
      .prepare(
        `INSERT INTO artifact
          (id, project_id, conversation_id, run_id, task_id, agent_key, seq, file_name,
           relative_path, content_md, content_hash, size, status, attempts, created_at)
         VALUES (?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'written', 1, ?)`,
      )
      .run(
        "art_legacy",
        "prj_legacy",
        "mark",
        1,
        "01-mark-需求说明.md",
        "runs/legacy/01-mark-需求说明.md",
        "## 需求说明",
        "hash",
        9,
        "2026-12-01T00:00:00.000Z",
      );
    legacy
      .prepare(
        `INSERT INTO file_write_log
          (id, artifact_id, attempt, status, duration_ms, created_at)
         VALUES ('fwl_legacy', 'art_legacy', 1, 'success', 0, ?)`,
      )
      .run("2026-12-01T00:00:00.000Z");
    legacy.close();

    const db = createDatabase(file);
    const columns = db.prepare("PRAGMA table_info(artifact)").all() as {
      name: string;
      notnull: number;
    }[];
    expect(columns.find((column) => column.name === "project_id")?.notnull).toBe(0);

    const preserved = db.prepare("SELECT content_md FROM artifact WHERE id = 'art_legacy'").get() as {
      content_md: string;
    };
    expect(preserved.content_md).toBe("## 需求说明");
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM file_write_log WHERE id = 'fwl_legacy'").get(),
    ).toEqual({ count: 1 });

    const cloud = await writeArtifact(db, {
      projectId: null,
      conversationId: null,
      runId: null,
      taskId: null,
      agentKey: "mark",
      seq: 1,
      purpose: "需求说明",
      contentMd: "## 云端的普通会话产出",
    });
    expect(cloud.projectId).toBeNull();
    expect(cloud.storage).toBe("cloud");
    expect(getArtifact(db, cloud.id)?.contentMd).toBe("## 云端的普通会话产出");
  });
});
