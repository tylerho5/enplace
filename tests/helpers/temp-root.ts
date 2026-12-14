import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Every temp path a run makes, the code under test's included, lives under one folder per run, so
// the run removes it when it ends and the next run removes what a killed run left behind.
const PREFIX = "enplace-test-run-";
const DAY = 24 * 3600_000;
const REMOVER = fileURLToPath(new URL("./remove-tree.mjs", import.meta.url));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

// A full run leaves tens of thousands of files; a detached process deletes them so the run need not wait.
const removeLater = (dirs: string[]) => {
  if (dirs.length) spawn(process.execPath, [REMOVER, ...dirs], { detached: true, stdio: "ignore", windowsHide: true }).unref();
};

export function startRun(tmp = tmpdir()): { root: string; end: () => void } {
  const stale: string[] = [];
  for (const name of readdirSync(tmp)) {
    const owner = name.startsWith(PREFIX) ? Number(name.slice(PREFIX.length).split("-")[0]) : 0;
    if (!owner) continue;
    const dir = join(tmp, name);
    // The OS reuses pids, so a folder no run has touched in a day is stale whoever holds its pid now.
    if (!alive(owner) || Date.now() - statSync(dir).mtimeMs > DAY) stale.push(dir);
  }
  removeLater(stale);
  // The owner's pid is in the name, so no other run can see the folder before it knows who owns it.
  const root = mkdtempSync(join(tmp, `${PREFIX}${process.pid}-`));
  return { root, end: () => removeLater([root]) };
}

// Workers inherit these, so tmpdir() in every test and in the code under test points into the run's folder.
// It is removed only when the run ends: a timed-out test keeps running until its worker exits.
export default function setup() {
  const run = startRun();
  Object.assign(process.env, { TMP: run.root, TEMP: run.root, TMPDIR: run.root });
  return run.end;
}
