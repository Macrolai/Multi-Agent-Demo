import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);

export type FolderPickResult =
  | { kind: "picked"; path: string }
  | { kind: "cancelled" }
  | { kind: "unavailable"; message: string };

/** Open the OS directory picker (plan §5.2). Falls back to manual input in the UI. */
export async function pickFolder(): Promise<FolderPickResult> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await run(
        "osascript",
        ["-e", 'POSIX path of (choose folder with prompt "选择项目文件夹")'],
        { timeout: 120_000 },
      );
      const picked = stdout.trim().replace(/\/$/, "");
      return picked ? { kind: "picked", path: picked } : { kind: "cancelled" };
    }
    if (process.platform === "win32") {
      const script = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;",
        "if ($dialog.ShowDialog() -eq 'OK') { Write-Output $dialog.SelectedPath }",
      ].join(" ");
      const { stdout } = await run("powershell", ["-NoProfile", "-Command", script], {
        timeout: 120_000,
      });
      const picked = stdout.trim();
      return picked ? { kind: "picked", path: picked } : { kind: "cancelled" };
    }
    const { stdout } = await run(
      "zenity",
      ["--file-selection", "--directory", "--title=选择项目文件夹"],
      { timeout: 120_000 },
    );
    const picked = stdout.trim();
    return picked ? { kind: "picked", path: picked } : { kind: "cancelled" };
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "");
    if (stderr.includes("User canceled") || stderr.includes("-128")) {
      return { kind: "cancelled" };
    }
    return {
      kind: "unavailable",
      message: "系统目录选择器不可用，请手动输入绝对路径",
    };
  }
}

/** Best-effort "open in file manager" (plan §11.1). */
export async function openFolder(folderPath: string): Promise<boolean> {
  try {
    if (!fs.statSync(folderPath).isDirectory()) return false;
  } catch {
    return false;
  }

  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "explorer"
        : "xdg-open";
  try {
    await run(command, [folderPath], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}
