import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET as archiveRoute } from "@/app/api/runtime/archive/route";
import { GET as metricsRoute } from "@/app/api/runtime/metrics/route";
import { archiveRunEvents } from "@/lib/archive";
import { createConversation } from "@/lib/conversations";
import { getDb, resetDbForTests } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";
import { createRun } from "@/lib/runs";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

let dbRoot = "";
let runId = "";

beforeAll(() => {
  dbRoot = makeTempRoot("atoms-runtime-api-");
  process.env.ATOMS_DB_PATH = path.join(dbRoot, "runtime.db");
  const db = getDb();
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  const run = createRun(db, conversation.conversation.id, "指标接口测试");
  runId = run.id;
  appendEvent(db, run.id, "run.started", { payload: {} });
  appendEvent(db, run.id, "plan.created", { payload: {} });
});

afterAll(() => {
  resetDbForTests();
  cleanupTempRoots();
});

describe("runtime observability API", () => {
  it("exposes orchestration metrics and alerts", async () => {
    const response = await metricsRoute();
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      data: { runs: { total: number }; tasks: { total: number }; alerts: unknown[]; events: { live: number } };
    };
    expect(payload.data.runs.total).toBe(1);
    expect(payload.data.events.live).toBeGreaterThanOrEqual(2);
    expect(Array.isArray(payload.data.alerts)).toBe(true);
  });

  it("exposes archived events for a run after archival", async () => {
    const auth = new Request(`http://localhost/api/runtime/archive?run_id=${runId}`);
    const before = await archiveRoute(auth);
    expect(((await before.json()) as { data: { events: unknown[] } }).data.events).toHaveLength(0);

    archiveRunEvents(getDb(), {
      runId,
      before: new Date(Date.now() + 5_000).toISOString(),
    });

    const after = await archiveRoute(auth);
    const payload = (await after.json()) as {
      data: { archivedEvents: number; events: { type: string }[] };
    };
    expect(payload.data.archivedEvents).toBe(2);
    expect(payload.data.events.map((event) => event.type)).toEqual([
      "run.started",
      "plan.created",
    ]);
  });
});
