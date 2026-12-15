import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli.js";
import type { Runner } from "../../src/exec.js";
import type { MemorySyncDeps } from "../../src/memory/sync.js";
import { NAME } from "../../src/name.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"];
let saved: Record<string, string | undefined>;
let root: string;

const put = (file: string, data: string | Buffer) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const tomlStr = (s: string) => JSON.stringify(s.replace(/\\/g, "/"));
const noopRunner: Runner = async () => ({ status: 1, stdout: "", stderr: "" });
const fact = (body: string) => `---\nname: x\ndescription: d\n---\n${body}\n`;

type Json = Record<string, any>;
const json = (r: { stdout: string }): Json => JSON.parse(r.stdout);
const codes = (j: Json): string[] => (j.needs_you as { reason_code: string }[]).map((n) => n.reason_code);

function setupPair() {
  const bare = join(root, "central.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, "seed");
  git(root, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-B", "main");
  put(
    join(seed, "memory.toml"),
    `central = ${tomlStr(`remote:${bare}`)}\n[devices.mac]\n[devices.win]\n[exclude]\npaths = ["!%TEMP%/**", "!/tmp/**", "!/private/tmp/**"]\n`,
  );
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");

  const mk = (name: string) => {
    const home = join(root, `home-${name}`);
    const clone = join(home, "memory");
    mkdirSync(join(home, ".claude", "projects"), { recursive: true });
    git(root, "clone", "-q", bare, clone);
    put(
      join(home, ".config", NAME, "device.toml"),
      `device = ${JSON.stringify(name)}\nrepo = ${JSON.stringify(join(home, "skills"))}\nmemory_repo = ${JSON.stringify(clone)}\n`,
    );
    const vars = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") };
    const env = { ...process.env, ...vars };
    const cli = (argv: string[], extra: Partial<MemorySyncDeps> = {}) => {
      Object.assign(process.env, vars);
      return run(argv, { env, cwd: home, run: noopRunner, ...extra });
    };
    // A project folder with a Claude memory folder, which syncs under the key home/<name>.
    const project = (name: string) => {
      const dir = join(home, name);
      const slug = join(home, ".claude", "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      put(join(slug, "s.jsonl"), `${JSON.stringify({ cwd: dir })}\n`);
      mkdirSync(join(slug, "memory"), { recursive: true });
      return join(slug, "memory");
    };
    return { name, home, clone, cli, project, claudeMd: join(home, ".claude", "CLAUDE.md") };
  };
  return { bare, mac: mk("mac"), win: mk("win") };
}

const LIVE = "user-instructions/claude/CLAUDE.md";

// Two devices each edit CLAUDE.md before they have synced, so the second sync files the other edit as a conflict copy.
async function userConflict() {
  const pair = setupPair();
  const { mac, win } = pair;
  put(mac.claudeMd, "mac rules\n");
  await mac.cli(["memory", "sync"]);
  put(win.claudeMd, "win rules\n");
  const synced = json(await win.cli(["memory", "sync", "--json"]));
  expect(codes(synced)).toContain("instruction_conflict");
  const listed = json(await win.cli(["memory", "conflicts", "list", "--json"]));
  expect(listed.conflicts).toHaveLength(1);
  const conflict = listed.conflicts[0] as { path: string; livePath: string; device: string };
  expect(conflict.livePath).toBe(LIVE);
  return { ...pair, conflict, copyText: read(join(win.clone, conflict.path))!, liveText: read(join(win.clone, LIVE))! };
}

const seed = (clone: string, rel: string, data: string | Buffer) => put(join(clone, ...rel.split("/")), data);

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

describe("enplace memory conflicts", { timeout: 60_000 }, () => {
  it("list parses lossless names, non-.md files, one-segment keys, legacy .md-stripped copies and hand-made files", async () => {
    const { mac } = setupPair();
    const c = mac.clone;
    seed(c, ".conflicts/claude/github.com%2Fo%2Fr/fact.md.pro.20261126T120000Z.md", "copy");
    seed(c, "claude/github.com%2Fo%2Fr/fact.md", "live");
    seed(c, ".conflicts/project-instructions/github.com%2Fo%2Fr/.cursorrules.win-box.20261126T130000Z.2.md", "copy");
    seed(c, "project-instructions/github.com%2Fo%2Fr/.cursorrules", "live");
    seed(c, ".conflicts/claude/github.com%2Fo%2Fr/old.pro.20261107T153000Z.md", "copy");
    seed(c, "claude/github.com%2Fo%2Fr/old.md", "live");
    seed(c, ".conflicts/claude/github.com%2Fo%2Fr/notes.md", "hand made");

    const r = await mac.cli(["memory", "conflicts", "list", "--json"]);
    expect(r.code).toBe(0);
    const byPath = Object.fromEntries((json(r).conflicts as Json[]).map((e) => [e.path, e]));
    expect(Object.keys(byPath)).toHaveLength(4);
    expect(byPath[".conflicts/claude/github.com%2Fo%2Fr/fact.md.pro.20261126T120000Z.md"]).toEqual({
      path: ".conflicts/claude/github.com%2Fo%2Fr/fact.md.pro.20261126T120000Z.md", livePath: "claude/github.com%2Fo%2Fr/fact.md",
      store: "claude", key: "github.com/o/r", file: "fact.md", device: "pro", timestamp: "2026-11-26T12:00:00Z", liveExists: true,
    });
    expect(byPath[".conflicts/project-instructions/github.com%2Fo%2Fr/.cursorrules.win-box.20261126T130000Z.2.md"]).toMatchObject({
      livePath: "project-instructions/github.com%2Fo%2Fr/.cursorrules", store: "project-instructions", key: "github.com/o/r",
      file: ".cursorrules", device: "win-box", timestamp: "2026-11-26T13:00:00Z", liveExists: true,
    });
    expect(byPath[".conflicts/claude/github.com%2Fo%2Fr/old.pro.20261107T153000Z.md"]).toMatchObject({ file: "old.md", livePath: "claude/github.com%2Fo%2Fr/old.md", liveExists: true });
    expect(byPath[".conflicts/claude/github.com%2Fo%2Fr/notes.md"]).toMatchObject({ file: "notes.md", device: null, timestamp: null, liveExists: false });

    const text = await mac.cli(["memory", "conflicts", "list"]);
    expect(text.stdout).toContain("memory conflicts show");
  });

  it("list with no conflict copies says so and exits 0", async () => {
    const { mac } = setupPair();
    const r = await mac.cli(["memory", "conflicts", "list", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r).conflicts).toEqual([]);
  });

  it("show takes .conflicts/, bare store and absolute paths and returns a diff with both contents", async () => {
    const { mac } = setupPair();
    const rel = ".conflicts/claude/github.com%2Fo%2Fr/fact.md.pro.20261126T120000Z.md";
    seed(mac.clone, rel, "line one\ncopy side\n");
    seed(mac.clone, "claude/github.com%2Fo%2Fr/fact.md", "line one\nlive side\n");

    for (const target of [rel, rel.slice(".conflicts/".length), join(mac.clone, ".conflicts", ...rel.split("/").slice(1))]) {
      const r = await mac.cli(["memory", "conflicts", "show", target, "--json"]);
      expect(r.code).toBe(0);
      const j = json(r);
      expect(j.conflict.path).toBe(rel);
      expect(j.live).toBe("line one\nlive side\n");
      expect(j.copy).toBe("line one\ncopy side\n");
      expect(j.binary).toBe(false);
      expect(j.diff).toContain("-live side");
      expect(j.diff).toContain("+copy side");
    }
    const text = await mac.cli(["memory", "conflicts", "show", rel]);
    expect(text.stdout).toContain("+copy side");
    expect(text.stdout).toContain("memory conflicts resolve");
  });

  it("show handles a missing live file and binary files", async () => {
    const { mac } = setupPair();
    seed(mac.clone, ".conflicts/claude/github.com%2Fo%2Fr/gone.md.pro.20261126T120000Z.md", "archived\n");
    const gone = json(await mac.cli(["memory", "conflicts", "show", "claude/github.com%2Fo%2Fr/gone.md.pro.20261126T120000Z.md", "--json"]));
    expect(gone).toMatchObject({ live: null, copy: "archived\n", binary: false, diff: null });
    expect(gone.conflict.liveExists).toBe(false);

    seed(mac.clone, ".conflicts/claude/github.com%2Fo%2Fr/img.bin.pro.20261126T120000Z.md", Buffer.from([0, 1, 2, 3]));
    seed(mac.clone, "claude/github.com%2Fo%2Fr/img.bin", Buffer.from([0, 9, 9]));
    const bin = json(await mac.cli(["memory", "conflicts", "show", "claude/github.com%2Fo%2Fr/img.bin.pro.20261126T120000Z.md", "--json"]));
    expect(bin).toMatchObject({ live: null, copy: null, binary: true, diff: null });
    const text = await mac.cli(["memory", "conflicts", "show", "claude/github.com%2Fo%2Fr/img.bin.pro.20261126T120000Z.md"]);
    expect(text.stdout).toContain("4 bytes");
  });

  it("resolve --keep live clears the conflict copy on every device and leaves the live file alone", async () => {
    const { mac, win, conflict, copyText, liveText } = await userConflict();
    expect(copyText).not.toBe(liveText);
    const r = await win.cli(["memory", "conflicts", "resolve", conflict.path, "--keep", "live", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r).status).toBe("applied");
    expect(existsSync(join(win.clone, ".conflicts"))).toBe(false);
    expect(read(join(win.clone, LIVE))).toBe(liveText);
    expect(read(win.claudeMd)).toBe(liveText);
    expect(git(win.clone, "status", "--porcelain")).toBe("");

    await mac.cli(["memory", "sync"]);
    expect(existsSync(join(mac.clone, ".conflicts"))).toBe(false);
    expect(read(mac.claudeMd)).toBe(liveText);
  });

  it("resolve --keep copy writes the copy to the live file, removes the copy and updates native files on both devices", async () => {
    const { mac, win, conflict, copyText, liveText } = await userConflict();
    const r = await win.cli(["memory", "conflicts", "resolve", conflict.path, "--keep", "copy", "--json"]);
    expect(r.code).toBe(0);
    expect(existsSync(join(win.clone, ".conflicts"))).toBe(false);
    expect(read(join(win.clone, LIVE))).toBe(copyText);
    expect(read(win.claudeMd)).toBe(copyText);
    expect(git(win.clone, "status", "--porcelain")).toBe("");

    await mac.cli(["memory", "sync"]);
    expect(read(mac.claudeMd)).toBe(copyText);
    expect(copyText).not.toBe(liveText);
    expect(existsSync(join(mac.clone, ".conflicts"))).toBe(false);
  });

  it("resolve --from <file> and --from - write merged content and propagate to both devices", async () => {
    const first = await userConflict();
    put(join(first.win.home, "merged.txt"), "merged by file\n");
    const viaFile = await first.win.cli(["memory", "conflicts", "resolve", first.conflict.path, "--from", "merged.txt", "--json"]);
    expect(viaFile.code).toBe(0);
    expect(read(join(first.win.clone, LIVE))).toBe("merged by file\n");
    expect(existsSync(join(first.win.clone, ".conflicts"))).toBe(false);
    await first.mac.cli(["memory", "sync"]);
    expect(read(first.mac.claudeMd)).toBe("merged by file\n");
    expect(read(first.win.claudeMd)).toBe("merged by file\n");
  });

  it("resolve --from - reads the merged content from stdin", async () => {
    const { mac, win, conflict } = await userConflict();
    const r = await win.cli(["memory", "conflicts", "resolve", conflict.path, "--from", "-", "--json"], { stdin: "merged by stdin\n" });
    expect(r.code).toBe(0);
    expect(read(join(win.clone, LIVE))).toBe("merged by stdin\n");
    expect(existsSync(join(win.clone, ".conflicts"))).toBe(false);
    await mac.cli(["memory", "sync"]);
    expect(read(mac.claudeMd)).toBe("merged by stdin\n");
    expect(read(win.claudeMd)).toBe("merged by stdin\n");
  });

  it("resolve --from refuses merged content that holds a credential, and never prints it", async () => {
    const { win, conflict, copyText, liveText } = await userConflict();
    const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0kLmN";
    put(join(win.home, "merged.txt"), `merged rules\nGITHUB_TOKEN=${token}\n`);
    for (const args of [["--from", "merged.txt"], ["--from", "merged.txt", "--dry-run"]]) {
      const r = await win.cli(["memory", "conflicts", "resolve", conflict.path, ...args, "--json"]);
      expect(r.code).toBe(2);
      expect(JSON.stringify(json(r))).toContain("memory_file_held");
      expect(r.stdout + r.stderr).not.toContain(token);
    }
    expect(read(join(win.clone, conflict.path))).toBe(copyText);
    expect(read(join(win.clone, LIVE))).toBe(liveText);
  });

  it("resolve --dry-run plans and writes nothing", async () => {
    const { win, conflict, copyText, liveText } = await userConflict();
    const r = await win.cli(["memory", "conflicts", "resolve", conflict.path, "--keep", "copy", "--dry-run", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r).status).toBe("planned");
    expect(read(join(win.clone, conflict.path))).toBe(copyText);
    expect(read(join(win.clone, LIVE))).toBe(liveText);
  });

  it("resolve refuses bad flags, traversal and a conflict that does not exist, each with exit 2", async () => {
    const { mac } = setupPair();
    const rel = ".conflicts/claude/github.com%2Fo%2Fr/fact.md.pro.20261126T120000Z.md";
    seed(mac.clone, rel, "copy");
    seed(mac.clone, "claude/github.com%2Fo%2Fr/fact.md", "live");
    const secret = join(mac.clone, "memory.toml");
    const before = read(secret);

    for (const argv of [
      ["resolve", rel],
      ["resolve", rel, "--keep", "both"],
      ["resolve", rel, "--keep", "live", "--from", "x.txt"],
      ["resolve", rel, "--from", "missing.txt"],
      ["resolve", ".conflicts/../memory.toml", "--keep", "copy"],
      ["resolve", "../memory.toml", "--keep", "copy"],
      ["resolve", secret, "--keep", "copy"],
      ["resolve", ".conflicts/claude/github.com%2Fo%2Fr/none.md.pro.20261126T120000Z.md", "--keep", "live"],
      ["show", ".conflicts/../memory.toml"],
      ["show", "claude/github.com%2Fo%2Fr/none.md"],
    ]) {
      const r = await mac.cli(["memory", "conflicts", ...argv, "--json"]);
      expect(r.code, argv.join(" ")).toBe(2);
    }
    expect(read(secret)).toBe(before);
    expect(read(join(mac.clone, rel))).toBe("copy");
    expect(read(join(mac.clone, "claude/github.com%2Fo%2Fr/fact.md"))).toBe("live");
  });

  it("rm deletes a guarded user instruction file on every device", async () => {
    const { mac, win } = setupPair();
    put(mac.claudeMd, "shared rules\n");
    await mac.cli(["memory", "sync"]);
    await win.cli(["memory", "sync"]);
    expect(read(win.claudeMd)).toBe("shared rules\n");

    const dry = await mac.cli(["memory", "rm", LIVE, "--dry-run", "--json"]);
    expect(dry.code).toBe(0);
    expect(json(dry).status).toBe("planned");
    expect(existsSync(join(mac.clone, LIVE))).toBe(true);

    const r = await mac.cli(["memory", "rm", LIVE, "--json"]);
    expect(r.code).toBe(0);
    expect(json(r).status).toBe("applied");
    expect(existsSync(join(mac.clone, LIVE))).toBe(false);
    expect(existsSync(mac.claudeMd)).toBe(false);

    await win.cli(["memory", "sync"]);
    expect(existsSync(win.claudeMd)).toBe(false);
    expect(existsSync(join(win.clone, LIVE))).toBe(false);
  });

  it("rm of a folder needs --yes, honours --dry-run, and deletes the folder everywhere after it was replaced", async () => {
    const { mac, win } = setupPair();
    const macMem = mac.project("proj");
    for (const n of ["x", "y"]) put(join(macMem, `${n}.md`), fact(n));
    put(join(macMem, "MEMORY.md"), "- [X](x.md)\n- [Y](y.md)\n");
    await mac.cli(["memory", "sync"]);
    const winMem = win.project("proj");
    await win.cli(["memory", "sync"]);
    expect(readdirSync(winMem).sort()).toEqual(["MEMORY.md", "x.md", "y.md"]);

    rmSync(macMem, { recursive: true });
    mkdirSync(macMem);
    await mac.cli(["memory", "sync"]);
    expect(readdirSync(macMem).sort()).toEqual(["MEMORY.md", "x.md", "y.md"]);

    const bare = await mac.cli(["memory", "rm", "claude/home/proj", "--json"]);
    expect(bare.code).toBe(2);
    expect(json(bare).status).toBe("planned");
    expect(existsSync(join(mac.clone, "claude/home%2Fproj"))).toBe(true);
    const dry = await mac.cli(["memory", "rm", "claude/home/proj", "--dry-run", "--json"]);
    expect(dry.code).toBe(0);
    expect(existsSync(join(mac.clone, "claude/home%2Fproj"))).toBe(true);

    const r = await mac.cli(["memory", "rm", "claude/home/proj", "--yes", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r).status).toBe("applied");
    expect(existsSync(join(mac.clone, "claude/home%2Fproj"))).toBe(false);
    expect(readdirSync(macMem)).toEqual([]);

    await win.cli(["memory", "sync"]);
    expect(existsSync(join(win.clone, "claude/home%2Fproj"))).toBe(false);
    expect(readdirSync(winMem)).toEqual([]);
  });

  it("rm refuses unsafe paths with exit 2 and removes nothing", async () => {
    const { mac } = setupPair();
    seed(mac.clone, ".conflicts/claude/home%2Fproj/x.md.pro.20261126T120000Z.md", "copy");
    seed(mac.clone, "claude/home%2Fproj/x.md", "live");
    for (const path of ["../outside", "claude/../memory.toml", ".git", ".git/config", "memory.toml", ".gitattributes", ".retired/claude/home.key", ".conflicts", ".conflicts/claude/home%2Fproj/x.md.pro.20261126T120000Z.md", "claude", "claude/home/none.md", ""]) {
      const r = await mac.cli(["memory", "rm", path, "--yes", "--json"]);
      expect(r.code, path).toBe(2);
    }
    const conflict = json(await mac.cli(["memory", "rm", ".conflicts/claude/home%2Fproj/x.md.pro.20261126T120000Z.md", "--json"]));
    expect(codes(conflict)).toContain("use_conflicts_resolve");
    expect(read(join(mac.clone, "memory.toml"))).toContain("[devices.mac]");
    expect(read(join(mac.clone, "claude/home%2Fproj/x.md"))).toBe("live");
    expect(existsSync(join(mac.clone, ".conflicts/claude/home%2Fproj/x.md.pro.20261126T120000Z.md"))).toBe(true);
  });
});
