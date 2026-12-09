import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const roots: string[] = [];

export function makeTempRoot(prefix = "atoms-test-"): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
}

export function cleanupTempRoots(): void {
  while (roots.length > 0) {
    const root = roots.pop()!;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
