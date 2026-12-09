/**
 * Dev-only demo data. Creates two projects under ./demo-workspace and one
 * sample task so the D1 sidebar/header have something to show. Never exposed
 * through the UI or the public API (plan §18).
 */
import fs from "node:fs";
import path from "node:path";
import { addUserMessage, createConversation, listConversations } from "../lib/conversations";
import { createDatabase } from "../lib/db";
import { createProject, listProjects } from "../lib/projects";

const db = createDatabase();
const workspace = path.join(process.cwd(), "demo-workspace");
fs.mkdirSync(workspace, { recursive: true });

const names = ["官网改版", "移动端调研"];
for (const name of names) {
  const folder = path.join(workspace, name);
  fs.mkdirSync(folder, { recursive: true });
  const existing = db.prepare("SELECT id FROM project WHERE name = ?").get(name);
  if (existing) {
    console.log(`skip existing project: ${name}`);
    continue;
  }
  const result = createProject(db, {
    name,
    description: name === "官网改版" ? "登录页与首页改版" : "移动端体验调研",
    folder_path: folder,
  });
  if (!result.ok) {
    console.error(`failed to create ${name}:`, result.errors);
    process.exitCode = 1;
  } else {
    console.log(`created project: ${name}`);
  }
}

const projects = listProjects(db, { verify: false });
const first = projects.find((project) => project.name === "官网改版") ?? projects[0];
if (first && listConversations(db, { projectId: first.id }).length === 0) {
  const created = createConversation(db, { project_id: first.id });
  if (created.ok) {
    addUserMessage(db, created.conversation.id, "帮我做一份登录页改版方案");
    console.log(`created demo task under ${first.name}`);
  }
}

console.log(`database: ${process.env.ATOMS_DB_PATH ?? path.join(process.cwd(), "data", "atoms.db")}`);
