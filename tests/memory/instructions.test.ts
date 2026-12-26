import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../../src/exec.js";
import { NAME } from "../../src/name.js";
import { loadMemoryState } from "../../src/memory/state.js";
import { resetProjectCache } from "../../src/memory/strategies.js";
import { memorySync, type MemorySyncDeps } from "../../src/memory/sync.js";
import { git, tempDir } from "../helpers/git.js";
import { gitBin } from "../../src/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"];
let saved: Record<string, string | undefined>;
let root: string;

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const tomlStr = (s: string) => JSON.stringify(s.replace(/\\/g, "/"));
const g = (cwd: string, ...args: string[]) =>
  execFileSync(gitBin(), args, { cwd, encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

function bareRepo(name: string, toml: string): string {
  const bare = join(root, `${name}.git`);
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, `${name}-seed`);
  git(root, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-B", "main");
  writeFileSync(join(seed, "memory.toml"), toml);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");
  return bare;
}

interface Dev {
  name: string;
  home: string;
  clone: string;
  claudeMd: string;
  sync: (extra?: Partial<MemorySyncDeps>) => ReturnType<typeof memorySync>;
}

const noopRunner: Runner = async () => ({ status: 1, stdout: "", stderr: "" });

function device(name: string, bare: string): Dev {
  const home = join(root, `home-${name}`);
  const clone = join(home, "memory");
  const claudeDir = join(home, ".claude");
  mkdirSync(join(claudeDir, "projects"), { recursive: true });
  git(root, "clone", "-q", bare, clone);
  put(
    join(home, ".config", NAME, "device.toml"),
    `device = ${JSON.stringify(name)}\nrepo = ${JSON.stringify(join(home, "skills"))}\nmemory_repo = ${JSON.stringify(clone)}\n`,
  );
  const vars = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") };
  const env = { ...process.env, ...vars, CLAUDE_CONFIG_DIR: claudeDir };
  return {
    name,
    home,
    clone,
    claudeMd: join(claudeDir, "CLAUDE.md"),
    sync: (extra = {}) => {
      Object.assign(process.env, vars);
      resetProjectCache();
      return memorySync({ env, run: noopRunner, ...extra });
    },
  };
}

function pair(extraToml = "") {
  const bare = join(root, "central.git");
  bareRepo(
    "central",
    `central = ${tomlStr(`remote:${bare}`)}\n[devices.mac]\n[devices.win]\n[exclude]\npaths = ["!%TEMP%/**", "!/tmp/**", "!/private/tmp/**"]\n${extraToml}`,
  );
  return { bare, mac: device("mac", bare), win: device("win", bare) };
}

const codes = (r: { needsYou: { reason_code: string }[] }) => r.needsYou.map((n) => n.reason_code);

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("instruction file sync (first-principles invariants)", { timeout: 30_000 }, () => {
  it("non-overlapping edits merge cleanly via 3-way merge even when copyOut skipped the local edit first", async () => {
    const { mac, win } = pair();
    const base = "line 1\nline 2\nline 3\nline 4\nline 5\n";
    put(mac.claudeMd, base);
    expect((await mac.sync()).needsYou).toEqual([]);
    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(win.claudeMd)).toBe(base);

    // Windows edits line 1 and pushes.
    put(win.claudeMd, "WIN 1\nline 2\nline 3\nline 4\nline 5\n");
    expect((await win.sync()).needsYou).toEqual([]);

    // Pull into Mac's clone while Mac edits line 5 (as after a pass where copyOut skipped Mac's mid-sync edit).
    put(mac.claudeMd, "line 1\nline 2\nline 3\nline 4\nMAC 5\n");
    g(mac.clone, "fetch", "-q", "origin");
    g(mac.clone, "merge", "--ff-only", "-q", "origin/main");

    const rMac = await mac.sync();
    expect(rMac.needsYou).toEqual([]);
    expect(existsSync(join(mac.clone, ".conflicts"))).toBe(false);
    const want = "WIN 1\nline 2\nline 3\nline 4\nMAC 5\n";
    expect(read(mac.claudeMd)).toBe(want);

    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(win.claudeMd)).toBe(want);
  });

  it("converges after copyOut skips a mid-sync edit and the user undoes back to base", async () => {
    const { mac, win } = pair();
    put(mac.claudeMd, "v0\n");
    await mac.sync();
    await win.sync();

    put(win.claudeMd, "v1 from win\n");
    await win.sync();

    // Simulate Mac pulling v1 into its clone while copyOut skips because user edited to v2, then user undoes back to v0.
    // On a pass where Mac's file already matches base (v0) and copiedHead already equals HEAD, level-triggered copyOut still writes v1.
    g(mac.clone, "fetch", "-q", "origin");
    g(mac.clone, "merge", "--ff-only", "-q", "origin/main");
    const head = g(mac.clone, "rev-parse", "HEAD");
    const stateFile = join(mac.home, ".config", NAME, "memory.json");
    const st = loadMemoryState(stateFile);
    st.copiedHead["user-instructions"] = head;
    writeFileSync(stateFile, JSON.stringify({ version: 1, ...st }));

    expect((await mac.sync()).needsYou).toEqual([]);
    expect(read(mac.claudeMd)).toBe("v1 from win\n");
  });

  it("offline edit from earlier in the day does not overwrite a newer edit from the other machine, and surfaces instruction_conflict", async () => {
    const { mac, win } = pair();
    const t0 = Date.parse("2026-11-26T09:00:00Z");
    put(mac.claudeMd, "shared rule\n");
    utimesSync(mac.claudeMd, new Date(t0), new Date(t0));
    await mac.sync({ now: () => new Date(t0) });
    await win.sync({ now: () => new Date(t0) });

    // Mac edits at 10:00 AM while offline.
    const tMacEdit = Date.parse("2026-11-26T10:00:00Z");
    put(mac.claudeMd, "older mac edit\n");
    utimesSync(mac.claudeMd, new Date(tMacEdit), new Date(tMacEdit));

    // Windows edits at 2:00 PM and syncs at 2:00 PM.
    const tWinEdit = Date.parse("2026-11-26T14:00:00Z");
    put(win.claudeMd, "newer win edit\n");
    utimesSync(win.claudeMd, new Date(tWinEdit), new Date(tWinEdit));
    expect((await win.sync({ now: () => new Date(tWinEdit) })).needsYou).toEqual([]);

    // Mac comes online at 5:00 PM and syncs. Its 10:00 AM edit must lose to Windows's 2:00 PM edit.
    const tMacSync = Date.parse("2026-11-26T17:00:00Z");
    const rMac = await mac.sync({ now: () => new Date(tMacSync) });
    expect(codes(rMac)).toContain("instruction_conflict");
    expect(read(mac.claudeMd)).toBe("newer win edit\n");

    const conflictsDir = join(mac.clone, ".conflicts", "user-instructions", "claude");
    const files = readdirSync(conflictsDir);
    expect(files).toHaveLength(1);
    expect(read(join(conflictsDir, files[0]!))).toBe("older mac edit\n");

    await win.sync({ now: () => new Date(tMacSync + 1000) });
    expect(read(win.claudeMd)).toBe("newer win edit\n");
  });

  it("deletes a user instruction file everywhere, but writes it back when its agent folder was replaced", async () => {
    const { mac, win } = pair();
    put(mac.claudeMd, "important global rules\n");
    await mac.sync();
    await win.sync();
    expect(read(win.claudeMd)).toBe("important global rules\n");

    const claudeDir = dirname(mac.claudeMd);
    const keep = readdirSync(claudeDir).filter((n) => n !== "CLAUDE.md");
    rmSync(claudeDir, { recursive: true });
    mkdirSync(claudeDir);
    for (const n of keep) mkdirSync(join(claudeDir, n));
    expect((await mac.sync()).needsYou).toEqual([]);
    expect(read(mac.claudeMd)).toBe("important global rules\n");

    rmSync(mac.claudeMd);
    expect((await mac.sync()).needsYou).toEqual([]);
    expect(read(mac.claudeMd)).toBeNull();
    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(win.claudeMd)).toBeNull();
  });

  it("syncs project instructions into recorded checkouts (without search_roots) and across linked worktrees", async () => {
    const { mac, win } = pair();
    const KEY = "github.com/o/demo";

    function initCheckout(d: Dev, folderName: string) {
      const main = join(d.home, "repos", folderName);
      mkdirSync(main, { recursive: true });
      git(main, "init", "-q", "-b", "main");
      git(main, "commit", "-q", "--allow-empty", "-m", "init");
      git(main, "remote", "add", "origin", `https://${KEY}.git`);
      const wt = join(d.home, "worktrees", `${folderName}-wt`);
      git(main, "worktree", "add", "-q", "-b", "feat", wt);
      // Record the checkout in owned.json as session hooks do, with search_roots left empty.
      put(join(d.home, ".config", NAME, "owned.json"), JSON.stringify({ keys: { [`seen:${KEY}`]: JSON.stringify({ path: main }) } }));
      return { main, wt };
    }

    const macRepo = initCheckout(mac, "demo");
    const winRepo = initCheckout(win, "demo");

    put(join(macRepo.main, "CLAUDE.local.md"), "local note\n");
    expect((await mac.sync()).needsYou).toEqual([]);
    // Linked worktree on Mac receives it in the same pass.
    expect(read(join(macRepo.wt, "CLAUDE.local.md"))).toBe("local note\n");

    // Windows (with empty search_roots) receives it in both main checkout and linked worktree.
    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(join(winRepo.main, "CLAUDE.local.md"))).toBe("local note\n");
    expect(read(join(winRepo.wt, "CLAUDE.local.md"))).toBe("local note\n");

    // A new worktree added later on Windows also receives it on the next sync (after checkout cache TTL).
    const wt2 = join(win.home, "worktrees", "demo-wt2");
    git(winRepo.main, "worktree", "add", "-q", "-b", "feat2", wt2);
    const later = new Date(Date.now() + 10 * 60_000);
    expect((await win.sync({ now: () => later })).needsYou).toEqual([]);
    expect(read(join(wt2, "CLAUDE.local.md"))).toBe("local note\n");
  });

  it("converges after a copyIn conflict (clone wins) whose copyOut fails transiently and leaves manifest at the losing hash", async () => {
    const { mac, win } = pair();
    const t0 = Date.parse("2026-11-26T09:00:00Z");
    const tOld = Date.parse("2026-11-26T10:00:00Z");
    const tNew = Date.parse("2026-11-26T14:00:00Z");
    put(mac.claudeMd, "base\n");
    utimesSync(mac.claudeMd, new Date(t0), new Date(t0));
    await mac.sync({ now: () => new Date(t0) });
    await win.sync({ now: () => new Date(t0) });

    // Windows pushes a newer edit (v1).
    put(win.claudeMd, "win newer\n");
    utimesSync(win.claudeMd, new Date(tNew), new Date(tNew));
    await win.sync({ now: () => new Date(tNew) });

    // Mac has an older overlapping local edit (v2) while its clone already pulled v1 (H1) and copiedHead = H1.
    g(mac.clone, "fetch", "-q", "origin");
    g(mac.clone, "merge", "--ff-only", "-q", "origin/main");
    const h1 = g(mac.clone, "rev-parse", "HEAD");
    const stateFile = join(mac.home, ".config", NAME, "memory.json");
    const st = loadMemoryState(stateFile);
    st.copiedHead["user-instructions"] = h1;
    writeFileSync(stateFile, JSON.stringify({ version: 1, ...st }));

    put(mac.claudeMd, "mac older\n");
    utimesSync(mac.claudeMd, new Date(tOld), new Date(tOld));

    // Simulate a copyOut write failure on Pass 2 by locking the file out after copyIn?
    // Instead, verify directly that even when manifest is left at the losing hash and HEAD only committed .conflicts/,
    // the next pass still writes the winning clone version to disk.
    const r2 = await mac.sync({ now: () => new Date(tNew + 60_000) });
    expect(codes(r2)).toContain("instruction_conflict");
    expect(read(mac.claudeMd)).toBe("win newer\n");

    // Simulate the transient copyOut failure state explicitly: disk still has "mac older\n",
    // manifest matches "mac older\n", and copiedHead is already at HEAD (which only added .conflicts/).
    put(mac.claudeMd, "mac older\n");
    const stAfter = loadMemoryState(stateFile);
    const { createHash } = await import("node:crypto");
    stAfter.manifest[mac.claudeMd] = createHash("sha256").update("mac older\n").digest("hex");
    stAfter.copiedHead["user-instructions"] = g(mac.clone, "rev-parse", "HEAD");
    writeFileSync(stateFile, JSON.stringify({ version: 1, ...stAfter }));

    // Pass 3 must still detect native !== clone and converge disk to "win newer\n".
    expect((await mac.sync({ now: () => new Date(tNew + 120_000) })).needsYou).toEqual([]);
    expect(read(mac.claudeMd)).toBe("win newer\n");
  });

  it("merges non-overlapping edits made in two linked worktrees on the same device without filing a conflict", async () => {
    const { mac } = pair();
    const KEY = "github.com/o/multiwt";
    const main = join(mac.home, "repos", "multiwt");
    mkdirSync(main, { recursive: true });
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    git(main, "remote", "add", "origin", `https://${KEY}.git`);
    const wt = join(mac.home, "worktrees", "multiwt-wt");
    git(main, "worktree", "add", "-q", "-b", "feat", wt);
    put(join(mac.home, ".config", NAME, "owned.json"), JSON.stringify({ keys: { [`seen:${KEY}`]: JSON.stringify({ path: main }) } }));

    const base = "top\nmid1\nmid2\nmid3\nbottom\n";
    put(join(main, "CLAUDE.local.md"), base);
    expect((await mac.sync()).needsYou).toEqual([]);
    expect(read(join(wt, "CLAUDE.local.md"))).toBe(base);

    put(join(main, "CLAUDE.local.md"), "TOP\nmid1\nmid2\nmid3\nbottom\n");
    put(join(wt, "CLAUDE.local.md"), "top\nmid1\nmid2\nmid3\nBOTTOM\n");
    expect((await mac.sync()).needsYou).toEqual([]);
    expect(existsSync(join(mac.clone, ".conflicts"))).toBe(false);
    const want = "TOP\nmid1\nmid2\nmid3\nBOTTOM\n";
    expect(read(join(main, "CLAUDE.local.md"))).toBe(want);
    expect(read(join(wt, "CLAUDE.local.md"))).toBe(want);
  });

  it("restores a project instruction file deleted from one linked worktree instead of deleting it everywhere", async () => {
    const { mac, win } = pair();
    const KEY = "github.com/o/cleaned";
    const setup = (d: Dev) => {
      const main = join(d.home, "repos", "cleaned");
      mkdirSync(main, { recursive: true });
      git(main, "init", "-q", "-b", "main");
      git(main, "commit", "-q", "--allow-empty", "-m", "init");
      git(main, "remote", "add", "origin", `https://${KEY}.git`);
      const wt = join(d.home, "worktrees", "cleaned-wt");
      git(main, "worktree", "add", "-q", "-b", "feat", wt);
      put(join(d.home, ".config", NAME, "owned.json"), JSON.stringify({ keys: { [`seen:${KEY}`]: JSON.stringify({ path: main }) } }));
      return { main, wt };
    };
    const m = setup(mac);
    const w = setup(win);
    put(join(m.main, "CLAUDE.local.md"), "keep me\n");
    await mac.sync();
    await win.sync();
    expect(read(join(w.wt, "CLAUDE.local.md"))).toBe("keep me\n");

    // A `git clean -fdx` in a throwaway worktree removes the excluded file there only.
    rmSync(join(m.wt, "CLAUDE.local.md"));
    const r = await mac.sync();
    expect(codes(r)).toEqual(["instruction_file_emptied"]);
    expect(read(join(m.wt, "CLAUDE.local.md"))).toBe("keep me\n");
    expect(read(join(m.main, "CLAUDE.local.md"))).toBe("keep me\n");

    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(join(w.main, "CLAUDE.local.md"))).toBe("keep me\n");
    expect(read(join(w.wt, "CLAUDE.local.md"))).toBe("keep me\n");

    // Removing it from every holder on the device is still a deliberate deletion.
    rmSync(join(m.main, "CLAUDE.local.md"));
    rmSync(join(m.wt, "CLAUDE.local.md"));
    expect((await mac.sync()).needsYou).toEqual([]);
    await win.sync();
    expect(read(join(w.main, "CLAUDE.local.md"))).toBeNull();
    expect(read(join(w.wt, "CLAUDE.local.md"))).toBeNull();
  });

  it("syncs user-registered proprietary instruction files from memory.toml [instructions.<id>]", async () => {
    const customToml = `
[instructions.acme]
user = { dir = "{env:ACME_DIR|~/.acme}", files = ["ACME.md"] }
project = [".acmerules", ".acme/local.md"]
`;
    const { mac, win } = pair(customToml);
    const KEY = "github.com/o/custom-proj";
    const setupCheckout = (d: Dev) => {
      const repo = join(d.home, "repos", "custom");
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q", "-b", "main");
      git(repo, "commit", "-q", "--allow-empty", "-m", "init");
      git(repo, "remote", "add", "origin", `https://${KEY}.git`);
      put(join(d.home, ".config", NAME, "owned.json"), JSON.stringify({ keys: { [`seen:${KEY}`]: JSON.stringify({ path: repo }) } }));
      return repo;
    };

    const macRepo = setupCheckout(mac);
    const winRepo = setupCheckout(win);
    mkdirSync(join(mac.home, ".acme"), { recursive: true });
    mkdirSync(join(win.home, ".acme"), { recursive: true });
    put(join(mac.home, ".acme", "ACME.md"), "global acme rules\n");
    put(join(macRepo, ".acmerules"), "repo rules\n");
    put(join(macRepo, ".acme", "local.md"), "nested repo rules\n");

    expect((await mac.sync()).needsYou).toEqual([]);
    expect((await win.sync()).needsYou).toEqual([]);

    expect(read(join(win.home, ".acme", "ACME.md"))).toBe("global acme rules\n");
    expect(read(join(winRepo, ".acmerules"))).toBe("repo rules\n");
    expect(read(join(winRepo, ".acme", "local.md"))).toBe("nested repo rules\n");
    expect(read(join(winRepo, ".git", "info", "exclude"))).toContain("/.acmerules");
    expect(read(join(winRepo, ".git", "info", "exclude"))).toContain("/.acme/local.md");
  });

  it("syncs proprietary instruction files registered on [agents.<id>.instructions] in enplace.toml and honors memory.toml disable", async () => {
    const { mac, win } = pair();
    const policyToml = `
[agents.windsurf]
extends = "generic"
instructions = { user = { dir = "{home}/.windsurf", files = ["WINDSURF.md"] }, project = [".windsurfrules"] }
`;
    put(join(mac.home, "skills", "enplace.toml"), policyToml);
    put(join(win.home, "skills", "enplace.toml"), policyToml);
    mkdirSync(join(mac.home, ".windsurf"), { recursive: true });
    mkdirSync(join(win.home, ".windsurf"), { recursive: true });
    put(join(mac.home, ".windsurf", "WINDSURF.md"), "windsurf global\n");

    expect((await mac.sync()).needsYou).toEqual([]);
    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(join(win.home, ".windsurf", "WINDSURF.md"))).toBe("windsurf global\n");

    // Turning windsurf off in memory.toml stops syncing its file even though enplace.toml still defines it.
    for (const d of [mac, win]) {
      writeFileSync(join(d.clone, "memory.toml"), `${read(join(d.clone, "memory.toml"))}\n[instructions.windsurf]\nenabled = false\n`);
    }
    put(join(mac.home, ".windsurf", "WINDSURF.md"), "local only after disable\n");
    expect((await mac.sync()).needsYou).toEqual([]);
    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(join(win.home, ".windsurf", "WINDSURF.md"))).toBe("windsurf global\n");
  });
});
