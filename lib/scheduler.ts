import type { DB } from "@/lib/db";
import { dueSchedules, runSchedule } from "@/lib/schedules";

const GLOBAL_KEY = "__atomsSchedulerStarted";
let running = false;

export async function tickScheduler(db: DB): Promise<void> {
  if (running) return;
  running = true;
  try {
    const due = dueSchedules(db);
    for (const schedule of due) {
      try {
        await runSchedule(db, schedule.id, { scheduledAt: new Date().toISOString() });
      } catch (error) {
        console.error("schedule execution failed", schedule.id, error);
      }
    }
  } finally {
    running = false;
  }
}

/** Single-process demo scheduler (plan §9.4). Duplicate starts are ignored. */
export function startScheduler(db: DB): void {
  const globalObject = globalThis as unknown as Record<string, boolean>;
  if (globalObject[GLOBAL_KEY]) return;
  globalObject[GLOBAL_KEY] = true;
  const timer = setInterval(() => {
    void tickScheduler(db);
  }, 30_000);
  timer.unref?.();
  void tickScheduler(db);
}
