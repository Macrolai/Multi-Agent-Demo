import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { archiveOldEvents, archiveRunEvents, listAllRunEvents, listArchivedRunEvents } from "@/lib/archive";
import { createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";
import {
  createRun,
  executeRun,
  getRun,
  getRunDetail,
  listRunEvents,
} from "@/lib/runs";
import { getRunSnapshot, writeRunSnapshotFromDb } from "@/lib/snapshots";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => {
  cleanupTempRoots();
});

function seedRun(db: ReturnType<typeof createDatabase>, input = "今天几号") {
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  const run = createRun(db, conversation.conversation.id, input);
  return { conversation: conversation.conversation, run };
}

describe("run snapshots", () => {
  it("materializes a terminal snapshot and can rebuild it without touching execution state", async () => {
    const db = createDatabase(":memory:");
    const { run } = seedRun(db);
    await executeRun(db, run.id, { chunkDelayMs: 0 });

    const snapshot = getRunSnapshot(db, run.id)!;
    expect(snapshot).toMatchObject({ runId: run.id, status: "done", version: 1 });
    expect(getRunDetail(db, run.id)?.snapshot).toMatchObject({ status: "done" });

    const rebuilt = writeRunSnapshotFromDb(db, run.id)!;
    expect(rebuilt.version).toBe(2);
    expect(getRun(db, run.id)?.status).toBe("done");
  });

  it("degrades to null when the snapshot table is dropped (rollback drill)", async () => {
    const db = createDatabase(":memory:");
    const { run } = seedRun(db);
    await executeRun(db, run.id, { chunkDelayMs: 0 });
    expect(getRunSnapshot(db, run.id)).not.toBeNull();

    db.exec("DROP TABLE run_snapshot");
    expect(getRunSnapshot(db, run.id)).toBeNull();
    // 快照缺失不影响主链路读取。
    expect(getRunDetail(db, run.id)?.snapshot).toBeNull();
    expect(getRunDetail(db, run.id)?.status).toBe("done");
  });
});

describe("event archival", () => {
  it("moves expired events to the archive while keeping live and audit reads consistent", () => {
    const db = createDatabase(":memory:");
    const { run } = seedRun(db);
    const first = appendEvent(db, run.id, "run.started", { payload: { step: 1 } })!;
    const second = appendEvent(db, run.id, "plan.created", { payload: { step: 2 } })!;
    appendEvent(db, run.id, "run.completed", { payload: { step: 3 } });
    db.prepare("UPDATE run_event SET created_at = ? WHERE seq = ?").run(
      new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
      first.seq,
    );

    expect(archiveOldEvents(db, { env: {} , limit: 100 })).toBe(0);
    const archived = archiveOldEvents(db, {
      env: { ATOMS_EVENT_RETENTION_DAYS: "7" },
      limit: 100,
    });
    expect(archived).toBe(1);

    const live = listRunEvents(db, run.id);
    expect(live.map((event) => event.seq)).toEqual([second.seq, second.seq + 1]);
    const archivedEvents = listArchivedRunEvents(db, run.id);
    expect(archivedEvents.map((event) => event.seq)).toEqual([first.seq]);
    expect(listAllRunEvents(db, run.id).map((event) => event.seq)).toEqual([
      first.seq,
      second.seq,
      second.seq + 1,
    ]);
  });

  it("archives a single run up to a cutoff and tolerates a rolled-back archive table", () => {
    const db = createDatabase(":memory:");
    const { run } = seedRun(db);
    appendEvent(db, run.id, "one", {});
    appendEvent(db, run.id, "two", {});
    const future = new Date(Date.now() + 5_000).toISOString();
    expect(archiveRunEvents(db, { before: future })).toBe(2);
    expect(listRunEvents(db, run.id)).toHaveLength(0);
    expect(listArchivedRunEvents(db, run.id)).toHaveLength(2);

    db.exec("DROP TABLE run_event_archive");
    expect(archiveRunEvents(db, { before: future })).toBe(0);
    expect(listArchivedRunEvents(db, run.id)).toEqual([]);
  });
});

describe("phase 3 migration and rollback drill", () => {
  it("upgrades an old database additively and survives dropping the new tables", () => {
    const root = makeTempRoot("atoms-migrate3-");
    const file = path.join(root, "atoms.db");

    const initial = createDatabase(file);
    const { run } = seedRun(initial);
    initial.close();

    // 模拟阶段 3 之前的数据库：移除新增表。
    const raw = new Database(file);
    raw.exec("DROP TABLE IF EXISTS run_snapshot; DROP TABLE IF EXISTS run_event_archive;");
    raw.close();

    const upgraded = createDatabase(file);
    const tables = (
      upgraded
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(tables).toContain("run_snapshot");
    expect(tables).toContain("run_event_archive");
    // 既有 Run 数据保留，升级后可正常写入快照与归档。
    expect(getRun(upgraded, run.id)).not.toBeNull();
    expect(writeRunSnapshotFromDb(upgraded, run.id)).not.toBeNull();
    appendEvent(upgraded, run.id, "upgraded.event", {});
    expect(archiveRunEvents(upgraded, { before: new Date(Date.now() + 5_000).toISOString() })).toBe(1);

    // 回滚演练：删除阶段 3 表后，核心读取接口仍可工作。
    upgraded.exec("DROP TABLE run_snapshot; DROP TABLE run_event_archive;");
    appendEvent(upgraded, run.id, "post-rollback.event", {});
    expect(getRun(upgraded, run.id)).not.toBeNull();
    expect(getRunDetail(upgraded, run.id)?.snapshot).toBeNull();
    expect(listRunEvents(upgraded, run.id).length).toBeGreaterThan(0);
    upgraded.close();

    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}-wal`, { force: true });
    fs.rmSync(`${file}-shm`, { force: true });
  });
});
