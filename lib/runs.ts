import { randomUUID } from "node:crypto";
import {
  type AgentKey,
  AGENTS,
  generateAgentMarkdown,
  generateMacroSummary,
  planRun,
  type ProjectContext,
} from "@/lib/agents";
import { addUserMessage, type ConversationSummary, getConversation } from "@/lib/conversations";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { buildRunContext, linkMessageInputs } from "@/lib/attachments";
import {
  finalizeRunArtifactStatus,
  rebuildProjectReadme,
  writeArtifact,
} from "@/lib/artifacts";
import { appendEvent, listRunEvents, type RunEventView } from "@/lib/run-events";

export { appendEvent, listRunEvents };
export type { RunEventView } from "@/lib/run-events";

export type RunStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type TaskStatus = "todo" | "running" | "done" | "failed" | "skipped";

export interface RunSummary {
  id: string;
  conversationId: string;
  triggerType: string;
  triggerId: string | null;
  userInput: string;
  mode: string;
  status: RunStatus;
  cancelRequested: boolean;
  artifactWriteStatus: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RunTask {
  id: string;
  runId: string;
  title: string;
  assigneeKey: Exclude<AgentKey, "macro">;
  status: TaskStatus;
  outputMd: string | null;
  sortOrder: number;
}

interface RunRow {
  id: string;
  conversation_id: string;
  trigger_type: string;
  trigger_id: string | null;
  user_input: string;
  mode: string;
  status: RunStatus;
  cancel_requested: number;
  artifact_write_status: string | null;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
}

interface TaskRow {
  id: string;
  run_id: string;
  title: string;
  assignee_key: Exclude<AgentKey, "macro">;
  status: TaskStatus;
  output_md: string | null;
  sort_order: number;
}

export function toRun(row: RunRow): RunSummary {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    triggerType: row.trigger_type,
    triggerId: row.trigger_id,
    userInput: row.user_input,
    mode: row.mode,
    status: row.status,
    cancelRequested: row.cancel_requested === 1,
    artifactWriteStatus: row.artifact_write_status,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toTask(row: TaskRow): RunTask {
  return {
    id: row.id,
    runId: row.run_id,
    title: row.title,
    assigneeKey: row.assignee_key,
    status: row.status,
    outputMd: row.output_md,
    sortOrder: row.sort_order,
  };
}

export function getRun(db: DB, id: string): RunSummary | null {
  const row = db.prepare("SELECT * FROM run WHERE id = ?").get(id) as RunRow | undefined;
  return row ? toRun(row) : null;
}

export function getLatestRunForConversation(db: DB, conversationId: string): RunSummary | null {
  const row = db
    .prepare("SELECT * FROM run WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(conversationId) as RunRow | undefined;
  return row ? toRun(row) : null;
}

export function listRunTasks(db: DB, runId: string): RunTask[] {
  const rows = db
    .prepare("SELECT * FROM task WHERE run_id = ? ORDER BY sort_order ASC")
    .all(runId) as TaskRow[];
  return rows.map(toTask);
}

function projectContext(
  db: DB,
  conversationId: string,
): (ProjectContext & { id: string }) | null {
  const row = db
    .prepare(
      `SELECT p.id, p.name, p.description, p.folder_path
       FROM conversation c JOIN project p ON p.id = c.project_id
       WHERE c.id = ?`,
    )
    .get(conversationId) as
    | { id: string; name: string; description: string | null; folder_path: string }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    folderPath: row.folder_path,
  };
}

async function persistRunArtifacts(
  db: DB,
  runId: string,
  projectId: string | null,
): Promise<void> {
  if (!projectId) return;
  finalizeRunArtifactStatus(db, runId);
  rebuildProjectReadme(db, projectId);
}

export interface StartRunResult {
  run: RunSummary;
  messageId: string;
  conversation: ConversationSummary;
}

/** Persist the user message and Run, then hand execution to the orchestrator. */
export function startRunForConversation(
  db: DB,
  conversationId: string,
  content: string,
  inputs: { attachmentIds?: unknown; contextRefIds?: unknown } = {},
): { ok: true; value: StartRunResult & { warnings: string[] } } | { ok: false; code: string; message: string; status: number } {
  const cleanedContent = content.replace(/\[fail:(mark|michael|martin|max)\]\s*/gi, "").trim();
  const visibleContent = cleanedContent || content;
  const added = addUserMessage(db, conversationId, visibleContent);
  if (!added.ok) return added;

  const { warnings } = linkMessageInputs(db, added.message.id, conversationId, inputs);

  const plan = planRun(content);
  const now = nowIso();
  const runId = `run_${randomUUID()}`;
  db.prepare(
    `INSERT INTO run
      (id, conversation_id, trigger_type, trigger_id, user_input, mode, status,
       cancel_requested, artifact_write_status, started_at, finished_at)
     VALUES (?, ?, 'user', NULL, ?, ?, 'queued', 0, NULL, NULL, NULL)`,
  ).run(runId, conversationId, content, plan.kind === "decompose" ? "decompose" : "direct");
  db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run(runId, added.message.id);

  const run = getRun(db, runId)!;
  if (process.env.ATOMS_EXECUTOR_DISABLED !== "1") {
    void executeRun(db, runId).catch((error) => {
      console.error("run execution failed", error);
      try {
        db.prepare("UPDATE run SET status = 'failed', finished_at = ?, error_message = ? WHERE id = ?").run(
          nowIso(),
          "executor crashed",
          runId,
        );
      } catch {
        // ignore secondary failure
      }
    });
  }

  return {
    ok: true,
    value: {
      run,
      messageId: added.message.id,
      conversation: added.conversation,
      warnings,
    },
  };
}

export function createRun(
  db: DB,
  conversationId: string,
  input: string,
  options: { triggerType?: "user" | "schedule"; triggerId?: string | null; mode?: string } = {},
): RunSummary {
  const id = `run_${randomUUID()}`;
  db.prepare(
    `INSERT INTO run
      (id, conversation_id, trigger_type, trigger_id, user_input, mode, status,
       cancel_requested, artifact_write_status, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, NULL, NULL, NULL)`,
  ).run(
    id,
    conversationId,
    options.triggerType ?? "user",
    options.triggerId ?? null,
    input,
    options.mode ?? "decompose",
  );
  return getRun(db, id)!;
}

export function requestStop(db: DB, runId: string): RunSummary | null {
  const run = getRun(db, runId);
  if (!run) return null;
  if (run.status === "queued" || run.status === "running") {
    db.prepare("UPDATE run SET cancel_requested = 1 WHERE id = ?").run(runId);
  }
  return getRun(db, runId);
}

export function listRunsForConversation(db: DB, conversationId: string): RunSummary[] {
  const rows = db
    .prepare("SELECT * FROM run WHERE conversation_id = ? ORDER BY rowid DESC")
    .all(conversationId) as RunRow[];
  return rows.map(toRun);
}

export interface RunDetail extends RunSummary {
  tasks: RunTask[];
  events: RunEventView[];
}

export function getRunDetail(db: DB, runId: string): RunDetail | null {
  const run = getRun(db, runId);
  if (!run) return null;
  return { ...run, tasks: listRunTasks(db, runId), events: listRunEvents(db, runId) };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function chunkText(text: string, size = 36): string[] {
  const chars = Array.from(text);
  const chunks: string[] = [];
  for (let index = 0; index < chars.length; index += size) {
    chunks.push(chars.slice(index, index + size).join(""));
  }
  return chunks;
}

function insertAgentMessage(
  db: DB,
  conversationId: string,
  runId: string,
  agentKey: AgentKey,
  content: string,
): void {
  db.prepare(
    `INSERT INTO message (id, conversation_id, sender_type, sender_key, content_md, run_id, created_at)
     VALUES (?, ?, 'agent', ?, ?, ?, ?)`,
  ).run(`msg_${randomUUID()}`, conversationId, agentKey, content, runId, nowIso());
}

function setRunStatus(db: DB, runId: string, status: RunStatus, errorMessage: string | null = null) {
  db.prepare("UPDATE run SET status = ?, finished_at = ?, error_message = ? WHERE id = ?").run(
    status,
    ["done", "failed", "cancelled"].includes(status) ? nowIso() : null,
    errorMessage,
    runId,
  );
}

function skipRemaining(
  db: DB,
  run: RunSummary,
  tasks: RunTask[],
  fromIndex: number,
  reason: string,
): void {
  for (let index = fromIndex; index < tasks.length; index += 1) {
    const task = tasks[index];
    if (task.status === "todo") {
      db.prepare("UPDATE task SET status = 'skipped' WHERE id = ?").run(task.id);
      appendEvent(db, run.id, "task.skipped", {
        agentKey: task.assigneeKey,
        taskId: task.id,
        payload: { reason },
      });
    }
  }
}

export interface ExecuteOptions {
  chunkDelayMs?: number;
  failAgent?: Exclude<AgentKey, "macro">;
  directAgent?: Exclude<AgentKey, "macro">;
}

/** Serial orchestrator: Macro plan → Mark → Michael → Martin → Max → summary. */
export async function executeRun(
  db: DB,
  runId: string,
  options: ExecuteOptions = {},
): Promise<RunSummary> {
  const run = getRun(db, runId);
  if (!run) throw new Error(`run not found: ${runId}`);
  if (["done", "failed", "cancelled"].includes(run.status)) return run;

  const conversation = getConversation(db, run.conversationId);
  if (!conversation) throw new Error(`conversation not found: ${run.conversationId}`);

  const delay = options.chunkDelayMs ?? 35;
  const context = projectContext(db, run.conversationId);
  const runContext = buildRunContext(db, runId);
  const input = run.userInput;
  let plan = planRun(input);
  if (options.directAgent) {
    const agent = options.directAgent;
    plan = {
      kind: "direct",
      tasks: [
        {
          assigneeKey: agent,
          title: `直接执行：${AGENTS[agent].purpose}`,
          purpose: AGENTS[agent].purpose,
          fileName: `${agent}-${AGENTS[agent].purpose}.md`,
        },
      ],
    };
  }
  const failToken = input.match(/\[fail:(mark|michael|martin|max)\]/)?.[1] as
    | Exclude<AgentKey, "macro">
    | undefined;
  const failAgent = options.failAgent ?? failToken ?? null;

  db.prepare("UPDATE run SET status = 'running', started_at = ? WHERE id = ?").run(
    nowIso(),
    runId,
  );
  appendEvent(db, runId, "run.started", { payload: { input } });

  if (plan.kind === "answer") {
    appendEvent(db, runId, "agent.started", { agentKey: "macro" });
    const answer = [
      "## 直接回答",
      "",
      `关于「${input.trim()}」：这是一个可以直接回答的问题。当前 Demo 建议先明确目标与验收标准，再决定是否拆分给团队。`,
      "",
      "如果你希望推进成可交付结果，把目标写得具体一些（例如要改哪个页面、面向谁），Macro 会拆成需求、方案、实现与测试四步。",
    ].join("\n");
    for (const chunk of chunkText(answer)) {
      appendEvent(db, runId, "agent.delta", { agentKey: "macro", payload: { text: chunk } });
      if (delay > 0) await sleep(delay);
      if (getRun(db, runId)?.cancelRequested) {
        setRunStatus(db, runId, "cancelled");
        appendEvent(db, runId, "run.cancelled", {});
        return getRun(db, runId)!;
      }
    }
    insertAgentMessage(db, run.conversationId, runId, "macro", answer);
    appendEvent(db, runId, "agent.message", { agentKey: "macro", payload: { text: answer } });
    setRunStatus(db, runId, "done");
    appendEvent(db, runId, "run.completed", { payload: { summary: answer } });
    db.prepare("UPDATE conversation SET updated_at = ? WHERE id = ?").run(
      nowIso(),
      run.conversationId,
    );
    return getRun(db, runId)!;
  }

  const now = nowIso();
  const tasks: RunTask[] = plan.tasks.map((task, index) => {
    const id = `task_${randomUUID()}`;
    db.prepare(
      `INSERT INTO task (id, run_id, title, assignee_key, status, output_md, sort_order)
       VALUES (?, ?, ?, ?, 'todo', NULL, ?)`,
    ).run(id, runId, task.title, task.assigneeKey, index + 1);
    return {
      id,
      runId,
      title: task.title,
      assigneeKey: task.assigneeKey,
      status: "todo",
      outputMd: null,
      sortOrder: index + 1,
    };
  });

  appendEvent(db, runId, "plan.created", {
    agentKey: "macro",
    payload: {
      title: plan.kind === "direct" ? "直接执行" : `我把目标拆成 ${tasks.length} 项`,
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        assigneeKey: task.assigneeKey,
        status: "todo",
      })),
    },
  });

