#!/usr/bin/env node
/**
 * Screenshot regression aid. Requires a running server and local Chrome.
 *
 *   ATOMS_BASE_URL=http://127.0.0.1:3100 npm run visual:check
 *   ATOMS_BASE_URL=http://127.0.0.1:3100 npm run visual:update
 *
 * Baselines live in visual-baselines/. Current shots are written to
 * artifacts/visual-current/ (ignored by git).
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = process.env.ATOMS_BASE_URL ?? "http://127.0.0.1:3100";
const chromePath =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const update = process.argv.includes("--update");
const port = Number(process.env.CHROME_DEBUG_PORT ?? 9333);
const root = process.cwd();
const baselineDir = path.join(root, "visual-baselines");
const currentDir = path.join(root, "artifacts", "visual-current");
const views = [
  { name: "home-1440", url: "/", width: 1440, height: 900 },
  { name: "home-375", url: "/", width: 375, height: 812 },
  { name: "schedules-1440", url: "/schedules", width: 1440, height: 900 },
  { name: "schedules-375", url: "/schedules", width: 375, height: 812 },
];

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
    throw new Error("login failed; check ATOMS_LOGIN_USERNAME / ATOMS_LOGIN_PASSWORD");
  }
  return {
    header: cookie,
    value: cookie.slice(cookie.indexOf("=") + 1),
  };
}

const session = await login();
const authHeaders = { cookie: session.header };

try {
  const projects = await fetch(`${base}/api/projects`, { headers: authHeaders }).then((response) => response.json());
  const project = projects?.data?.[0];
  if (project) {
    views.push({ name: "project-1440", url: `/projects/${project.id}`, width: 1440, height: 900 });
  }
  const conversations = await fetch(`${base}/api/conversations?limit=1`, { headers: authHeaders }).then((response) =>
    response.json(),
  );
  const conversation = conversations?.data?.[0];
  if (conversation) {
    views.push({ name: "task-1440", url: `/tasks/${conversation.id}`, width: 1440, height: 900 });
    views.push({ name: "task-375", url: `/tasks/${conversation.id}`, width: 375, height: 812 });
  }
} catch {
  console.log("skipping project/task views (server data unavailable)");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
fs.mkdirSync(currentDir, { recursive: true });
if (update) fs.mkdirSync(baselineDir, { recursive: true });
// A per-run profile avoids lock contention with other headless Chrome sessions.
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "atoms-visual-profile-"));

const chrome = spawn(
  chromePath,
  [
    "--headless=new",
    "--disable-gpu",
    // Keep screenshots deterministic: reveal the static placeholder instead of
    // capturing arbitrary frames of the composer's typing animation.
    "--force-prefers-reduced-motion",
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "about:blank",
  ],
  { stdio: "ignore" },
);

try {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await fetch(`http://127.0.0.1:${port}/json/version`);
      break;
    } catch {
      await sleep(250);
    }
  }

  const target = await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(`${base}/`)}`,
    { method: "PUT" },
  ).then((response) => response.json());
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();
  let resolveLoad;
  let loaded = new Promise((resolve) => (resolveLoad = resolve));
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message.result);
      pending.delete(message.id);
    }
    if (message.method === "Page.loadEventFired") resolveLoad();
  };
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  const targetUrl = new URL(base);
  await send("Network.setCookie", {
    name: "atoms_session",
    value: session.value,
    domain: targetUrl.hostname,
    path: "/",
    secure: targetUrl.protocol === "https:",
  });
  const failures = [];
  for (const view of views) {
    await send("Emulation.setDeviceMetricsOverride", {
      width: view.width,
      height: view.height,
      deviceScaleFactor: 1,
      mobile: view.width < 600,
    });
    await send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    loaded = new Promise((resolve) => (resolveLoad = resolve));
    await send("Page.navigate", { url: `${base}${view.url}` });
    await Promise.race([loaded, sleep(5000)]);
    await sleep(1200);
    // The native textarea caret blinks and would make screenshots flaky.
    await send("Runtime.evaluate", {
      expression:
        "document.activeElement instanceof HTMLElement && document.activeElement.blur()",
    });
    await sleep(300);
    const image = await send("Page.captureScreenshot", { format: "png" });    const buffer = Buffer.from(image.data, "base64");
    const hash = createHash("sha256").update(buffer).digest("hex");
    fs.writeFileSync(path.join(currentDir, `${view.name}.png`), buffer);

    const baselineFile = path.join(baselineDir, `${view.name}.json`);
    if (update) {
      fs.writeFileSync(
        baselineFile,
        `${JSON.stringify({ hash, width: view.width, height: view.height }, null, 2)}\n`,
      );
      console.log(`baseline updated: ${view.name}`);
      continue;
    }
    if (!fs.existsSync(baselineFile)) {
      console.log(`no baseline for ${view.name} (run npm run visual:update first)`);
      failures.push(view.name);
      continue;
    }
    const baseline = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
    if (baseline.hash !== hash) {
      console.log(`MISMATCH: ${view.name}`);
      failures.push(view.name);
    } else {
      console.log(`ok: ${view.name}`);
    }
  }
  socket.close();
  if (failures.length > 0 && !update) {
    console.error(`visual regression: ${failures.length} view(s) changed`);
    process.exitCode = 1;
  }
} finally {
  chrome.kill();
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
  } catch {
    // the browser may still be releasing files; the OS temp dir handles it
  }
}
