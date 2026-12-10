#!/usr/bin/env node
/**
 * API-level end-to-end smoke test. Requires a running server:
 *   ATOMS_BASE_URL=http://127.0.0.1:3100 npm run smoke
 * Covers: project + task + run/SSE completion + artifacts + direct schedule.
 */
import fs from "node:fs";
import path from "node:path";

const base = process.env.ATOMS_BASE_URL ?? "http://127.0.0.1:3100";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(label, condition, detail = "") {
  if (condition) {
    console.log(`ok: ${label}`);
  } else {
    failures += 1;
    console.error(`FAIL: ${label}${detail ? ` (${detail})` : ""}`);
  }
}

async function login() {
  const response = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: process.env.ATOMS_LOGIN_USERNAME ?? "atoms",
      password: process.env.ATOMS_LOGIN_PASSWORD ?? "atoms",
    }),
  });
  const raw = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
  const cookie = raw?.split(";")[0];
  if (!response.ok || !cookie) {
    console.error("FAIL: login (check ATOMS_LOGIN_USERNAME / ATOMS_LOGIN_PASSWORD)");
    process.exit(1);
  }
  return cookie;
}

const cookie = await login();

async function json(url, options = {}) {
  const response = await fetch(`${base}${url}`, {
    ...options,
    headers: { ...(options.headers ?? {}), cookie },
  });
  const payload = await response.json().catch(() => null);
  return { response, payload };
}

const folder = path.join(process.cwd(), "demo-workspace", `smoke-${process.pid}`);
fs.rmSync(folder, { recursive: true, force: true });
fs.mkdirSync(folder, { recursive: true });

const project = await json("/api/projects", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ name: `Smoke ${Date.now()}`, folder_path: folder }),
});
check("project created", project.response.ok, JSON.stringify(project.payload?.error));
if (!project.response.ok) process.exit(1);

const conversation = await json("/api/conversations", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ project_id: project.payload.data.id }),
});
check("task created", conversation.response.ok);
const conversationId = conversation.payload.data.id;

const sent = await json(`/api/conversations/${conversationId}/messages`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    content: "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
  }),
});
check("message accepted", sent.response.ok);
const runId = sent.payload.data.run_id;

let run = null;
for (let attempt = 0; attempt < 80; attempt += 1) {
  const result = await json(`/api/runs/${runId}`);
  run = result.payload?.data;
  if (run && ["done", "failed", "cancelled"].includes(run.status)) break;
  await sleep(250);
}
check("run completed", run?.status === "done", run?.status);
check("run wrote artifacts", run?.artifactWriteStatus === "all_written", run?.artifactWriteStatus);
check("run has 4 tasks", run?.tasks?.length === 4, String(run?.tasks?.length));

const artifacts = await json(`/api/projects/${project.payload.data.id}/artifacts`);
const files = artifacts.payload?.data ?? [];
check("6 artifact records", files.length === 6, String(files.length));
check("all artifacts written", files.every((artifact) => artifact.status === "written"));
for (const artifact of files) {
  check(
    `file exists: ${artifact.fileName}`,
    fs.existsSync(path.join(folder, artifact.relativePath)),
  );
}
check("README index updated", fs.readFileSync(path.join(folder, "README.md"), "utf8").includes(runId));

const schedule = await json("/api/schedules", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    name: `Smoke 定时 ${Date.now()}`,
    mode: "direct",
    target_agent_key: "martin",
    input_text: "整理实现待办",
    frequency: "daily",
    at: "09:00",
  }),
});
check("schedule created", schedule.response.ok);
const scheduleId = schedule.payload?.data?.id;
const ran = await json(`/api/schedules/${scheduleId}/run`, { method: "POST" });
check("schedule ran", ran.payload?.data?.status === "succeeded", ran.payload?.data?.status);

await json(`/api/schedules/${scheduleId}`, { method: "DELETE" });
const deleted = await json(`/api/projects/${project.payload.data.id}`, { method: "DELETE" });
check("project deleted", deleted.response.ok);
fs.rmSync(folder, { recursive: true, force: true });

if (failures > 0) {
  console.error(`${failures} smoke check(s) failed`);
  process.exit(1);
}
console.log("smoke: all checks passed");
