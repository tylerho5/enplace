import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { builtinAgents } from "../src/agents/registry.js";
import type { Device } from "../src/device.js";
import { adopt, scanIntake, type IntakeCandidate } from "../src/intake.js";
import { parsePolicy } from "../src/policy/parse.js";
import { loadState, stateFile } from "../src/state.js";
import { git, tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;
const NOW = new Date("2026-11-01T12:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
  lib = join(home, "lib");
  mkdirSync(lib, { recursive: true });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });
const scan = () => scanIntake(device(), builtinAgents(), NOW);

function write(path: string, text: string, when = ago(60)) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, when, when);
}

function skill(root: string, name: string, front = "", when = ago(60)) {
  const dir = join(root, name);
  write(join(dir, "SKILL.md"), `---\nname: ${name}\n${front}---\n`, when);
  utimesSync(dir, when, when);
  return dir;
}

const userRoot = () => join(home, ".claude/skills");
const POLICY = "# policy\n";

function candidateOf(c: IntakeCandidate[], name: string) {
  const hit = c.find((x) => x.name === name);
  expect(hit).toBeDefined();
  return hit!;
}

describe("scanIntake", () => {
  it("folder written within 10 minutes is skipped", async () => {
    skill(userRoot(), "fresh", "", ago(9));
    skill(userRoot(), "settled", "", ago(10));
    write(join(userRoot(), "busy/SKILL.md"), "x", ago(60));
    write(join(userRoot(), "busy/notes/n.md"), "x", ago(1));
    expect((await scan()).map((c) => c.name)).toEqual(["settled"]);
  });

  it("name collision is reported, nothing moved", async () => {
    skill(lib, "pr");
    const dir = skill(userRoot(), "pr");
    const [c] = await scan();
    expect(c).toMatchObject({ kind: "collision", name: "pr", path: dir });
    expect(c!.needsYou).toMatchObject({ reason_code: "intake_collision" });
    expect(existsSync(join(dir, "SKILL.md"))).toBe(true);
  });

  it("ignores links and folders without SKILL.md", async () => {
    const lnk = join(userRoot(), "linked");
    mkdirSync(userRoot(), { recursive: true });
    skill(lib, "linked");
    symlinkSync(join(lib, "linked"), lnk);
    write(join(userRoot(), "plain/readme.md"), "x");
    expect(await scan()).toEqual([]);
  });

  it("untracked repo skill folder yields a personal-or-team needsYou", async () => {
    const repo = join(home, "code/alpha");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    const dir = skill(join(repo, ".claude/skills"), "local");
    const [c] = await scan();
    expect(c).toMatchObject({ kind: "personal_or_team", name: "local", path: dir });
    expect(c!.needsYou).toMatchObject({ reason_code: "personal_or_team" });
    expect(c!.needsYou!.action).toContain(dir);
  });

  it("tracked repo folder is never a candidate", async () => {
    const repo = join(home, "code/alpha");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    skill(join(repo, ".claude/skills"), "team");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "x");
    expect(await scan()).toEqual([]);
  });

  it("a failed tracked check skips the checkout with a needsYou", async () => {
    const repo = join(home, "code/alpha");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    skill(join(repo, ".claude/skills"), "local");
    writeFileSync(join(repo, ".git/index"), "garbage");
    const out = await scan();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "check_failed" });
    expect(out[0]!.needsYou).toMatchObject({ reason_code: "tracked_check_failed" });
  });

  it("unsafe folder names are reported, not adopted", async () => {
    skill(userRoot(), "bad name");
    const [c] = await scan();
    expect(c).toMatchObject({ kind: "unsafe_name" });
  });
});

