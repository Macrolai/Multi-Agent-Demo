import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/lib/db";
import {
  MARKER_FILE,
  validateFolderPath,
  writeMarker,
} from "@/lib/folders";
import { createProject, listProjects, verifyProject } from "@/lib/projects";
import { createConversation } from "@/lib/conversations";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => cleanupTempRoots());

describe("validateFolderPath", () => {
  it("accepts an existing writable directory inside the allowed root", () => {
    const root = makeTempRoot();
    const target = path.join(root, "官网改版");
    fs.mkdirSync(target);

    const check = validateFolderPath(target, { db: createDatabase(":memory:"), allowedRoots: [root] });

    expect(check.ok).toBe(true);
    expect(check.writable).toBe(true);
    expect(check.insideAllowedRoot).toBe(true);
    expect(check.realPath).toBe(fs.realpathSync(target));
    expect(check.errors).toEqual([]);
  });

  it("rejects a relative path", () => {
    const check = validateFolderPath("Work/demo", {
      db: createDatabase(":memory:"),
      allowedRoots: [makeTempRoot()],
    });

    expect(check.ok).toBe(false);
    expect(check.errors.map((error) => error.code)).toContain("relative_path");
  });

  it("rejects a path that does not exist", () => {
    const root = makeTempRoot();
    const check = validateFolderPath(path.join(root, "missing"), {
      db: createDatabase(":memory:"),
      allowedRoots: [root],
    });

    expect(check.ok).toBe(false);
    expect(check.errors.map((error) => error.code)).toContain("path_not_found");
  });

  it("rejects a file", () => {
    const root = makeTempRoot();
    const file = path.join(root, "notes.txt");
    fs.writeFileSync(file, "hi");

    const check = validateFolderPath(file, {
      db: createDatabase(":memory:"),
      allowedRoots: [root],
    });

    expect(check.ok).toBe(false);
    expect(check.errors.map((error) => error.code)).toContain("not_a_directory");
  });

  it("rejects a directory outside the allowed roots", () => {
    const allowed = makeTempRoot("atoms-allowed-");
    const outside = makeTempRoot("atoms-outside-");

    const check = validateFolderPath(outside, {
      db: createDatabase(":memory:"),
      allowedRoots: [allowed],
    });

    expect(check.ok).toBe(false);
    expect(check.errors.map((error) => error.code)).toContain("outside_allowed_roots");
  });

  it("rejects system directories even when the root is /", () => {
    const check = validateFolderPath("/etc", {
      db: createDatabase(":memory:"),
      allowedRoots: ["/"],
    });

    expect(check.ok).toBe(false);
    expect(check.errors.map((error) => error.code)).toContain("system_directory");
  });
});

describe("createProject", () => {
  it("binds a folder, writes the marker and creates the project index", () => {
    const root = makeTempRoot();
    const folder = path.join(root, "官网改版");
    fs.mkdirSync(folder);
    const db = createDatabase(":memory:");

    const result = createProject(
      db,
      { name: "官网改版", description: "登录页与首页改版", folder_path: folder },
      { allowedRoots: [root] },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.folderStatus).toBe("ok");
    expect(result.project.folderName).toBe("官网改版");

    const marker = JSON.parse(
      fs.readFileSync(path.join(folder, MARKER_FILE), "utf8"),
    ) as { project_id: string; project_name: string; marker_id: string; schema: number };
    expect(marker.project_id).toBe(result.project.id);
    expect(marker.project_name).toBe("官网改版");
    expect(marker.marker_id).toBeTruthy();
    expect(marker.schema).toBe(1);

    expect(fs.existsSync(path.join(folder, "runs"))).toBe(true);
    expect(fs.readFileSync(path.join(folder, "README.md"), "utf8")).toContain("# 官网改版");
  });

  it("rejects a duplicate name regardless of casing and surrounding spaces", () => {
    const root = makeTempRoot();
    const first = path.join(root, "first");
    fs.mkdirSync(first);
    const second = path.join(root, "second");
    fs.mkdirSync(second);
    const db = createDatabase(":memory:");

    createProject(db, { name: "Atoms Demo", folder_path: first }, { allowedRoots: [root] });
    const duplicate = createProject(
      db,
      { name: "  atoms demo ", folder_path: second },
      { allowedRoots: [root] },
    );

    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) return;
    expect(duplicate.errors[0].code).toBe("duplicate_name");
  });

  it("rejects binding the same folder twice", () => {
    const root = makeTempRoot();
    const folder = path.join(root, "shared");
    fs.mkdirSync(folder);
    const db = createDatabase(":memory:");

    createProject(db, { name: "项目一", folder_path: folder }, { allowedRoots: [root] });
    const second = createProject(
      db,
      { name: "项目二", folder_path: folder },
      { allowedRoots: [root] },
    );

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.errors.map((error) => error.code)).toContain("already_bound");
  });

  it("rejects a folder owned by another project marker", () => {
    const root = makeTempRoot();
    const folder = path.join(root, "marked");
    fs.mkdirSync(folder);
    writeMarker(folder, {
      schema: 1,
      project_id: "prj_other",
      project_name: "别的项目",
      marker_id: "marker-other",
      created_at: new Date().toISOString(),
    });
    const db = createDatabase(":memory:");

    const result = createProject(
      db,
      { name: "新项目", folder_path: folder },
      { allowedRoots: [root] },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((error) => error.code)).toContain("marker_conflict");
  });

  it("requires a folder", () => {
    const db = createDatabase(":memory:");
    const result = createProject(db, { name: "无文件夹" }, { allowedRoots: [makeTempRoot()] });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0].code).toBe("folder_required");
  });

  it("counts tasks per project in the sidebar list", () => {
    const root = makeTempRoot();
    const folder = path.join(root, "counted");
    fs.mkdirSync(folder);
    const db = createDatabase(":memory:");
    const created = createProject(
      db,
      { name: "计数项目", folder_path: folder },
      { allowedRoots: [root] },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    createConversation(db, { project_id: created.project.id });
    createConversation(db, { project_id: created.project.id });
    createConversation(db, {});

    const projects = listProjects(db, { allowedRoots: [root] });
    expect(projects).toHaveLength(1);
    expect(projects[0].taskCount).toBe(2);
  });
});

describe("verifyProjectFolder", () => {
  it("reports missing after the folder is removed", () => {
    const root = makeTempRoot();
    const folder = path.join(root, "gone");
    fs.mkdirSync(folder);
    const db = createDatabase(":memory:");
    const created = createProject(
      db,
      { name: "会被删除", folder_path: folder },
      { allowedRoots: [root] },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    fs.rmSync(folder, { recursive: true, force: true });

    expect(verifyProject(db, created.project.id, [root])).toBe("missing");
  });

  it("reports replaced when the marker no longer matches", () => {
    const root = makeTempRoot();
    const folder = path.join(root, "swapped");
    fs.mkdirSync(folder);
    const db = createDatabase(":memory:");
    const created = createProject(
      db,
      { name: "被替换", folder_path: folder },
      { allowedRoots: [root] },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    writeMarker(folder, {
      schema: 1,
      project_id: created.project.id,
      project_name: "被替换",
      marker_id: "different-marker",
      created_at: new Date().toISOString(),
    });

    expect(verifyProject(db, created.project.id, [root])).toBe("replaced");
  });
});
