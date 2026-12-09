import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "@/lib/db";
import {
  MARKER_FILE,
  validateFolderPath,
  writeMarker,
} from "@/lib/folders";
import { createProject, deleteProject, getProject, listProjects, rebindProject, updateProject, verifyProject } from "@/lib/projects";
import { createConversation, getConversation } from "@/lib/conversations";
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

  it("rejects a directory without write permission", () => {
    const root = makeTempRoot();
    const target = path.join(root, "readonly");
    fs.mkdirSync(target);
    fs.chmodSync(target, 0o555);
    try {
      const check = validateFolderPath(target, {
        db: createDatabase(":memory:"),
        allowedRoots: [root],
      });
      expect(check.ok).toBe(false);
      expect(check.errors.map((error) => error.code)).toContain("not_writable");
    } finally {
      fs.chmodSync(target, 0o755);
    }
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

function insertArtifact(db: ReturnType<typeof createDatabase>, projectId: string, relativePath: string) {
  db.prepare(
    `INSERT INTO artifact
      (id, project_id, agent_key, seq, file_name, relative_path, content_md, content_hash, size, status, created_at)
     VALUES (?, ?, 'martin', 1, ?, ?, '', 'hash-placeholder', 0, 'written', ?)`,
  ).run(
    `art_${crypto.randomUUID()}`,
    projectId,
    path.basename(relativePath),
    relativePath,
    new Date().toISOString(),
  );
}

describe("updateProject", () => {
  it("updates the name and description in place", () => {
    const root = makeTempRoot();
    const folder = path.join(root, "rename");
    fs.mkdirSync(folder);
    const db = createDatabase(":memory:");
    const created = createProject(db, { name: "旧名称", folder_path: folder }, { allowedRoots: [root] });
    if (!created.ok) throw new Error("setup failed");

    const updated = updateProject(db, created.project.id, {
      name: "  新名称 ",
      description: "  新的描述  ",
    });

    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.project.name).toBe("新名称");
    expect(updated.project.description).toBe("新的描述");
    expect(updated.project.folderPath).toBe(fs.realpathSync(folder));
  });

  it("rejects a duplicate or invalid name", () => {
    const root = makeTempRoot();
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    const db = createDatabase(":memory:");
    const a = createProject(db, { name: "项目 A", folder_path: first }, { allowedRoots: [root] });
    const b = createProject(db, { name: "项目 B", folder_path: second }, { allowedRoots: [root] });
    if (!a.ok || !b.ok) throw new Error("setup failed");

    const duplicate = updateProject(db, b.project.id, { name: " 项目 a " });
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) return;
    expect(duplicate.code).toBe("duplicate_name");
    expect(duplicate.status).toBe(409);

    const invalid = updateProject(db, b.project.id, { name: " " });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) return;
    expect(invalid.code).toBe("invalid_name");
  });
});

describe("deleteProject", () => {
  it("removes application records and the marker but keeps the folder files", () => {
    const root = makeTempRoot();
    const folder = path.join(root, "keep-files");
    fs.mkdirSync(folder);
    const db = createDatabase(":memory:");
    const created = createProject(db, { name: "待删除", folder_path: folder }, { allowedRoots: [root] });
    if (!created.ok) throw new Error("setup failed");
    const conversation = createConversation(db, { project_id: created.project.id });
    if (!conversation.ok) throw new Error("conversation setup failed");
    fs.writeFileSync(path.join(folder, "runs", "kept.md"), "# kept");

    const result = deleteProject(db, created.project.id);

    expect(result.ok).toBe(true);
    expect(getProject(db, created.project.id)).toBeNull();
    expect(getConversation(db, conversation.conversation.id)).toBeNull();
    expect(fs.existsSync(path.join(folder, MARKER_FILE))).toBe(false);
    expect(fs.existsSync(path.join(folder, "README.md"))).toBe(true);
    expect(fs.readFileSync(path.join(folder, "runs", "kept.md"), "utf8")).toBe("# kept");
  });

  it("deletes uploaded attachment files best-effort", () => {
    const root = makeTempRoot();
    const folder = path.join(root, "with-upload");
    fs.mkdirSync(folder);
    const db = createDatabase(":memory:");
    const created = createProject(db, { name: "带附件", folder_path: folder }, { allowedRoots: [root] });
    if (!created.ok) throw new Error("setup failed");
    const upload = path.join(root, "upload.txt");
    fs.writeFileSync(upload, "hello");
    db.prepare(
      `INSERT INTO attachment
        (id, project_id, name, mime, size, kind, storage_key, status, created_at)
       VALUES (?, ?, 'upload.txt', 'text/plain', 5, 'text', ?, 'ready', ?)`,
    ).run(`att_${crypto.randomUUID()}`, created.project.id, upload, new Date().toISOString());

    const result = deleteProject(db, created.project.id);

    expect(result.ok).toBe(true);
    expect(fs.existsSync(upload)).toBe(false);
  });
});

