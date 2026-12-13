import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET as listProjects, POST as postProject } from "@/app/api/projects/route";
import {
  DELETE as deleteProjectRoute,
  GET as getProject,
  PATCH as patchProject,
} from "@/app/api/projects/[id]/route";
import { POST as verifyFolder } from "@/app/api/projects/[id]/folder/verify/route";
import { GET as folderStatus } from "@/app/api/projects/[id]/folder/status/route";
import { POST as rebindProjectRoute } from "@/app/api/projects/[id]/folder/rebind/route";
import { GET as projectConversations } from "@/app/api/projects/[id]/conversations/route";
import { POST as openFolderRoute } from "@/app/api/runtime/folders/open/route";
import { POST as uploadAttachment } from "@/app/api/attachments/route";
import { DELETE as deleteAttachmentRoute } from "@/app/api/attachments/[id]/route";
import { GET as listSchedulesRoute, POST as createScheduleRoute } from "@/app/api/schedules/route";
import {
  DELETE as deleteScheduleRoute,
  GET as getScheduleRoute,
  PATCH as patchScheduleRoute,
} from "@/app/api/schedules/[id]/route";
import { POST as runScheduleRoute } from "@/app/api/schedules/[id]/run/route";
import { GET as scheduleRunsRoute } from "@/app/api/schedules/[id]/runs/route";
import {
  DELETE as deleteConversationRoute,
  GET as getConversationRoute,
  PATCH as patchConversation,
} from "@/app/api/conversations/[id]/route";
import { POST as validateFolder } from "@/app/api/runtime/folders/validate/route";
import { GET as listConversationsRoute, POST as postConversation } from "@/app/api/conversations/route";
import {
  GET as listMessagesRoute,
  POST as postMessage,
} from "@/app/api/conversations/[id]/messages/route";
import { getDb, resetDbForTests } from "@/lib/db";
import { getArtifact, writeArtifact } from "@/lib/artifacts";
import { executeRun } from "@/lib/runs";
import { GET as getRunRoute } from "@/app/api/runs/[id]/route";
import { GET as eventsRoute } from "@/app/api/runs/[id]/events/route";
import { GET as runContextRoute } from "@/app/api/runs/[id]/context/route";
import { GET as messageContextRoute } from "@/app/api/messages/[id]/context/route";
import { POST as previewContextRoute } from "@/app/api/context/preview/route";
import { POST as stopRoute } from "@/app/api/runs/[id]/stop/route";
import { POST as retryRoute } from "@/app/api/runs/[id]/retry/route";
import { GET as listArtifactsRoute } from "@/app/api/projects/[id]/artifacts/route";
import { GET as getArtifactRoute } from "@/app/api/artifacts/[id]/route";
import { GET as getArtifactFileRoute } from "@/app/api/artifacts/[id]/files/route";
import { DELETE as deleteMessageRoute } from "@/app/api/messages/[id]/route";
import { POST as retryArtifactRoute } from "@/app/api/artifacts/[id]/retry/route";
import { POST as retryFailedRoute } from "@/app/api/projects/[id]/artifacts/retry-failed/route";
import { MARKER_FILE } from "@/lib/folders";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

let workspace = "";
let dbRoot = "";

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeAll(() => {
  workspace = makeTempRoot("atoms-api-workspace-");
  dbRoot = makeTempRoot("atoms-api-db-");
  process.env.ATOMS_DB_PATH = path.join(dbRoot, "test.db");
  process.env.ATOMS_ALLOWED_ROOTS = workspace;
});

afterAll(() => {
  resetDbForTests();
  cleanupTempRoots();
});

describe("projects API", () => {
  it("rejects a project without a folder", async () => {
    const response = await postProject(
      jsonRequest("http://localhost/api/projects", "POST", { name: "无文件夹" }),
    );
    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error.code).toBe("folder_required");
  });

  it("creates a project and exposes it in the sidebar list", async () => {
    const folder = path.join(workspace, "官网改版");
    fs.mkdirSync(folder);
    const response = await postProject(
      jsonRequest("http://localhost/api/projects", "POST", {
        name: "官网改版",
        description: "登录页与首页改版",
        folder_path: folder,
      }),
    );

    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.data.name).toBe("官网改版");
    expect(payload.data.folderStatus).toBe("ok");
    expect(fs.existsSync(path.join(folder, MARKER_FILE))).toBe(true);

    const list = await listProjects();
    const listPayload = await list.json();
    expect(listPayload.data.map((project: { name: string }) => project.name)).toContain("官网改版");

    const detail = await getProject(new Request(`http://localhost/api/projects/${payload.data.id}`), {
      params: Promise.resolve({ id: payload.data.id }),
    });
    expect(detail.status).toBe(200);
    expect((await detail.json()).data.id).toBe(payload.data.id);
  });

  it("returns 409 for a duplicate project name", async () => {
    const folder = path.join(workspace, "另一个文件夹");
    fs.mkdirSync(folder);
    const response = await postProject(
      jsonRequest("http://localhost/api/projects", "POST", {
        name: "官网改版",
        folder_path: folder,
      }),
    );

    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("duplicate_name");
  });

  it("validates a folder without writing a marker", async () => {
    const folder = path.join(workspace, "待校验");
    fs.mkdirSync(folder);
    const response = await validateFolder(
      jsonRequest("http://localhost/api/runtime/folders/validate", "POST", { path: folder }),
    );

    const payload = await response.json();
    expect(payload.data.ok).toBe(true);
    expect(payload.data.writable).toBe(true);
    expect(fs.existsSync(path.join(folder, MARKER_FILE))).toBe(false);
  });
});

