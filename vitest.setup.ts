import os from "node:os";
import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// Temp workspace roots used by domain tests live under the OS temp dir.
process.env.ATOMS_ALLOWED_ROOTS = [os.homedir(), os.tmpdir()].join(",");
process.env.ATOMS_EXECUTOR_DISABLED = "1";

afterEach(() => {
  if (typeof document !== "undefined") cleanup();
});
