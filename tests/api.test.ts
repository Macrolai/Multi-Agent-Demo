import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET as listProjects, POST as postProject } from "@/app/api/projects/route";
import { GET as getProject } from "@/app/api/projects/[id]/route";
import { POST as validateFolder } from "@/app/api/runtime/folders/validate/route";
import { GET as listConversationsRoute, POST as postConversation } from "@/app/api/conversations/route";
import {
  GET as listMessagesRoute,
  POST as postMessage,
} from "@/app/api/conversations/[id]/messages/route";
import { resetDbForTests } from "@/lib/db";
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
    expect((await listed.json()).data).toHaveLength(1);

    const recent = await listConversationsRoute(
      new Request("http://localhost/api/conversations?limit=20"),
    );
    expect((await recent.json()).data[0].id).toBe(conversation.id);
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