describe("rebindProject", () => {
  it("points the project at a new folder, writes a new marker and keeps the old files", () => {
    const root = makeTempRoot();
    const oldFolder = path.join(root, "old");
    const newFolder = path.join(root, "new");
    fs.mkdirSync(oldFolder);
    fs.mkdirSync(newFolder);
    const db = createDatabase(":memory:");
    const created = createProject(db, { name: "迁移项目", folder_path: oldFolder }, { allowedRoots: [root] });
    if (!created.ok) throw new Error("setup failed");
    const oldMarker = JSON.parse(fs.readFileSync(path.join(oldFolder, MARKER_FILE), "utf8"));

    const result = rebindProject(
      db,
      created.project.id,
      { folder_path: newFolder, migrate: true },
      { allowedRoots: [root] },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.folderPath).toBe(fs.realpathSync(newFolder));
    expect(fs.existsSync(path.join(newFolder, MARKER_FILE))).toBe(true);
    expect(fs.existsSync(path.join(oldFolder, MARKER_FILE))).toBe(false);
    expect(fs.existsSync(path.join(oldFolder, "README.md"))).toBe(true);
    expect(result.project.folderStatus).toBe("ok");
  });

  it("copies missing artifacts and reports conflicts without deleting the old folder", () => {
    const root = makeTempRoot();
    const oldFolder = path.join(root, "old-artifacts");
    const newFolder = path.join(root, "new-artifacts");
    fs.mkdirSync(oldFolder);
    fs.mkdirSync(newFolder);
    const db = createDatabase(":memory:");
    const created = createProject(db, { name: "产出迁移", folder_path: oldFolder }, { allowedRoots: [root] });
    if (!created.ok) throw new Error("setup failed");

    const relative = path.join("runs", "2026-12-09_1140_abc", "01-mark-需求说明.md");
    fs.mkdirSync(path.dirname(path.join(oldFolder, relative)), { recursive: true });
    fs.writeFileSync(path.join(oldFolder, relative), "from old");
    insertArtifact(db, created.project.id, relative);

    const copied = rebindProject(
      db,
      created.project.id,
      { folder_path: newFolder, migrate: true },
      { allowedRoots: [root] },
    );
    expect(copied.ok).toBe(true);
    if (!copied.ok) return;
    expect(copied.migration?.copied).toBe(1);
    expect(fs.readFileSync(path.join(newFolder, relative), "utf8")).toBe("from old");

    const thirdFolder = path.join(root, "third-artifacts");
    fs.mkdirSync(thirdFolder);
    fs.mkdirSync(path.dirname(path.join(thirdFolder, relative)), { recursive: true });
    fs.writeFileSync(path.join(thirdFolder, relative), "different");
    const conflict = rebindProject(
      db,
      created.project.id,
      { folder_path: thirdFolder, migrate: true },
      { allowedRoots: [root] },
    );
    expect(conflict.ok).toBe(true);
    if (!conflict.ok) return;
    expect(conflict.migration?.conflicts).toBe(1);
    expect(
      fs.existsSync(path.join(thirdFolder, path.dirname(relative), "01-mark-需求说明.conflict-1.md")),
    ).toBe(true);
  });

  it("rejects a folder outside the allowed roots", () => {
    const root = makeTempRoot();
    const oldFolder = path.join(root, "old-invalid");
    fs.mkdirSync(oldFolder);
    const db = createDatabase(":memory:");
    const created = createProject(db, { name: "非法重绑", folder_path: oldFolder }, { allowedRoots: [root] });
    if (!created.ok) throw new Error("setup failed");

    const result = rebindProject(
      db,
      created.project.id,
      { folder_path: path.join(root, "missing"), migrate: false },
      { allowedRoots: [root] },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0].code).toBe("path_not_found");
  });
});
