import { describe, expect, it } from "vitest";
import { parseFileBlocks } from "@/lib/file-blocks";

const fence = "```";

describe("parseFileBlocks", () => {
  it("extracts only code fences that declare a file path", () => {
    const markdown = [
      "# 实现说明",
      "",
      `${fence}python file=src/crawl.py`,
      "print('hello')",
      fence,
      "",
      `${fence}bash`,
      "npm test",
      fence,
      "",
      `${fence}text file="docs/说明.md"`,
      "# 说明",
      fence,
    ].join("\n");

    expect(parseFileBlocks(markdown)).toEqual({
      blocks: [
        { path: "src/crawl.py", content: "print('hello')" },
        { path: "docs/说明.md", content: "# 说明" },
      ],
      errors: [],
    });
  });

  it("keeps inner fences when the outer fence is longer", () => {
    const longFence = "````";
    const markdown = [
      `${longFence}markdown file=README.md`,
      "# 项目",
      "",
      `${fence}bash`,
      "python selftest.py",
      fence,
      longFence,
    ].join("\n");

    expect(parseFileBlocks(markdown).blocks).toEqual([
      {
        path: "README.md",
        content: ["# 项目", "", `${fence}bash`, "python selftest.py", fence].join("\n"),
      },
    ]);
  });

  it("lets the last block for a path win and ignores unclosed non-file fences", () => {
    const markdown = [
      `${fence}python file=a.py`,
      "first",
      fence,
      `${fence}python file=a.py`,
      "second",
      fence,
      `${fence}text`,
      "never closed",
    ].join("\n");

    expect(parseFileBlocks(markdown)).toEqual({
      blocks: [{ path: "a.py", content: "second" }],
      errors: [],
    });
  });

  it("fails explicitly on an unclosed file fence instead of swallowing the rest", () => {
    const markdown = [
      `${fence}python file=src/crawl.py`,
      "print('partial')",
      "",
      "后续说明不能当成文件内容。",
    ].join("\n");

    const parsed = parseFileBlocks(markdown);
    expect(parsed.blocks).toEqual([]);
    expect(parsed.errors).toEqual([
      {
        code: "unclosed_file_block",
        message: "文件块未闭合：src/crawl.py",
        path: "src/crawl.py",
      },
    ]);
  });

  it("rejects .git and the platform marker in any letter case", () => {
    const markdown = [
      `${fence}text file=.git/config`,
      "[core]",
      fence,
      `${fence}text file=src/.GIT/hooks/pre-commit`,
      "hook",
      fence,
      `${fence}text file=.Atoms-Project.JSON`,
      "{}",
      fence,
    ].join("\n");

    const parsed = parseFileBlocks(markdown);
    expect(parsed.blocks).toEqual([]);
    expect(parsed.errors.map((error) => [error.code, error.path])).toEqual([
      ["reserved_path", ".git/config"],
      ["reserved_path", "src/.GIT/hooks/pre-commit"],
      ["reserved_path", ".Atoms-Project.JSON"],
    ]);
  });

  it("rejects absolute paths, traversal and Windows separators", () => {
    const markdown = [
      `${fence}text file=/etc/passwd`,
      "x",
      fence,
      `${fence}text file=../escape.py`,
      "x",
      fence,
      `${fence}text file=C:\\Windows\\evil.dll`,
      "x",
      fence,
    ].join("\n");

    const parsed = parseFileBlocks(markdown);
    expect(parsed.blocks).toEqual([]);
    expect(parsed.errors.every((error) => error.code === "invalid_path")).toBe(true);
    expect(parsed.errors.map((error) => error.path)).toEqual([
      "/etc/passwd",
      "../escape.py",
      "C:\\Windows\\evil.dll",
    ]);
  });
  it("accepts dotfiles that are not platform-owned", () => {
    const markdown = [`${fence}text file=.gitkeep`, "", fence].join("\n");
    expect(parseFileBlocks(markdown).blocks).toEqual([{ path: ".gitkeep", content: "" }]);
  });

  it("preserves directory, file name, extension and case exactly", () => {
    const markdown = [
      `${fence}ts file=src/App.TS`,
      "export {};",
      fence,
      `${fence}json file=config/Data.JSON`,
      "{}",
      fence,
      `${fence}markdown file=docs/README.md`,
      "# docs",
      fence,
      `${fence}text file=Makefile`,
      "all:",
      fence,
    ].join("\n");

    expect(parseFileBlocks(markdown)).toEqual({
      blocks: [
        { path: "src/App.TS", content: "export {};" },
        { path: "config/Data.JSON", content: "{}" },
        { path: "docs/README.md", content: "# docs" },
        { path: "Makefile", content: "all:" },
      ],
      errors: [],
    });
  });

  it("rejects paths with leading or trailing whitespace instead of silently trimming", () => {
    const markdown = [`${fence}text file=" src/app.ts "`, "x", fence].join("\n");
    const parsed = parseFileBlocks(markdown);
    expect(parsed.blocks).toEqual([]);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0].code).toBe("invalid_path");
    expect(parsed.errors[0].message).toContain("首尾不能有空白");
  });

  it("rejects paths that differ only by case as an ambiguous conflict", () => {
    const markdown = [
      `${fence}ts file=src/App.ts`,
      "a",
      fence,
      `${fence}ts file=src/app.ts`,
      "b",
      fence,
    ].join("\n");

    const parsed = parseFileBlocks(markdown);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0].code).toBe("path_conflict");
    expect(parsed.errors[0].message).toContain("仅大小写不同");
  });
});