describe("conversations API", () => {
  it("creates a task under a project and stores its first message", async () => {
    const projectList = await listProjects();
    const project = (await projectList.json()).data[0];

    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", { project_id: project.id }),
    );
    expect(created.status).toBe(201);
    const conversation = (await created.json()).data;
    expect(conversation.projectId).toBe(project.id);

    const posted = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "帮我做一份登录页改版方案",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(posted.status).toBe(201);
    const messagePayload = await posted.json();
    expect(messagePayload.data.conversation.title).toBe("帮我做一份登录页改版方案");

    const listed = await listMessagesRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}/messages`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect((await listed.json()).data.items).toHaveLength(1);

    const recent = await listConversationsRoute(
      new Request("http://localhost/api/conversations?limit=20"),
    );
    expect((await recent.json()).data[0].id).toBe(conversation.id);
  });

  it("persists quote replies through the messages API", async () => {
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {}),
    );
    const conversation = (await created.json()).data;
    const first = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "原始消息",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const firstPayload = await first.json();

    const reply = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "引用回复",
        reply_to_message_id: firstPayload.data.message_id,
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(reply.status).toBe(201);

    const listed = await listMessagesRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}/messages?limit=10`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const items = (await listed.json()).data.items;
    expect(items.at(-1).replyToMessageId).toBe(firstPayload.data.message_id);
    expect(items.at(-1).replyTo.contentMd).toBe("原始消息");

    const other = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {}),
    );
    const otherConversation = (await other.json()).data;
    const cross = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${otherConversation.id}/messages`, "POST", {
        content: "跨会话引用",
        reply_to_message_id: firstPayload.data.message_id,
      }),
      { params: Promise.resolve({ id: otherConversation.id }) },
    );
    expect(cross.status).toBe(400);
    expect((await cross.json()).error.code).toBe("reply_target_cross_conversation");
  });

  it("reports the latest run status in conversation summaries", async () => {
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {}),
    );
    const conversation = (await created.json()).data;
    expect(conversation.latestRunStatus).toBeNull();

    const sent = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const runId = (await sent.json()).data.run_id as string;

    const queued = await getConversationRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect((await queued.json()).data.latestRunStatus).toBe("queued");

    await executeRun(getDb(), runId, { chunkDelayMs: 0 });

    const done = await getConversationRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect((await done.json()).data.latestRunStatus).toBe("done");
  });

  it("returns 404 for a missing conversation", async () => {
    const response = await postMessage(
      jsonRequest("http://localhost/api/conversations/conv_missing/messages", "POST", {
        content: "你好",
      }),
      { params: Promise.resolve({ id: "conv_missing" }) },
    );
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe("conversation_not_found");
  });
});

describe("project editing, rebinding and deletion API", () => {
  async function createProjectViaApi(name: string, folderName: string) {
    const folder = path.join(workspace, folderName);
    fs.mkdirSync(folder, { recursive: true });
    const response = await postProject(
      jsonRequest("http://localhost/api/projects", "POST", { name, folder_path: folder }),
    );
    const payload = await response.json();
    return payload.data as { id: string; name: string; folderPath: string };
  }

  it("edits only the name and description", async () => {
    const project = await createProjectViaApi("可编辑项目", "editable");
    const response = await patchProject(
      jsonRequest(`http://localhost/api/projects/${project.id}`, "PATCH", {
        name: "已改名",
        description: "新的描述",
        folder_path: "/tmp/should-be-ignored",
      }),
      { params: Promise.resolve({ id: project.id }) },
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.data.name).toBe("已改名");
    expect(payload.data.description).toBe("新的描述");
    expect(payload.data.folderPath).toBe(project.folderPath);
  });

  it("returns 409 when renaming onto an existing name", async () => {
    const project = await createProjectViaApi("重名目标", "dup-target");
    const other = await createProjectViaApi("重名来源", "dup-source");

    const response = await patchProject(
      jsonRequest(`http://localhost/api/projects/${other.id}`, "PATCH", { name: " 重名目标 " }),
      { params: Promise.resolve({ id: other.id }) },
    );
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("duplicate_name");
    expect(project.id).toBeTruthy();
  });

  it("re-verifies and reports a missing folder", async () => {
    const project = await createProjectViaApi("会丢失的项目", "will-disappear");
    fs.rmSync(project.folderPath, { recursive: true, force: true });

    const response = await verifyFolder(
      new Request(`http://localhost/api/projects/${project.id}/folder/verify`, { method: "POST" }),
      { params: Promise.resolve({ id: project.id }) },
    );
    const payload = await response.json();
    expect(payload.data.folder_status).toBe("missing");

    const status = await folderStatus(
      new Request(`http://localhost/api/projects/${project.id}/folder/status`),
      { params: Promise.resolve({ id: project.id }) },
    );
    expect((await status.json()).data.folder_status).toBe("missing");
  });

  it("rebinds a project to a new folder", async () => {
    const project = await createProjectViaApi("重绑项目", "rebind-old");
    const newFolder = path.join(workspace, "rebind-new");
    fs.mkdirSync(newFolder, { recursive: true });

    const response = await rebindProjectRoute(
      jsonRequest(`http://localhost/api/projects/${project.id}/folder/rebind`, "POST", {
        folder_path: newFolder,
        migrate: true,
      }),
      { params: Promise.resolve({ id: project.id }) },
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.data.project.folderPath).toBe(fs.realpathSync(newFolder));
    expect(payload.data.migration).toEqual({ copied: 0, skipped: 0, conflicts: 0, missing: 0 });
    expect(fs.existsSync(path.join(project.folderPath, MARKER_FILE))).toBe(false);
    expect(fs.existsSync(path.join(newFolder, MARKER_FILE))).toBe(true);
  });

  it("lists all tasks of a project for the drawer", async () => {
    const project = await createProjectViaApi("任务抽屉项目", "drawer");
    for (const title of ["任务一", "任务二"]) {
      const created = await postConversation(
        jsonRequest("http://localhost/api/conversations", "POST", {
          project_id: project.id,
          title,
        }),
      );
      expect(created.status).toBe(201);
    }

    const response = await projectConversations(
      new Request(`http://localhost/api/projects/${project.id}/conversations`),
      { params: Promise.resolve({ id: project.id }) },
    );
    const payload = await response.json();
    expect(payload.data.map((item: { title: string }) => item.title)).toEqual(["任务二", "任务一"]);
  });

  it("archives and restores a project and hides its tasks until restored", async () => {
    const project = await createProjectViaApi("可归档项目", "archivable");
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {
        project_id: project.id,
        title: "项目内任务",
      }),
    );
    const conversation = (await created.json()).data;

    const archived = await patchProject(
      jsonRequest(`http://localhost/api/projects/${project.id}`, "PATCH", {
        archived: true,
      }),
      { params: Promise.resolve({ id: project.id }) },
    );
    expect(archived.status).toBe(200);
    expect((await archived.json()).data.archivedAt).toBeTruthy();

    const activeProjects = await listProjects(
      new Request("http://localhost/api/projects"),
    );
    const activeIds = ((await activeProjects.json()).data as { id: string }[]).map(
      (item) => item.id,
    );
    expect(activeIds).not.toContain(project.id);

    const archivedProjects = await listProjects(
      new Request("http://localhost/api/projects?archived=only"),
    );
    const archivedIds = ((await archivedProjects.json()).data as { id: string }[]).map(
      (item) => item.id,
    );
    expect(archivedIds).toContain(project.id);

    const visibleTasks = await listConversationsRoute(
      new Request("http://localhost/api/conversations"),
    );
    const visibleTaskIds = ((await visibleTasks.json()).data as { id: string }[]).map(
      (item) => item.id,
    );
    expect(visibleTaskIds).not.toContain(conversation.id);

    const restored = await patchProject(
      jsonRequest(`http://localhost/api/projects/${project.id}`, "PATCH", {
        archived: false,
      }),
      { params: Promise.resolve({ id: project.id }) },
    );
    expect(restored.status).toBe(200);
    expect((await restored.json()).data.archivedAt).toBeNull();

    const restoredTasks = await listConversationsRoute(
      new Request("http://localhost/api/conversations"),
    );
    const restoredTaskIds = ((await restoredTasks.json()).data as { id: string }[]).map(
      (item) => item.id,
    );
    expect(restoredTaskIds).toContain(conversation.id);
  });

  it("rejects a non-boolean archive flag", async () => {
    const project = await createProjectViaApi("归档校验项目", "archive-invalid");
    const response = await patchProject(
      jsonRequest(`http://localhost/api/projects/${project.id}`, "PATCH", {
        archived: "yes",
      }),
      { params: Promise.resolve({ id: project.id }) },
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("invalid_archived");
  });

  it("deletes application records but keeps the folder and its files", async () => {
    const project = await createProjectViaApi("删除项目", "to-delete");
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", { project_id: project.id }),
    );
    const conversation = (await created.json()).data;
    fs.writeFileSync(path.join(project.folderPath, "runs", "keep.md"), "# keep");

    const response = await deleteProjectRoute(
      new Request(`http://localhost/api/projects/${project.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: project.id }) },
    );
    expect(response.status).toBe(200);

    const detail = await getProject(
      new Request(`http://localhost/api/projects/${project.id}`),
      { params: Promise.resolve({ id: project.id }) },
    );
    expect(detail.status).toBe(404);
    expect(fs.existsSync(path.join(project.folderPath, MARKER_FILE))).toBe(false);
    expect(fs.existsSync(path.join(project.folderPath, "runs", "keep.md"))).toBe(true);

    const messages = await listMessagesRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}/messages`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(messages.status).toBe(404);
  });

  it("reports an unavailable picker or opens a missing folder without crashing", async () => {
    const openResponse = await openFolderRoute(
      jsonRequest("http://localhost/api/runtime/folders/open", "POST", {
        path: path.join(workspace, "does-not-exist"),
      }),
    );
    expect(openResponse.status).toBe(500);
    expect((await openResponse.json()).error.code).toBe("open_failed");
  });
});

describe("folder unavailable guard API", () => {
  it("returns 409 for new tasks and messages when the folder disappeared", async () => {
    const folder = path.join(workspace, "guard-folder");
    fs.mkdirSync(folder, { recursive: true });
    const created = await postProject(
      jsonRequest("http://localhost/api/projects", "POST", {
        name: "目录守卫",
        folder_path: folder,
      }),
    );
    const project = (await created.json()).data;
    const conversationResponse = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", { project_id: project.id }),
    );
    const conversation = (await conversationResponse.json()).data;

    fs.rmSync(project.folderPath, { recursive: true, force: true });

    const messageResponse = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "还能发送吗",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(messageResponse.status).toBe(409);
    expect((await messageResponse.json()).error.code).toBe("folder_unavailable");

    const taskResponse = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", { project_id: project.id }),
    );
    expect(taskResponse.status).toBe(409);
    expect((await taskResponse.json()).error.code).toBe("folder_unavailable");
  });
});

describe("runs API", () => {
  const LONG_INPUT = "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明";

  async function createConversationViaApi(projectName: string, folderName: string) {
    const folder = path.join(workspace, folderName);
    fs.mkdirSync(folder, { recursive: true });
    const created = await postProject(
      jsonRequest("http://localhost/api/projects", "POST", {
        name: projectName,
        folder_path: folder,
      }),
    );
    const project = (await created.json()).data;
    const conversation = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", { project_id: project.id }),
    );
    return (await conversation.json()).data as { id: string; projectId: string };
  }

  it("creates a run on send, exposes detail and replays SSE events", async () => {
    const conversation = await createConversationViaApi("执行 API 项目", "runs-api");
    const sent = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: LONG_INPUT,
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(sent.status).toBe(201);
    const payload = await sent.json();
    const runId = payload.data.run_id as string;
    expect(runId).toMatch(/^run_/);

    const detail = await getRunRoute(new Request(`http://localhost/api/runs/${runId}`), {
      params: Promise.resolve({ id: runId }),
    });
    const detailPayload = await detail.json();
    expect(detailPayload.data.status).toBe("queued");

    await executeRun(getDb(), runId, { chunkDelayMs: 0 });

    const done = await getRunRoute(new Request(`http://localhost/api/runs/${runId}`), {
      params: Promise.resolve({ id: runId }),
    });
    const donePayload = await done.json();
    expect(donePayload.data.status).toBe("done");
    expect(donePayload.data.tasks).toHaveLength(4);
    expect(donePayload.data.context).toMatchObject({
      version: 1,
      budgetChars: 12_000,
      usedChars: 0,
      truncated: false,
    });
    expect(donePayload.data.context.sections).toEqual([]);
    expect(donePayload.data.context.source).toBe("message_snapshot");
    expect(typeof donePayload.data.context.text).toBe("string");

    const contextResponse = await runContextRoute(
      new Request(`http://localhost/api/runs/${runId}/context`),
      { params: Promise.resolve({ id: runId }) },
    );
    expect(contextResponse.status).toBe(200);
    expect((await contextResponse.json()).data.source).toBe("message_snapshot");

    const stream = await eventsRoute(
      new Request(`http://localhost/api/runs/${runId}/events?after_seq=0`),
      { params: Promise.resolve({ id: runId }) },
    );
    const body = await stream.text();
    expect(body).toContain('"type":"run.started"');
    expect(body).toContain('"type":"plan.created"');
    expect(body).toContain('"type":"run.completed"');

    const messages = await listMessagesRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}/messages?limit=10`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect((await messages.json()).data.items).toHaveLength(6);
  });

  it("stops a queued run and retries with the original input", async () => {
    const conversation = await createConversationViaApi("停止 API 项目", "runs-stop");
    const sent = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: LONG_INPUT,
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const runId = (await sent.json()).data.run_id as string;

    const stopped = await stopRoute(
      new Request(`http://localhost/api/runs/${runId}/stop`, { method: "POST" }),
      { params: Promise.resolve({ id: runId }) },
    );
    const stoppedPayload = await stopped.json();
    expect(stoppedPayload.data.run.cancelRequested).toBe(true);

    const originalDetail = await getRunRoute(
      new Request(`http://localhost/api/runs/${runId}`),
      { params: Promise.resolve({ id: runId }) },
    );
    const originalPayload = await originalDetail.json();
    expect(originalPayload.data.triggerMessageId).toBeTruthy();

    const retried = await retryRoute(
      new Request(`http://localhost/api/runs/${runId}/retry`, { method: "POST" }),
      { params: Promise.resolve({ id: runId }) },
    );
    expect(retried.status).toBe(201);
    const retriedPayload = await retried.json();
    expect(retriedPayload.data.run.id).not.toBe(runId);
    expect(retriedPayload.data.run.userInput).toBe(LONG_INPUT);
    expect(retriedPayload.data.run.status).toBe("queued");
    expect(retriedPayload.data.run.triggerMessageId).toBe(
      originalPayload.data.triggerMessageId,
    );
  });

  it("paginates messages through the API", async () => {
    const conversation = await createConversationViaApi("分页 API 项目", "runs-page");
    for (let index = 1; index <= 12; index += 1) {
      await postMessage(
        jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
          content: `第 ${index} 条消息`,
        }),
        { params: Promise.resolve({ id: conversation.id }) },
      );
    }

    const response = await listMessagesRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}/messages?limit=10`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const payload = await response.json();
    expect(payload.data.items).toHaveLength(10);
    expect(payload.data.has_more).toBe(true);
    expect(payload.data.total_before).toBe(2);
    expect(payload.data.items[0].contentMd).toBe("第 3 条消息");
    expect(payload.data.items.at(-1).contentMd).toBe("第 12 条消息");
  });
});

describe("conversation immutability and deletion API", () => {
  it("archives and restores a conversation without losing its messages", async () => {
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {}),
    );
    const conversation = (await created.json()).data;
    await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "归档后仍应保留",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );

    const archived = await patchConversation(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}`, "PATCH", {
        archived: true,
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(archived.status).toBe(200);
    expect((await archived.json()).data.archivedAt).toBeTruthy();

    const visible = await listConversationsRoute(
      new Request("http://localhost/api/conversations"),
    );
    const visibleIds = ((await visible.json()).data as { id: string }[]).map(
      (item) => item.id,
    );
    expect(visibleIds).not.toContain(conversation.id);

    const archivedList = await listConversationsRoute(
      new Request("http://localhost/api/conversations?archived=only"),
    );
    const archivedIds = ((await archivedList.json()).data as { id: string }[]).map(
      (item) => item.id,
    );
    expect(archivedIds).toContain(conversation.id);

    const archivedMessages = await listMessagesRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}/messages`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(archivedMessages.status).toBe(200);
    expect((await archivedMessages.json()).data.items).toHaveLength(1);

    const restored = await patchConversation(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}`, "PATCH", {
        archived: false,
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(restored.status).toBe(200);
    expect((await restored.json()).data.archivedAt).toBeNull();
    const restoredIds = ((await (
      await listConversationsRoute(new Request("http://localhost/api/conversations"))
    ).json()).data as { id: string }[]).map((item) => item.id);
    expect(restoredIds).toContain(conversation.id);
  });

  it("rejects changing project_id, allows title edits and deletes the task", async () => {
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {}),
    );
    const conversation = (await created.json()).data;

    const immutable = await patchConversation(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}`, "PATCH", {
        project_id: "prj_other",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(immutable.status).toBe(400);
    expect((await immutable.json()).error.code).toBe("immutable_field");

    const renamed = await patchConversation(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}`, "PATCH", {
        title: "新的标题",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).data.title).toBe("新的标题");

    const deleted = await deleteConversationRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(deleted.status).toBe(200);
    const detail = await getConversationRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(detail.status).toBe(404);
  });
});

