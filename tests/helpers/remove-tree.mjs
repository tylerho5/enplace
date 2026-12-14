// Removes test run temp folders. temp-root.ts starts it detached, so a run exits without waiting on it.
//
//   node remove-tree.mjs <dir>...
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

const tryRemove = (dir) => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    return true;
  } catch {
    return false;
  }
};

for (const dir of process.argv.slice(2)) {
  if (tryRemove(dir)) continue;
  // enplace locks pinned source trees read-only (src/sources/cache.ts); give write access back first.
  const [cmd, args] = process.platform === "win32" ? ["icacls", [dir, "/reset", "/T", "/C", "/Q"]] : ["chmod", ["-R", "u+w", dir]];
  spawnSync(cmd, args, { stdio: "ignore" });
  tryRemove(dir);
}
