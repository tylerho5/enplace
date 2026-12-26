import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export default function setup() {
  // One cache directory for the whole run: the first worker to need a fixture shape builds it and
  // every worker after that copies it, instead of each worker paying the build once.
  const fixtures = mkdtempSync(join(tmpdir(), "enplace-fixtures-"));
  process.env.ENPLACE_FIXTURES = fixtures;
  execFileSync("npm", ["run", "build"], { cwd: fileURLToPath(new URL("../..", import.meta.url)), shell: process.platform === "win32" });
  return () => {
    delete process.env.ENPLACE_FIXTURES;
    rmSync(fixtures, { recursive: true, force: true });
  };
}