describe("artifacts API", () => {
  it("lists project artifacts, returns detail and retries a written artifact", async () => {
    const folder = path.join(workspace, "artifacts-api");
    fs.mkdirSync(folder, { recursive: true });
    const created = await postProject(
      jsonRequest("http://localhost/api/projects", "POST", {
        name: "产出 API 项目",
        folder_path: folder,
      }),
    );
    const project = (await created.json()).data;
    const conversationResponse = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", { project_id: project.id }),
    );
    const conversation = (await conversationResponse.json()).data;
    const sent = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const runId = (await sent.json()).data.run_id as string;
    await executeRun(getDb(), runId, { chunkDelayMs: 0 });

    const list = await listArtifactsRoute(
      new Request(`http://localhost/api/projects/${project.id}/artifacts`),
      { params: Promise.resolve({ id: project.id }) },
    );
    const artifacts = (await list.json()).data as { id: string; status: string }[];
    expect(artifacts).toHaveLength(6);
    expect(artifacts.every((artifact) => artifact.status === "written")).toBe(true);

    const detail = await getArtifactRoute(
      new Request(`http://localhost/api/artifacts/${artifacts[0].id}`),
      { params: Promise.resolve({ id: artifacts[0].id }) },
    );
    const artifact = (await detail.json()).data;
    expect(artifact.contentMd.length).toBeGreaterThan(0);
    expect(artifact.relativePath).toContain("runs/");

    const retried = await retryArtifactRoute(
      new Request(`http://localhost/api/artifacts/${artifacts[0].id}/retry`, { method: "POST" }),
      { params: Promise.resolve({ id: artifacts[0].id }) },
    );
    expect(retried.status).toBe(200);
    expect((await retried.json()).data.status).toBe("written");

    const retryAll = await retryFailedRoute(
      new Request(`http://localhost/api/projects/${project.id}/artifacts/retry-failed`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id: project.id }) },
    );
    expect((await retryAll.json()).data.retried).toBe(0);
  });

  it("deletes an ordinary message together with its cloud artifacts", async () => {
    const db = getDb();
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {}),
    );
    const conversation = (await created.json()).data;
    const runId = "run_delete_cascade";
    db.prepare(
      "INSERT INTO run (id, conversation_id, user_input, status) VALUES (?, ?, ?, 'done')",
    ).run(runId, conversation.id, "删除级联测试");
    const messageId = "msg_delete_cascade";
    db.prepare(
      "INSERT INTO message (id, conversation_id, sender_type, sender_key, content_md, run_id, created_at) VALUES (?, ?, 'agent', 'martin', ?, ?, ?)",
    ).run(messageId, conversation.id, "实现", runId, new Date().toISOString());
    const artifact = await writeArtifact(db, {
      projectId: null,
      conversationId: conversation.id,
      runId,
      taskId: null,
      agentKey: "martin",
      seq: 1,
      purpose: "实现",
      contentMd: "```python file=scripts/crawl.py\nprint('ok')\n```",
    });

    const response = await deleteMessageRoute(
      new Request(`http://localhost/api/messages/${messageId}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: messageId }) },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data.deleted_artifacts).toBe(1);

    expect(getArtifact(db, artifact.id)).toBeNull();
    const files = await getArtifactFileRoute(
      new Request(
        `http://localhost/api/artifacts/${artifact.id}/files?path=${encodeURIComponent("scripts/crawl.py")}`,
      ),
      { params: Promise.resolve({ id: artifact.id }) },
    );
    expect(files.status).toBe(404);
    const remaining = db
      .prepare("SELECT count(*) AS total FROM message WHERE id = ?")
      .get(messageId) as { total: number };
    expect(remaining.total).toBe(0);
  });

  it("refuses to delete messages in a project conversation", async () => {
    const folder = path.join(workspace, "delete-message-project");
    fs.mkdirSync(folder, { recursive: true });
    const created = await postProject(
      jsonRequest("http://localhost/api/projects", "POST", {
        name: "删除保护项目",
        folder_path: folder,
      }),
    );
    const project = (await created.json()).data;
    const conversationResponse = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", { project_id: project.id }),
    );
    const conversation = (await conversationResponse.json()).data;
    const messageId = "msg_project_delete";
    getDb()
      .prepare(
        "INSERT INTO message (id, conversation_id, sender_type, sender_key, content_md, run_id, created_at) VALUES (?, ?, 'user', NULL, ?, NULL, ?)",
      )
      .run(messageId, conversation.id, "项目消息", new Date().toISOString());

    const response = await deleteMessageRoute(
      new Request(`http://localhost/api/messages/${messageId}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: messageId }) },
    );
    expect(response.status).toBe(409);
  });

  it("returns a generated file from a conversation artifact", async () => {
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {}),
    );
    const conversation = (await created.json()).data;
    const artifact = await writeArtifact(getDb(), {
      projectId: null,
      conversationId: conversation.id,
      runId: null,
      taskId: null,
      agentKey: "martin",
      seq: 1,
      purpose: "实现",
      contentMd: "```python file=scripts/crawl.py\nprint('ok')\n```",
    });

    const response = await getArtifactFileRoute(
      new Request(
        `http://localhost/api/artifacts/${artifact.id}/files?path=${encodeURIComponent("scripts/crawl.py")}`,
      ),
      { params: Promise.resolve({ id: artifact.id }) },
    );
    expect(response.status).toBe(200);
    const file = (await response.json()).data;
    expect(file.path).toBe("scripts/crawl.py");
    expect(file.content).toContain("print('ok')");
    expect(file.storage).toBe("cloud");

    const missing = await getArtifactFileRoute(
      new Request(
        `http://localhost/api/artifacts/${artifact.id}/files?path=${encodeURIComponent("scripts/none.py")}`,
      ),
      { params: Promise.resolve({ id: artifact.id }) },
    );
    expect(missing.status).toBe(404);
  });
});