describe("project-scope tracked check behind a symlinked skills folder", () => {
  // Contoso-style repo: real skills in .agents/skills, .claude/skills committed as a symlink to it.
  function linkedRepo() {
    const repo = join(home, "code/alpha");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    skill(join(repo, ".agents/skills"), "team");
    mkdirSync(join(repo, ".claude"));
    symlinkSync("../.agents/skills", join(repo, ".claude/skills"));
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "x");
    return repo;
  }

  it("a committed skill reached through the symlink is not a candidate", async () => {
    linkedRepo();
    expect(await scan()).toEqual([]);
  });

  it("the same holds in a linked worktree", async () => {
    const repo = linkedRepo();
    git(repo, "worktree", "add", "-q", "-b", "side", join(home, "code/alpha-side"));
    expect(await scan()).toEqual([]);
  });

  it("an untracked skill added under the symlinked folder still yields a personal-or-team needsYou", async () => {
    const repo = linkedRepo();
    const wt = join(home, "code/alpha-side");
    git(repo, "worktree", "add", "-q", "-b", "side", wt);
    skill(join(wt, ".agents/skills"), "local");
    const out = await scan();
    expect(out.map((c) => [c.name, c.kind])).toEqual([["local", "personal_or_team"]]);
    expect(out[0]!.needsYou).toMatchObject({ reason_code: "personal_or_team" });
  });

  it("a symlink to a folder outside the checkout is neither followed into a tracked match nor reported", async () => {
    const repo = join(home, "code/alpha");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    skill(join(lib, "shared-skills"), "elsewhere");
    symlinkSync(join(lib, "shared-skills"), join(repo, ".claude/skills"));
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "x");
    expect(await scan()).toEqual([]);
  });

  it("an ignored real folder is still a candidate", async () => {
    const repo = join(home, "code/alpha");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "x");
    const dir = skill(join(repo, ".claude/skills"), "ignored");
    writeFileSync(join(repo, ".git/info/exclude"), ".claude/skills/ignored\n");
    const [c] = await scan();
    expect(c).toMatchObject({ kind: "personal_or_team", name: "ignored", path: dir });
  });
});

describe("user-scope tracked check", () => {
  it("a tracked skill folder in a dotfiles repo is not a candidate; untracked is", async () => {
    git(home, "init", "-q", "-b", "main");
    skill(userRoot(), "tracked");
    git(home, "add", ".claude/skills/tracked");
    git(home, "commit", "-q", "-m", "x");
    skill(userRoot(), "loose");
    expect((await scan()).map((c) => [c.name, c.kind])).toEqual([["loose", "adopt"]]);
  });

  it("a failed check skips the folder with a needsYou", async () => {
    git(home, "init", "-q", "-b", "main");
    skill(userRoot(), "loose");
    writeFileSync(join(home, ".git/index"), "garbage");
    const [c] = await scan();
    expect(c).toMatchObject({ kind: "check_failed", name: "loose" });
    expect(c!.needsYou).toMatchObject({ reason_code: "tracked_check_failed" });
  });
});

