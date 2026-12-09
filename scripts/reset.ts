/** Dev-only reset (plan §18): removes local app data, never project folders. */
import fs from "node:fs";
import path from "node:path";
import { defaultDbPath } from "../lib/db";

const dbPath = defaultDbPath();
for (const suffix of ["", "-wal", "-shm"]) {
  fs.rmSync(`${dbPath}${suffix}`, { force: true });
}
console.log(`removed local database: ${dbPath}`);
console.log("project folders under demo-workspace/ were not touched.");