describe("attachments and context API", () => {
  it("uploads a file, attaches it to a message and returns it with the message", async () => {
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {}),
    );
    const conversation = (await created.json()).data;
    const history = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", { title: "历史上下文" }),
    );
    const historyConversation = (await history.json()).data;

    const form = new FormData();
    form.set("file", new File(["# 需求\n登录页改版"], "需求.md", { type: "text/markdown" }));
    form.set("conversation_id", conversation.id);
    const upload = await uploadAttachment(new Request("http://localhost/api/attachments", {
      method: "POST",
      body: form,
    }));
    expect(upload.status).toBe(201);
    const attachment = (await upload.json()).data;
    expect(attachment.name).toBe("需求.md");
    expect(attachment.kind).toBe("text");

    const sent = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "参考附件做方案",
        attachment_ids: [attachment.id],
        context_ref_ids: [historyConversation.id],
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(sent.status).toBe(201);
    const sentPayload = await sent.json();
    expect(sentPayload.data.warnings).toEqual([]);

    const messages = await listMessagesRoute(
      new Request(`http://localhost/api/conversations/${conversation.id}/messages?limit=10`),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const items = (await messages.json()).data.items;
    expect(items[0].attachments).toHaveLength(1);
    expect(items[0].attachments[0].name).toBe("需求.md");
    expect(items[0].contextRefs[0].title).toBe("历史上下文");

    const blocked = await deleteAttachmentRoute(
      new Request(`http://localhost/api/attachments/${attachment.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: attachment.id }) },
    );
    expect(blocked.status).toBe(400);
    expect((await blocked.json()).error.code).toBe("attachment_in_use");
  });

  it("rejects an upload without a file", async () => {
    const upload = await uploadAttachment(
      new Request("http://localhost/api/attachments", { method: "POST", body: new FormData() }),
    );
    expect(upload.status).toBe(400);
    expect((await upload.json()).error.code).toBe("file_required");
  });
});

describe("schedules API", () => {
  it("creates, lists, runs, edits and deletes a schedule", async () => {
    const created = await createScheduleRoute(
      jsonRequest("http://localhost/api/schedules", "POST", {
        name: "每日需求梳理",
        mode: "direct",
        target_agent_key: "martin",
        input_text: "梳理今天的待办需求",
        frequency: "daily",
        at: "09:00",
      }),
    );
    expect(created.status).toBe(201);
    const schedule = (await created.json()).data;
    expect(schedule.enabled).toBe(true);
    expect(schedule.nextRunAt).toBeTruthy();

    const list = await listSchedulesRoute();
    expect((await list.json()).data.map((item: { id: string }) => item.id)).toContain(schedule.id);

    const detail = await getScheduleRoute(
      new Request(`http://localhost/api/schedules/${schedule.id}`),
      { params: Promise.resolve({ id: schedule.id }) },
    );
    expect((await detail.json()).data.schedule.id).toBe(schedule.id);

    const modeSwitch = await patchScheduleRoute(
      jsonRequest(`http://localhost/api/schedules/${schedule.id}`, "PATCH", {
        mode: "decompose",
      }),
      { params: Promise.resolve({ id: schedule.id }) },
    );
    expect(modeSwitch.status).toBe(400);
    expect((await modeSwitch.json()).error.code).toBe("invalid_mode");

    const run = await runScheduleRoute(
      new Request(`http://localhost/api/schedules/${schedule.id}/run`, { method: "POST" }),
      { params: Promise.resolve({ id: schedule.id }) },
    );
    expect(run.status).toBe(200);
    const runPayload = await run.json();
    expect(runPayload.data.status).toBe("succeeded");
    expect(runPayload.data.runId).toBeTruthy();

    const history = await scheduleRunsRoute(
      new Request(`http://localhost/api/schedules/${schedule.id}/runs`),
      { params: Promise.resolve({ id: schedule.id }) },
    );
    expect((await history.json()).data[0].status).toBe("succeeded");

    const deleted = await deleteScheduleRoute(
      new Request(`http://localhost/api/schedules/${schedule.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: schedule.id }) },
    );
    expect(deleted.status).toBe(200);
  });

  it("rejects a direct schedule without a target role", async () => {
    const response = await createScheduleRoute(
      jsonRequest("http://localhost/api/schedules", "POST", {
        name: "缺角色",
        mode: "direct",
        input_text: "内容",
        frequency: "daily",
        at: "09:00",
      }),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("invalid_target_agent");
  });
});

describe("attachment limits API", () => {
  it("rejects more than five attachments on one message", async () => {
    const created = await postConversation(
      jsonRequest("http://localhost/api/conversations", "POST", {}),
    );
    const conversation = (await created.json()).data;
    const response = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "太多附件",
        attachment_ids: ["a1", "a2", "a3", "a4", "a5", "a6"],
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("too_many_files");
  });
});

describe("context audit and preview API", () => {
  it("returns send-time snapshots and live rebuilds for message audit", async () => {
    const conversation = (
      await (
        await postConversation(jsonRequest("http://localhost/api/conversations", "POST", {}))
      ).json()
    ).data;
    const sent = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "审计消息",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const messageId = (await sent.json()).data.message_id as string;

    const snapshot = await messageContextRoute(
      new Request(`http://localhost/api/messages/${messageId}/context`),
      { params: Promise.resolve({ id: messageId }) },
    );
    const snapshotPayload = await snapshot.json();
    expect(snapshotPayload.data.snapshot).toBe(true);
    expect(snapshotPayload.data.context.source).toBe("send_snapshot");

    getDb().prepare("DELETE FROM message_context_snapshot WHERE message_id = ?").run(messageId);
    const live = await messageContextRoute(
      new Request(`http://localhost/api/messages/${messageId}/context`),
      { params: Promise.resolve({ id: messageId }) },
    );
    const livePayload = await live.json();
    expect(livePayload.data.snapshot).toBe(false);
    expect(livePayload.data.context.source).toBe("live");
  });

  it("previews draft context with a manual priority order", async () => {
    const conversation = (
      await (
        await postConversation(jsonRequest("http://localhost/api/conversations", "POST", {}))
      ).json()
    ).data;
    const first = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "被引用的消息",
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const firstMessageId = (await first.json()).data.message_id as string;
    const other = (
      await (
        await postConversation(jsonRequest("http://localhost/api/conversations", "POST", {}))
      ).json()
    ).data;
    const otherMessage = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${other.id}/messages`, "POST", {
        content: "引用会话内容 MESSAGE_REF_MARKER",
      }),
      { params: Promise.resolve({ id: other.id }) },
    );
    const otherMessageId = (await otherMessage.json()).data.message_id as string;

    const preview = await previewContextRoute(
      jsonRequest("http://localhost/api/context/preview", "POST", {
        conversation_id: conversation.id,
        context_ref_ids: [other.id],
        context_ref_message_ids: [otherMessageId],
        reply_to_message_id: firstMessageId,
        context_priority: ["message_refs", "explicit_refs", "quote"],
      }),
    );
    expect(preview.status).toBe(200);
    const view = (await preview.json()).data;
    expect(view.source).toBe("preview");
    expect(view.sections.map((section: { kind: string }) => section.kind)).toEqual([
      "message_refs",
      "explicit_refs",
      "quote",
    ]);
    expect(view.text).toContain("引用会话内容");
    expect(view.text).toContain("消息引用");
    expect(typeof view.usedChars).toBe("number");

    const sent = await postMessage(
      jsonRequest(`http://localhost/api/conversations/${conversation.id}/messages`, "POST", {
        content: "带消息引用的发送",
        context_ref_message_ids: [otherMessageId],
      }),
      { params: Promise.resolve({ id: conversation.id }) },
    );
    const sentMessageId = (await sent.json()).data.message_id as string;
    const sentAudit = await messageContextRoute(
      new Request(`http://localhost/api/messages/${sentMessageId}/context`),
      { params: Promise.resolve({ id: sentMessageId }) },
    );
    const sentView = (await sentAudit.json()).data.context;
    expect(sentView.sections.some((section: { kind: string }) => section.kind === "message_refs")).toBe(
      true,
    );
  });
});
