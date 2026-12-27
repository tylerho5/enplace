import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LIVE_LOCK_MAX_MS, machineId, STALE_LOCK_MS, withLock, withLockWait } from "../src/repo.js";
import { tempDir } from "./helpers/git.js";

const HOLDER = join(dirname(fileURLToPath(import.meta.url)), "helpers", "hold-lock.mjs");
const WAIT_MS = 10_000;

const waitFor = (file: string) => {
  const deadline = Date.now() + WAIT_MS;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${file}`);
  }
};

const lockBody = (owner: string, { ageMs, pid = process.ppid, machine = machineId() }: { ageMs: number; pid?: number; machine?: string }) =>
  JSON.stringify({ pid, machine, at: Date.now() - ageMs, owner });

// Exits before it returns, so its pid belongs to no running process.
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

const runHolder = (args: string[]) => {
  const child = spawn(process.execPath, [HOLDER, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout!.on("data", (c) => (out += String(c)));
  child.stderr!.on("data", (c) => (err += String(c)));
  const done = new Promise<{ code: number | null; out: string; err: string }>((resolve) =>
    child.on("exit", (code) => resolve({ code, out, err })),
  );
  return { child, done };
};

const stop = (child: ChildProcess) => {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
};

describe("sync lock lease", () => {
  it("does not take over a lock whose owner is still running", async () => {
    const dir = join(tempDir(), "cfg");
    const holding = join(dir, "..", "holding");
    const go = join(dir, "..", "go");
    mkdirSync(dir, { recursive: true });
    const { child, done } = runHolder([dir, "hold", holding, go]);
    try {
      waitFor(holding);
      // The holder has been inside the section for longer than the lease it took it with.
      await new Promise((r) => setTimeout(r, 30));
      expect(await withLock(() => "stole it", { dir, staleMs: 5 })).toBe("busy");
      writeFileSync(go, "go");
      expect(await done).toMatchObject({ code: 0, out: "held" });
    } finally {
      stop(child);
    }
    expect(existsSync(join(dir, "sync.lock"))).toBe(false);
  });

  it("keeps a live owner's lock held after the hostname changes", async () => {
    const dir = join(tempDir(), "cfg");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "sync.lock");
    // the lock names the machine by its id, so a hostname that changed since the write does not matter
    writeFileSync(file, lockBody("live", { ageMs: STALE_LOCK_MS + 60_000 }));
    expect(await withLock(() => "stole it", { dir, staleMs: STALE_LOCK_MS })).toBe("busy");
  });

  it.each([
    ["a crashed owner on this machine, even a fresh lock", { ageMs: 0, pid: deadPid() }],
    ["an owner past the one-hour cap", { ageMs: LIVE_LOCK_MAX_MS + 60_000 }],
    ["an owner on another machine", { ageMs: STALE_LOCK_MS + 60_000, machine: "another-machine" }],
  ])("takes over a lock that %s can no longer renew", async (_label, lock: { ageMs: number; pid?: number; machine?: string }) => {
    const dir = join(tempDir(), "cfg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sync.lock"), lockBody("gone", lock));
    expect(await withLock(() => "ran", { dir, staleMs: STALE_LOCK_MS })).toBe("ran");
  });

  it.each([
    ["stale", STALE_LOCK_MS + 60_000, "ran"],
    ["fresh", 0, "busy"],
  ])("judges a %s unreadable lock by mtime", async (_label, ageMs, expected) => {
    const dir = join(tempDir(), "cfg");
    const file = join(dir, "sync.lock");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "unreadable");
    const at = new Date(Date.now() - ageMs);
    utimesSync(file, at, at);
    chmodSync(file, 0);
    try {
      expect(await withLock(() => "ran", { dir, staleMs: STALE_LOCK_MS })).toBe(expected);
    } finally {
      if (existsSync(file)) chmodSync(file, 0o600);
    }
  });

  it("does not take over a lock it read as gone", async () => {
    const dir = join(tempDir(), "cfg");
    const file = join(dir, "sync.lock");
    mkdirSync(dir, { recursive: true });
    // A live owner's lock, which the contender's read reports as gone, as it is between a release
    // and the next owner's create. The zero lease makes every lock takeable on age alone, so only
    // the absent read keeps this contender out; carrying the file aside is the takeover itself.
    const live = lockBody("owner", { ageMs: 0 });
    writeFileSync(file, live);
    const { child, done } = runHolder([dir, "vanish"]);
    try {
      const { code, out } = await done;
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual({ result: "busy", renamed: false });
    } finally {
      stop(child);
    }
    expect(readFileSync(file, "utf8")).toBe(live);
  });

  it("runs a waiting caller once the holder releases inside the wait, and names the holder once", async () => {
    const dir = join(tempDir(), "cfg");
    const holding = join(dir, "..", "holding");
    const go = join(dir, "..", "go");
    mkdirSync(dir, { recursive: true });
    const { child, done } = runHolder([dir, "hold", holding, go]);
    try {
      waitFor(holding);
      const waits: (number | null)[] = [];
      const ran = withLockWait(() => "ran", { dir, waitMs: WAIT_MS, onWait: (pid) => waits.push(pid) });
      await new Promise((r) => setTimeout(r, 500));
      writeFileSync(go, "go");
      expect(await ran).toBe("ran");
      expect(waits).toEqual([child.pid]);
      expect(await done).toMatchObject({ code: 0, out: "held" });
    } finally {
      stop(child);
    }
  });

  it("reports busy when the holder keeps the lock past the wait", async () => {
    const dir = join(tempDir(), "cfg");
    const holding = join(dir, "..", "holding");
    const go = join(dir, "..", "go");
    mkdirSync(dir, { recursive: true });
    const { child, done } = runHolder([dir, "hold", holding, go]);
    try {
      waitFor(holding);
      expect(await withLockWait(() => "ran", { dir, waitMs: 500 })).toBe("busy");
      writeFileSync(go, "go");
      expect(await done).toMatchObject({ code: 0, out: "held" });
    } finally {
      stop(child);
    }
  });

  it("releases without deleting a newer owner's lock", async () => {
    const dir = join(tempDir(), "cfg");
    const ready = join(dir, "..", "ready");
    const go = join(dir, "..", "go");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "sync.lock");
    const { child, done } = runHolder([dir, "barrier", ready, go]);
    try {
      waitFor(ready);
      // A newer owner took the lock after the old owner read it and before it deleted it.
      const newer = lockBody("newer", { ageMs: 0 });
      writeFileSync(file, newer);
      writeFileSync(go, "go");
      expect(await done).toMatchObject({ code: 0, out: "released" });
    } finally {
      stop(child);
    }
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).owner).toBe("newer");
  });

  // Another process carries a live owner's lock aside, and the owner finishes before it is written back.
  it.each([
    ["a claimer that has yet to re-read it", "claim", "moved", "entered"],
    ["a claimer that has already judged it live", "claim", "write", "busy"],
    ["an older owner's release", "barrier", "moved", "released"],
  ])("frees the lock of an owner that finished while it was carried aside by %s", async (_label, mode, pauseAt, expected) => {
    const dir = join(tempDir(), "cfg");
    const at = (name: string) => join(dir, "..", name);
    const file = join(dir, "sync.lock");
    mkdirSync(dir, { recursive: true });
    if (mode === "claim") writeFileSync(file, lockBody("crashed", { ageMs: 0, pid: deadPid() }));
    let owner = "";
    const { child, done } = runHolder([dir, mode, at("ready"), at("go"), pauseAt, at("carried"), at("finished")]);
    try {
      waitFor(at("ready"));
      if (mode === "barrier") unlinkSync(file);
      owner = await withLock(() => {
        const token = JSON.parse(readFileSync(file, "utf8")).owner as string;
        writeFileSync(at("go"), "go");
        waitFor(at("carried"));
        return token;
      }, { dir });
      expect(owner).not.toBe("busy");
      writeFileSync(at("finished"), "finished");
      expect(await done).toMatchObject({ code: 0, out: expected });
    } finally {
      stop(child);
    }
    expect(await withLock(() => "ran", { dir })).toBe("ran");
    expect(readdirSync(dir).filter((name) => name === "sync.lock" || name.includes(owner))).toEqual([]);
  });

  it("removes release markers too old to matter when it writes one", async () => {
    const dir = join(tempDir(), "cfg");
    mkdirSync(dir, { recursive: true });
    const marker = (owner: string, ageMs: number) => {
      const file = join(dir, `sync.lock.${owner}.done`);
      writeFileSync(file, "");
      const at = new Date(Date.now() - ageMs);
      utimesSync(file, at, at);
    };
    marker("old", LIVE_LOCK_MAX_MS + 60_000);
    marker("recent", LIVE_LOCK_MAX_MS - 60_000);
    let own = "";
    await withLock(() => {
      own = JSON.parse(readFileSync(join(dir, "sync.lock"), "utf8")).owner;
      unlinkSync(join(dir, "sync.lock"));
    }, { dir });
    expect(readdirSync(dir).sort()).toEqual(["sync.lock.recent.done", `sync.lock.${own}.done`].sort());
  });
});
