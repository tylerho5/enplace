// A separate process that takes the sync lock, so a test can interleave with a real owner. It imports
// the built CLI code (test globalSetup builds dist/) and patches only calls on sync.lock: the patches
// widen a window the algorithm already has instead of changing what it does.
//
//   node hold-lock.mjs <dir> hold <holdingFile> <goFile>
//     enters the protected section, reports it, waits for go, then returns "held"
//   node hold-lock.mjs <dir> barrier <readyFile> <goFile>
//     returns at once; its release reports just after reading the lock it owns, waits for go,
//     then deletes (or releases) with the body that read returned
//   node hold-lock.mjs <dir> claim <readyFile> <goFile>
//     tries to take the lock that is there; reports just after reading it, then waits for go
//   barrier and claim also take <pauseAt> <carriedFile> <finishedFile>: once the process has renamed
//     sync.lock aside it reports carried and waits for finished, either right after that rename
//     (pauseAt "moved") or just before its next write of sync.lock (pauseAt "write")
//   node hold-lock.mjs <dir> vanish
//     tries to take a lock whose first read reports ENOENT, the way a contender sees it just after
//     the file was released and re-created; prints {result, renamed} on stdout, where renamed says
//     whether the attempt carried sync.lock aside
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [dir, mode, signal, go, pauseAt, carried, finished] = process.argv.slice(2);
const TIMEOUT_MS = 10_000;

const waitFor = (file) => {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${file}`);
  }
};

const realReadFile = fs.readFileSync;
const realRename = fs.renameSync;
const realWriteFile = fs.writeFileSync;
let armed = mode === "barrier" || mode === "claim";
let vanish = mode === "vanish";
let renamed = false;
let paused = false;
const pause = (at) => {
  if (!renamed || paused || at !== pauseAt) return;
  paused = true;
  realWriteFile(carried, "carried");
  waitFor(finished);
};
fs.renameSync = (from, to) => {
  const out = realRename(from, to);
  if (String(from).endsWith("sync.lock")) {
    renamed = true;
    pause("moved");
  }
  return out;
};
fs.writeFileSync = (path, ...rest) => {
  if (String(path).endsWith("sync.lock")) pause("write");
  return realWriteFile(path, ...rest);
};
fs.readFileSync = (path, ...rest) => {
  if (vanish && typeof path === "string" && path.endsWith("sync.lock")) {
    // reported as gone: the holder released it and a newer owner has already re-created it
    vanish = false;
    throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
  }
  const out = realReadFile(path, ...rest);
  if (armed && typeof path === "string" && path.endsWith("sync.lock")) {
    armed = false;
    fs.writeFileSync(signal, "ready");
    waitFor(go);
  }
  return out;
};
syncBuiltinESMExports();

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "repo.js");
const { withLock } = await import(pathToFileURL(dist).href);

const section =
  mode === "hold"
    ? () => {
        fs.writeFileSync(signal, "holding");
        waitFor(go);
        return "held";
      }
    : () => (mode === "claim" ? "entered" : "released");

if (mode === "vanish") {
  const result = await withLock(() => "took it", { dir, staleMs: 0 });
  process.stdout.write(JSON.stringify({ result, renamed }));
} else {
  process.stdout.write(String(await withLock(section, { dir })));
}
