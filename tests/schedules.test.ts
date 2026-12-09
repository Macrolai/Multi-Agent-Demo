import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createConversation, listRecentMessages } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { createProject } from "@/lib/projects";
import {
  computeNextRun,
  createSchedule,
  dueSchedules,
  getSchedule,
  listScheduleRuns,
  listSchedules,
  runSchedule,
  updateSchedule,
} from "@/lib/schedules";
import { listRunTasks } from "@/lib/runs";
import { tickScheduler } from "@/lib/scheduler";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => cleanupTempRoots());

function projectSetup(db: ReturnType<typeof createDatabase>) {
  const root = makeTempRoot();
  const folder = path.join(root, "project");
  fs.mkdirSync(folder);
  const project = createProject(db, { name: "定时项目", folder_path: folder }, { allowedRoots: [root] });
  if (!project.ok) throw new Error("project setup failed");
  return project.project;
}

describe("schedule calculation", () => {
  it("computes the next daily, weekly and hourly trigger", () => {
    const from = new Date(2026, 11, 9, 10, 30, 0);

    const daily = computeNextRun("daily", "09:00", from);
    expect(new Date(daily!).getDate()).toBe(10);
    expect(new Date(daily!).getHours()).toBe(9);

    const sameDay = computeNextRun("daily", "11:00", from);
    expect(new Date(sameDay!).getDate()).toBe(9);

    const weekly = computeNextRun("weekly", "3,09:00", from);
    expect(new Date(weekly!).getDay()).toBe(3);

    const hourly = computeNextRun("hourly", "15", from);
    expect(new Date(hourly!).getMinutes()).toBe(15);
    expect(new Date(hourly!).getHours()).toBe(11);

    expect(computeNextRun("cron", null, from)).toBeNull();
  });
});

describe("schedule CRUD", () => {
  it("creates a direct schedule with defaults and rejects invalid input", () => {
    const db = createDatabase(":memory:");
    const created = createSchedule(db, {
      name: "每日需求梳理",
      mode: "direct",
      target_agent_key: "martin",
      input_text: "梳理今天的待办需求",
      frequency: "daily",
      at: "09:00",
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.schedule.enabled).toBe(true);
    expect(created.schedule.nextRunAt).toBeTruthy();

    const invalidTarget = createSchedule(db, {
      name: "错误角色",
      mode: "direct",
      target_agent_key: "maxx",
      input_text: "内容",
      frequency: "daily",
      at: "09:00",
    });
    expect(invalidTarget.ok).toBe(false);
    if (!invalidTarget.ok) expect(invalidTarget.error.code).toBe("invalid_target_agent");

    const invalidTime = createSchedule(db, {
      name: "错误时间",
      mode: "direct",
      target_agent_key: "martin",
      input_text: "内容",
      frequency: "daily",
      at: "99:99",
    });
    expect(invalidTime.ok).toBe(false);
    if (!invalidTime.ok) expect(invalidTime.error.code).toBe("invalid_time");
  });

  it("updates fields but refuses to switch mode", () => {
    const db = createDatabase(":memory:");
    const created = createSchedule(db, {
      name: "周报",
      mode: "direct",
      target_agent_key: "mark",
      input_text: "写周报",
      frequency: "weekly",
      at: "1,10:00",
    });
    if (!created.ok) throw new Error("create failed");

    const updated = updateSchedule(db, created.schedule.id, { name: "新周报", enabled: false });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.schedule.name).toBe("新周报");
      expect(updated.schedule.enabled).toBe(false);
      expect(updated.schedule.nextRunAt).toBeNull();
    }

    const modeSwitch = updateSchedule(db, created.schedule.id, { mode: "decompose" });
    expect(modeSwitch.ok).toBe(false);
    if (!modeSwitch.ok) expect(modeSwitch.error.code).toBe("invalid_mode");
  });

  it("requires an available project folder", () => {
    const db = createDatabase(":memory:");
    const project = projectSetup(db);
    fs.rmSync(project.folderPath, { recursive: true, force: true });

    const created = createSchedule(db, {
      name: "目录异常",
      mode: "decompose",
      input_text: "做方案",
      frequency: "daily",
      at: "09:00",
      project_id: project.id,
    });
    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.error.code).toBe("folder_unavailable");
  });
});

