#!/usr/bin/env node
/**
 * Phase 3 pressure baseline: SQLite write contention with N competing workers.
 * Usage: node scripts/pressure-bench.mjs [--tasks 240] [--events 150]
 *
 * Each worker is a separate OS process opening the same WAL database, mirroring
 * the claim/heartbeat/complete write pattern of lib/attempts.ts. This measures
 * the real multi-process contention that a single-process scheduler cannot.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const workerScript = path.join(dirname, "pressure-worker.mjs");

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? Number.parseInt(process.argv[index + 1], 10) : fallback;
}

const TASKS = argValue("tasks", 240);
const EVENTS = argValue("events", 150);
const WORKER_COUNTS = [1, 2, 4, 8];

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS run (id TEXT PRIMARY KEY, status TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo',
  version INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_attempt (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL,
  status TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT NOT NULL UNIQUE,
  lease_until TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_attempt_active
  ON task_attempt(task_id) WHERE status IN ('leased', 'running');
CREATE TABLE IF NOT EXISTS run_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

function prepareDb(file) {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.exec(SCHEMA);
  return db;
}

function seedWork(file, count) {
  const db = prepareDb(file);
  const insertRun = db.prepare("INSERT OR REPLACE INTO run (id, status) VALUES (?, 'running')");
  const insertTask = db.prepare(
    "INSERT INTO task (id, run_id, status, version, sort_order) VALUES (?, 'run_bench', 'todo', 0, ?)",
  );
  const seed = db.transaction(() => {
    insertRun.run("run_bench");
    for (let index = 0; index < count; index += 1) {
      insertTask.run(`task_${index}`, index);
    }
  });
  seed();
  db.close();
}

function runWorker(file, workerId, mode, count) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [workerScript, file, workerId, mode, String(count)],
      { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const line = stdout.trim().split("\n").filter(Boolean).at(-1);
        try {
          resolve(JSON.parse(line));
        } catch {
          resolve({
            workerId,
            mode,
            error: error?.message ?? (stderr || "worker produced no result"),
          });
        }
      },
    );
  });
}

function percentile(values, ratio) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

function summarize(mode, workers, results, wallMs) {
  const claims = results.reduce((sum, item) => sum + (item.claimed ?? 0), 0);
  const busy = results.reduce((sum, item) => sum + (item.busy ?? 0), 0);
  const errors = results.filter((item) => item.error);
  const latencies = results.flatMap((item) => item.claimLatencies ?? []);
  const writeLatencies = results.flatMap((item) => item.writeLatencies ?? []);
  return {
    mode,
    workers,
    wallMs: Math.round(wallMs),
    claimed: claims,
    claimedPerSec: Math.round((claims / Math.max(wallMs, 1)) * 1000),
    busy,
    busyRate: Number((busy / Math.max(claims + busy, 1)).toFixed(4)),
    claimP50Ms: Number(percentile(latencies, 0.5).toFixed(2)),
    claimP95Ms: Number(percentile(latencies, 0.95).toFixed(2)),
    writeP95Ms: Number(percentile(writeLatencies, 0.95).toFixed(2)),
    errors: errors.map((item) => item.error).slice(0, 3),
  };
}

async function benchClaims(workers, mode = "claim-immediate") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atoms-bench-claim-"));
  const file = path.join(root, "bench.db");
  seedWork(file, TASKS);
  const startedAt = Date.now();
  const results = await Promise.all(
    Array.from({ length: workers }, (_, index) =>
      runWorker(file, `worker_${index}`, mode, TASKS + 100),
    ),
  );
  const wallMs = Date.now() - startedAt;
  const db = prepareDb(file);
  const remaining = db.prepare("SELECT COUNT(*) AS value FROM task WHERE status != 'done'").get();
  const attempts = db.prepare("SELECT COUNT(*) AS value FROM task_attempt").get();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  return {
    ...summarize(mode, workers, results, wallMs),
    tasks: TASKS,
    remaining: remaining.value,
    attempts: attempts.value,
  };
}

async function benchWrites(workers) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atoms-bench-write-"));
  const file = path.join(root, "bench.db");
  seedWork(file, 1);
  const startedAt = Date.now();
  const results = await Promise.all(
    Array.from({ length: workers }, (_, index) =>
      runWorker(file, `worker_${index}`, "write", Math.ceil(EVENTS / workers) + 10),
    ),
  );
  const wallMs = Date.now() - startedAt;
  const db = prepareDb(file);
  const events = db.prepare("SELECT COUNT(*) AS value FROM run_event").get();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  return {
    ...summarize("event-write", workers, results, wallMs),
    events: events.value,
    writesPerSec: Math.round((events.value / Math.max(wallMs, 1)) * 1000),
  };
}

const report = {
  environment: {
    platform: `${process.platform} ${process.arch}`,
    node: process.version,
    sqlite: new Database(":memory:").prepare("SELECT sqlite_version() AS v").get().v,
    cpus: os.cpus().length,
  },
  tasks: TASKS,
  events: EVENTS,
  claimRuns: [],
  writeRuns: [],
  deferredComparison: null,
};

for (const workers of WORKER_COUNTS) {
  report.claimRuns.push(await benchClaims(workers));
}
report.deferredComparison = await benchClaims(4, "claim-deferred");
for (const workers of WORKER_COUNTS) {
  report.writeRuns.push(await benchWrites(workers));
}

console.log(JSON.stringify(report, null, 2));