  if (context?.id) {
    const planMarkdown = [
      "## 计划",
      "",
      `目标：${input.trim()}`,
      "",
      ...tasks.map(
        (task, index) =>
          `${index + 1}. ${AGENTS[task.assigneeKey].name} · ${task.title}`,
      ),
    ].join("\n");
    await writeArtifact(db, {
      projectId: context.id,
      conversationId: run.conversationId,
      runId,
      taskId: null,
      agentKey: "macro",
      seq: 0,
      purpose: "计划",
      contentMd: planMarkdown,
    });
  }

  const completed: { agentKey: AgentKey; title: string }[] = [];

  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index];

    if (getRun(db, runId)?.cancelRequested) {
      skipRemaining(db, run, tasks, index, "用户已停止");
      const summary = generateMacroSummary(input, completed, null, true);
      insertAgentMessage(db, run.conversationId, runId, "macro", summary);
      if (context?.id) {
        await writeArtifact(db, {
          projectId: context.id,
          conversationId: run.conversationId,
          runId,
          taskId: null,
          agentKey: "macro",
          seq: 99,
          purpose: "汇总",
          contentMd: summary,
        });
      }
      await persistRunArtifacts(db, runId, context?.id ?? null);
      setRunStatus(db, runId, "cancelled");
      appendEvent(db, runId, "run.cancelled", { payload: { summary } });
      db.prepare("UPDATE conversation SET updated_at = ? WHERE id = ?").run(
        nowIso(),
        run.conversationId,
      );
      return getRun(db, runId)!;
    }

    db.prepare("UPDATE task SET status = 'running' WHERE id = ?").run(task.id);
    appendEvent(db, runId, "agent.started", {
      agentKey: task.assigneeKey,
      taskId: task.id,
      payload: { title: task.title },
    });

    if (failAgent === task.assigneeKey) {
      db.prepare("UPDATE task SET status = 'failed' WHERE id = ?").run(task.id);
      appendEvent(db, runId, "task.failed", {
        agentKey: task.assigneeKey,
        taskId: task.id,
        payload: { code: "demo_injected_failure", message: "演示注入的失败" },
      });
      skipRemaining(db, run, tasks, index + 1, "上游任务失败");
      const summary = generateMacroSummary(
        input,
        completed,
        { agentKey: task.assigneeKey, title: task.title },
        false,
      );
      insertAgentMessage(db, run.conversationId, runId, "macro", summary);
      if (context?.id) {
        await writeArtifact(db, {
          projectId: context.id,
          conversationId: run.conversationId,
          runId,
          taskId: null,
          agentKey: "macro",
          seq: 99,
          purpose: "汇总",
          contentMd: summary,
        });
      }
      await persistRunArtifacts(db, runId, context?.id ?? null);
      setRunStatus(db, runId, "failed", "demo_injected_failure");
      appendEvent(db, runId, "run.failed", {
        payload: {
          summary,
          failed_agent: task.assigneeKey,
          failed_task_id: task.id,
          error_code: "demo_injected_failure",
        },
      });
      db.prepare("UPDATE conversation SET updated_at = ? WHERE id = ?").run(
        nowIso(),
        run.conversationId,
      );
      return getRun(db, runId)!;
    }

    const output = generateAgentMarkdown(task.assigneeKey, input, context, runContext.text);
    let streamed = "";
    for (const chunk of chunkText(output)) {
      appendEvent(db, runId, "agent.delta", {
        agentKey: task.assigneeKey,
        taskId: task.id,
        payload: { text: chunk },
      });
      streamed += chunk;
      if (delay > 0) await sleep(delay);
      if (getRun(db, runId)?.cancelRequested) {
        db.prepare("UPDATE task SET status = 'skipped' WHERE id = ?").run(task.id);
        appendEvent(db, runId, "task.skipped", {
          agentKey: task.assigneeKey,
          taskId: task.id,
          payload: { reason: "用户已停止" },
        });
        skipRemaining(db, run, tasks, index + 1, "用户已停止");
        const summary = generateMacroSummary(input, completed, null, true);
        insertAgentMessage(db, run.conversationId, runId, "macro", summary);
        if (context?.id) {
          await writeArtifact(db, {
            projectId: context.id,
            conversationId: run.conversationId,
            runId,
            taskId: null,
            agentKey: "macro",
            seq: 99,
            purpose: "汇总",
            contentMd: summary,
          });
        }
        await persistRunArtifacts(db, runId, context?.id ?? null);
        setRunStatus(db, runId, "cancelled");
        appendEvent(db, runId, "run.cancelled", { payload: { summary } });
        db.prepare("UPDATE conversation SET updated_at = ? WHERE id = ?").run(
          nowIso(),
          run.conversationId,
        );
        return getRun(db, runId)!;
      }
    }

    db.prepare("UPDATE task SET status = 'done', output_md = ? WHERE id = ?").run(
      streamed,
      task.id,
    );
    insertAgentMessage(db, run.conversationId, runId, task.assigneeKey, streamed);
    appendEvent(db, runId, "agent.message", {
      agentKey: task.assigneeKey,
      taskId: task.id,
      payload: { text: streamed },
    });
    appendEvent(db, runId, "task.completed", {
      agentKey: task.assigneeKey,
      taskId: task.id,
      payload: { title: task.title },
    });
    completed.push({ agentKey: task.assigneeKey, title: task.title });
    if (context?.id) {
      await writeArtifact(db, {
        projectId: context.id,
        conversationId: run.conversationId,
        runId,
        taskId: task.id,
        agentKey: task.assigneeKey,
        seq: index + 1,
        purpose: plan.tasks[index].purpose,
        contentMd: streamed,
      });
    }
  }

  appendEvent(db, runId, "run.summarizing", { agentKey: "macro" });
  const summary = generateMacroSummary(input, completed, null, false);
  insertAgentMessage(db, run.conversationId, runId, "macro", summary);
  appendEvent(db, runId, "agent.message", { agentKey: "macro", payload: { text: summary } });
  if (context?.id) {
    await writeArtifact(db, {
      projectId: context.id,
      conversationId: run.conversationId,
      runId,
      taskId: null,
      agentKey: "macro",
      seq: 99,
      purpose: "汇总",
      contentMd: summary,
    });
  }
  await persistRunArtifacts(db, runId, context?.id ?? null);
  setRunStatus(db, runId, "done");
  appendEvent(db, runId, "run.completed", { payload: { summary } });
  db.prepare("UPDATE conversation SET updated_at = ? WHERE id = ?").run(
    nowIso(),
    run.conversationId,
  );
  return getRun(db, runId)!;
}
