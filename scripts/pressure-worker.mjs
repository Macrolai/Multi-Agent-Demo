#!/usr/bin/env node
/** One competing worker for scripts/pressure-bench.mjs (separate OS process). */
import Database from "better-sqlite3";

const [, , file, workerId, mode, rawCount] = process.argv;
const limit = Number.parseInt(rawCount, 10);
const db = new Database(file);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("busy_timeout = 5000");

const claimLatencies = [];
const writeLatencies = [];
let claimed = 0;
let busy = 0;
let writeErrors = 0;

const claim = db.transaction(() => {
  const task = db
    .prepare("SELECT id, version FROM task WHERE status = 'todo' ORDER BY sort_order ASC LIMIT 1")
    .get();
  if (!task) return null;
  const taken = db
    .prepare(
      "UPDATE task SET status = 'running', version = version + 1 WHERE id = ? AND status = 'todo' AND version = ?",
    )
    .run(task.id, task.version);
  if (taken.changes !== 1) return null;
  const attemptNo = 1;
  const attemptId = `attempt_${workerId}_${task.id}`;
  db.prepare(
    `INSERT INTO task_attempt
      (id, run_id, task_id, attempt_no, status, worker_id, fencing_token, idempotency_key, lease_until, created_at)
     VALUES (?, 'run_bench', ?, ?, 'running', ?, ?, ?, ?, ?)`,
  ).run(
    attemptId,
    task.id,
    attemptNo,
    workerId,
    attemptNo,
    `${workerId}:${task.id}:${attemptNo}`,
    new Date(Date.now() + 60_000).toISOString(),
    new Date().toISOString(),
  );
  return { attemptId, taskId: task.id };
});

const complete = db.transaction((taskId, attemptId) => {
  const now = new Date().toISOString();
  db.prepare("UPDATE task_attempt SET status = 'succeeded' WHERE id = ?").run(attemptId);
  db.prepare("UPDATE task SET status = 'done', version = version + 1 WHERE id = ?").run(taskId);
  db.prepare("INSERT INTO run_event (run_id, type, created_at) VALUES ('run_bench', 'task.completed', ?)").run(now);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (mode.startsWith("claim")) {
  const claimImmediate = mode === "claim-immediate";
  for (let index = 0; index < limit; index += 1) {
    const startedAt = process.hrtime.bigint();
    let claimedTask = null;
    try {
      claimedTask = claimImmediate ? claim.immediate() : claim();
    } catch (error) {
      if (String(error?.code ?? "").includes("SQLITE_BUSY")) busy += 1;
      else throw error;
    }
    claimLatencies.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
    if (!claimedTask) {
      if (claimed === 0) await sleep(2);
      continue;
    }
    claimed += 1;
    await sleep(1);
    const writeStartedAt = process.hrtime.bigint();
    try {
      complete.immediate(claimedTask.taskId, claimedTask.attemptId);
    } catch (error) {
      if (String(error?.code ?? "").includes("SQLITE_BUSY")) busy += 1;
      else throw error;
    }
    writeLatencies.push(Number(process.hrtime.bigint() - writeStartedAt) / 1e6);
  }
} else {
  const insert = db.prepare(
    "INSERT INTO run_event (run_id, type, created_at) VALUES ('run_bench', 'bench.event', ?)",
  );
  for (let index = 0; index < limit; index += 1) {
    const startedAt = process.hrtime.bigint();
    try {
      insert.run(new Date().toISOString());
      writeLatencies.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
    } catch (error) {
      if (String(error?.code ?? "").includes("SQLITE_BUSY")) busy += 1;
      else writeErrors += 1;
    }
  }
}

db.close();
console.log(
  JSON.stringify({
    workerId,
    mode,
    claimed,
    busy,
    writeErrors,
    claimLatencies,
    writeLatencies,
  }),
);