describe("adopt", () => {
  const run = async (c: IntakeCandidate, text = POLICY, opts = {}) => adopt(c, lib, text, { now: NOW, ...opts });

  it("adopts after settle and links back in place", async () => {
    const dir = skill(userRoot(), "release", "");
    const c = candidateOf(await scan(), "release");
    const out = await run(c);
    expect(readFileSync(join(lib, "release/SKILL.md"), "utf8")).toContain("name: release");
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dir)).toBe(join(lib, "release"));
    expect(loadState().links[dir]).toBe(join(lib, "release"));
    expect(out.text).toContain("release = {}");
    expect(readFileSync(join(lib, "enplace.toml"), "utf8")).toBe(out.text);
    expect(parsePolicy(out.text, ["release"]).errors).toEqual([]);
    expect(out.changed.map((x) => x.operation)).toEqual(["adopt", "give"]);
  });

  it("adds an entry that reaches every agent everywhere", async () => {
    const c = candidateOf((skill(userRoot(), "x"), await scan()), "x");
    const out = await run(c, "");
    expect(out.text).toBe("[skills]\nx = {}\n");
  });

  it.each([
    ["author", "author: Jane Doe\n", "installed/jane-doe/tp"],
    ["metadata.author", "metadata:\n  author: acme\n", "installed/acme/tp"],
    ["none", "", "tp"],
  ])("third-party (%s) goes to the right library path", async (_l, front, rel) => {
    skill(userRoot(), "tp", front);
    await run(candidateOf(await scan(), "tp"));
    expect(existsSync(join(lib, rel, "SKILL.md"))).toBe(true);
  });

  it("copies across devices when rename fails with EXDEV", async () => {
    const dir = skill(userRoot(), "cross");
    write(join(dir, "sub/a.txt"), "hello");
    for (const d of [join(dir, "sub"), dir]) utimesSync(d, ago(60), ago(60));
    const exdev = async () => {
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    };
    await run(candidateOf(await scan(), "cross"), POLICY, { rename: exdev });
    expect(readFileSync(join(lib, "cross/sub/a.txt"), "utf8")).toBe("hello");
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
  });

  it("refuses without moving when the policy result has errors", async () => {
    const dir = skill(userRoot(), "z");
    const c = candidateOf(await scan(), "z");
    const out = await run(c, "this is = not [valid");
    expect(out.changed).toEqual([]);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "policy_invalid" });
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(existsSync(join(lib, "z"))).toBe(false);
  });

  it("keeps the skill in the library and reports when linking back fails", async () => {
    const dir = skill(userRoot(), "keep");
    const failing = async () => {
      throw new Error("EPERM");
    };
    const out = await run(candidateOf(await scan(), "keep"), POLICY, { link: { creator: failing } });
    expect(existsSync(join(lib, "keep/SKILL.md"))).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(loadState().links[dir]).toBeUndefined();
    expect(out.needsYou[0]!.action).toContain(dir);
    expect(out.text).toContain("keep = {}");
  });

  it("moves the folder back when the policy cannot be written", async () => {
    const dir = skill(userRoot(), "back");
    mkdirSync(join(lib, "enplace.toml"));
    const out = await run(candidateOf(await scan(), "back"));
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(existsSync(join(lib, "back"))).toBe(false);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "adopt_failed" });
  });

  it("replaces a copy temp left by a killed run instead of refusing", async () => {
    const dir = skill(userRoot(), "stale");
    const stale = join(lib, `stale.enplace-copy-${process.pid}.tmp`);
    mkdirSync(stale);
    writeFileSync(join(stale, "SKILL.md"), "---\nname: stale\n---\n");
    const exdev = async () => {
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    };
    const out = await run(candidateOf(await scan(), "stale"), POLICY, { rename: exdev });
    expect(out.changed.map((x) => x.operation)).toEqual(["adopt", "give"]);
    expect(readFileSync(join(lib, "stale/SKILL.md"), "utf8")).toContain("name: stale");
    expect(readdirSync(lib).filter((n) => n.includes("enplace-copy"))).toEqual([]);
  });

  it("keeps a library folder that another writer creates while the copy runs", async () => {
    const dir = skill(userRoot(), "late");
    for (let i = 0; i < 200; i++) write(join(dir, `note-${i}.txt`), "x".repeat(1024));
    for (const d of [dir]) utimesSync(d, ago(60), ago(60));
    const dest = join(lib, "late");
    const exdev = async () => {
      setTimeout(() => {
        try {
          mkdirSync(dest);
          writeFileSync(join(dest, "SKILL.md"), "---\nname: late\n---\n");
        } catch {
          // the copy may already have taken the name in the pre-fix code
        }
      }, 0);
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    };
    const out = await run(candidateOf(await scan(), "late"), POLICY, { rename: exdev });
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain("name: late");
    expect(out.changed).toEqual([]);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "adopt_failed" });
    expect(lstatSync(dir).isDirectory()).toBe(true);
  });

  it("restores the source across filesystems when the policy cannot be written", async () => {
    const dir = skill(userRoot(), "xdev");
    write(join(dir, "sub/a.txt"), "hello");
    for (const d of [join(dir, "sub"), dir]) utimesSync(d, ago(60), ago(60));
    mkdirSync(join(lib, "enplace.toml"));
    const exdev = async () => {
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    };
    const out = await run(candidateOf(await scan(), "xdev"), POLICY, { rename: exdev });
    expect(out.changed).toEqual([]);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "adopt_failed" });
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, "sub/a.txt"), "utf8")).toBe("hello");
    expect(existsSync(join(lib, "xdev"))).toBe(false);
  });

  it.each([
    ["cannot be written", false],
    ["changed mid-way", true],
  ])("names the leftover library folder when the policy %s and the rollback cannot remove it", async (_l, changedMidWay) => {
    const dir = skill(userRoot(), "partial");
    write(join(dir, "sub/a.txt"), "hello");
    for (const d of [join(dir, "sub"), dir]) utimesSync(d, ago(60), ago(60));
    const dest = join(lib, "partial");
    if (!changedMidWay) mkdirSync(join(lib, "enplace.toml"));
    const exdev = async () => {
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    };
    const remove = async (p: string) => {
      if (p !== dest) return rmSync(p, { recursive: true });
      rmSync(join(p, "SKILL.md"));
      throw new Error("EBUSY");
    };
    const out = await run(candidateOf(await scan(), "partial"), POLICY, { rename: exdev, remove, beforeWrite: () => changedMidWay });
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toContain("name: partial");
    expect(readFileSync(join(dir, "sub/a.txt"), "utf8")).toBe("hello");
    expect(out.changed).toEqual([]);
    expect(out.text).toBe(POLICY);
    expect(out.needsYou).toHaveLength(1);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "adopt_failed" });
    expect(out.needsYou[0]!.action).toContain(`${dest} could not be fully removed`);
    expect(out.needsYou[0]!.action).not.toContain("left where it is");
    expect(existsSync(join(dest, "sub/a.txt"))).toBe(true);
  });

  it("refuses non-adopt candidates", async () => {
    skill(lib, "pr");
    skill(userRoot(), "pr");
    const out = await run(candidateOf(await scan(), "pr"));
    expect(out.changed).toEqual([]);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "intake_collision" });
  });

  it("names dest when the rollback move also fails", async () => {
    const dir = skill(userRoot(), "stuck");
    mkdirSync(join(lib, "enplace.toml"));
    let n = 0;
    const flaky = async (a: string, b: string) => {
      if (++n === 2) throw new Error("EBUSY");
      renameSync(a, b);
    };
    const out = await run(candidateOf(await scan(), "stuck"), POLICY, { rename: flaky });
    expect(out.needsYou[0]!.action).toContain(join(lib, "stuck"));
    expect(existsSync(join(lib, "stuck/SKILL.md"))).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it("cleans the partial copy when the EXDEV copy fails", async () => {
    const dir = skill(userRoot(), "half");
    const exdev = async () => {
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    };
    write(join(dir, "locked.txt"), "x");
    utimesSync(dir, ago(60), ago(60));
    const c = candidateOf(await scan(), "half");
    chmodSync(join(dir, "locked.txt"), 0);
    const out = await run(c, POLICY, { rename: exdev });
    chmodSync(join(dir, "locked.txt"), 0o644);
    expect(out.changed).toEqual([]);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "adopt_failed" });
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(existsSync(join(lib, "half"))).toBe(false);
    expect(readdirSync(lib).filter((n) => n.includes("enplace-copy"))).toEqual([]);
  });

  it("leaves a library folder that appeared after the guard alone", async () => {
    const dir = skill(userRoot(), "raced");
    const dest = join(lib, "raced");
    const exdev = async () => {
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, "SKILL.md"), "---\nname: raced\n---\n");
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    };
    const out = await run(candidateOf(await scan(), "raced"), POLICY, { rename: exdev });
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain("name: raced");
    expect(out.changed).toEqual([]);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "adopt_failed" });
    expect(lstatSync(dir).isDirectory()).toBe(true);
  });

  it("treats a failed source removal after a verified copy as adopted with a leftover note", async () => {
    const dir = skill(userRoot(), "leftover");
    const exdev = async () => {
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    };
    const remove = async () => {
      throw new Error("EBUSY");
    };
    const out = await run(candidateOf(await scan(), "leftover"), POLICY, { rename: exdev, remove });
    expect(out.changed.map((x) => x.operation)).toEqual(["adopt", "give"]);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "source_cleanup_incomplete" });
    expect(out.needsYou[0]!.action).toContain(dir);
    expect(existsSync(join(lib, "leftover/SKILL.md"))).toBe(true);
    expect(out.text).toContain("leftover = {}");
  });

  it("refuses with no move when the state file is corrupt", async () => {
    const dir = skill(userRoot(), "st");
    const c = candidateOf(await scan(), "st");
    mkdirSync(dirname(stateFile()), { recursive: true });
    writeFileSync(stateFile(), "{not json");
    const out = await run(c);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "state_unreadable" });
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(existsSync(join(lib, "st"))).toBe(false);
  });

  it("refuses when the path became a link or got a fresh write after the scan", async () => {
    const a = skill(userRoot(), "swap");
    const b = skill(userRoot(), "fresh");
    const cs = await scan();
    rmSync(a, { recursive: true });
    symlinkSync(join(home, "elsewhere"), a);
    write(join(b, "new.md"), "x", NOW);
    for (const c of cs) {
      const out = await run(c);
      expect(out.changed).toEqual([]);
      expect(out.needsYou[0]).toMatchObject({ reason_code: "adopt_changed" });
    }
    expect(existsSync(join(lib, "fresh"))).toBe(false);
  });
});