describe("schedule execution", () => {
  it("runs a direct schedule in the bound project and records history", async () => {
    const db = createDatabase(":memory:");
    const project = projectSetup(db);
    const created = createSchedule(db, {
      name: "直接执行任务",
      mode: "direct",
      target_agent_key: "martin",
      input_text: "补充实现说明",
      frequency: "daily",
      at: "09:00",
      project_id: project.id,
    });
    if (!created.ok) throw new Error("create failed");

    const result = await runSchedule(db, created.schedule.id, { chunkDelayMs: 0 });

    expect(result?.status).toBe("succeeded");
    expect(result?.runId).toBeTruthy();
    expect(result?.conversationId).toBeTruthy();
    const conversation = db
      .prepare("SELECT project_id, title FROM conversation WHERE id = ?")
      .get(result!.conversationId) as { project_id: string; title: string };
    expect(conversation.project_id).toBe(project.id);
    expect(conversation.title).toBe("直接执行任务");

    const tasks = listRunTasks(db, result!.runId!);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].assigneeKey).toBe("martin");

    const messages = listRecentMessages(db, result!.conversationId!, { limit: 10 });
    expect(messages.items.some((message) => message.senderKey === "martin")).toBe(true);

    const runs = listScheduleRuns(db, created.schedule.id);
    expect(runs[0].status).toBe("succeeded");
    expect(runs[0].runId).toBe(result!.runId);
    expect(getSchedule(db, created.schedule.id)?.nextRunAt).toBeTruthy();
  });

  it("runs a decompose schedule and creates several tasks", async () => {
    const db = createDatabase(":memory:");
    const created = createSchedule(db, {
      name: "拆解执行任务",
      mode: "decompose",
      input_text: "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
      frequency: "daily",
      at: "09:00",
    });
    if (!created.ok) throw new Error("create failed");

    const result = await runSchedule(db, created.schedule.id, { chunkDelayMs: 0 });

    expect(result?.status).toBe("succeeded");
    expect(listRunTasks(db, result!.runId!).length).toBeGreaterThanOrEqual(2);
  });

  it("fails without creating a Run when the project folder is unavailable", async () => {
    const db = createDatabase(":memory:");
    const project = projectSetup(db);
    const created = createSchedule(db, {
      name: "目录失败任务",
      mode: "decompose",
      input_text: "做方案",
      frequency: "daily",
      at: "09:00",
      project_id: project.id,
    });
    if (!created.ok) throw new Error("create failed");
    const conversationCount = (db.prepare("SELECT COUNT(*) AS count FROM conversation").get() as { count: number }).count;
    fs.rmSync(project.folderPath, { recursive: true, force: true });

    const result = await runSchedule(db, created.schedule.id, { chunkDelayMs: 0 });

    expect(result?.status).toBe("failed");
    expect(result?.runId).toBeNull();
    expect(result?.errorCode).toBe("folder_unavailable");
    const after = (db.prepare("SELECT COUNT(*) AS count FROM conversation").get() as { count: number }).count;
    expect(after).toBe(conversationCount);
    const runs = listScheduleRuns(db, created.schedule.id);
    expect(runs[0].errorCode).toBe("folder_unavailable");
  });

  it("claims due schedules once and advances next_run_at", async () => {
    const db = createDatabase(":memory:");
    const created = createSchedule(db, {
      name: "到期任务",
      mode: "direct",
      target_agent_key: "mark",
      input_text: "到点执行",
      frequency: "daily",
      at: "09:00",
    });
    if (!created.ok) throw new Error("create failed");
    db.prepare("UPDATE schedule SET next_run_at = ? WHERE id = ?").run(
      new Date(Date.now() - 60_000).toISOString(),
      created.schedule.id,
    );

    const due = dueSchedules(db);
    expect(due.map((schedule) => schedule.id)).toContain(created.schedule.id);
    expect(dueSchedules(db)).toHaveLength(0);
    expect(getSchedule(db, created.schedule.id)?.nextRunAt).toBeTruthy();

    await tickScheduler(db);
    expect(listSchedules(db)[0].id).toBe(created.schedule.id);
  });
});

describe("schedule project scope", () => {
  it("rejects a decompose schedule with a target role", () => {
    const db = createDatabase(":memory:");
    const result = createSchedule(db, {
      name: "拆解带角色",
      mode: "decompose",
      target_agent_key: "martin",
      input_text: "做方案",
      frequency: "daily",
      at: "09:00",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("invalid_target_agent");
  });

  it("keeps the schedule after its project is deleted and clears project_id", async () => {
    const db = createDatabase(":memory:");
    const project = projectSetup(db);
    const created = createSchedule(db, {
      name: "项目删除后",
      mode: "direct",
      target_agent_key: "mark",
      input_text: "继续执行",
      frequency: "daily",
      at: "09:00",
      project_id: project.id,
    });
    if (!created.ok) throw new Error("create failed");

    const { deleteProject } = await import("@/lib/projects");
    expect(deleteProject(db, project.id).ok).toBe(true);

    const schedule = getSchedule(db, created.schedule.id);
    expect(schedule?.projectId).toBeNull();
    const result = await runSchedule(db, created.schedule.id, { chunkDelayMs: 0 });
    expect(result?.status).toBe("succeeded");
    const conversation = db.prepare("SELECT project_id FROM conversation WHERE id = ?").get(result!.conversationId!) as {
      project_id: string | null;
    };
    expect(conversation.project_id).toBeNull();
  });
});
