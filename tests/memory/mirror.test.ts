import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../../src/exec.js";
import { NAME } from "../../src/name.js";
import { hubNetworkEnv } from "../../src/memory/central.js";
import { parseMemoryConfig } from "../../src/memory/config.js";
import { loadMemoryState } from "../../src/memory/state.js";
import { resetProjectCache } from "../../src/memory/strategies.js";
import { memoryStatus } from "../../src/memory/status.js";
import { memorySync, type MemorySyncDeps } from "../../src/memory/sync.js";
import { git, tempDir } from "../helpers/git.js";
import { gitBin } from "../../src/git.js";

const MERGED = "---\nname: x\ndescription: merged\n---\nmerged\n";
const fact = (body: string) => `---\nname: x\ndescription: d\n---\n${body}\n`;
const stub: Runner = async () => ({ status: 0, stdout: MERGED, stderr: "" });

const DOWN = "ssh: connect to host hub port 22: Connection refused";
const SLOW = "Connection timed out during banner exchange";
const AUTH = "hub: Permission denied (publickey).";

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT"];
let saved: Record<string, string | undefined>;
let root: string;

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const g = (cwd: string, ...args: string[]) =>
  execFileSync(gitBin(), args, { cwd, encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

function bareRepo(name: string, toml?: string): string {
  const bare = join(root, `${name}.git`);
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  if (toml !== undefined) {
    const seed = join(root, `${name}-seed`);
    git(root, "clone", "-q", bare, seed);
    git(seed, "checkout", "-q", "-B", "main");
    writeFileSync(join(seed, "memory.toml"), toml);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "seed");
    git(seed, "push", "-q", "-u", "origin", "main");
  }
  return bare;
}

interface Dev {
  name: string;
  home: string;
  clone: string;
  stateFile: string;
  claude: (project: string) => string;
  project: (name: string) => string;
  sync: (extra?: Partial<MemorySyncDeps>) => ReturnType<typeof memorySync>;
}

function device(name: string, bare: string): Dev {
  const home = join(root, `home-${name}`);
  const clone = join(home, "memory");
  const claudeDir = join(home, ".claude");
  mkdirSync(join(claudeDir, "projects"), { recursive: true });
  git(root, "clone", "-q", bare, clone);
  put(
    join(home, ".config", NAME, "device.toml"),
    `device = "${name}"\nrepo = ${JSON.stringify(join(home, "skills"))}\nmemory_repo = ${JSON.stringify(clone)}\n`,
  );
  const vars = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") };
  const env = { ...process.env, ...vars, CLAUDE_CONFIG_DIR: claudeDir };
  const claudeSlug = (p: string) => p.replace(/[^A-Za-z0-9]/g, "-");
  return {
    name,
    home,
    clone,
    stateFile: join(home, ".config", NAME, "memory.json"),
    project: (p) => {
      const dir = join(home, p);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    claude: (project) => {
      const slugDir = join(claudeDir, "projects", claudeSlug(project));
      put(join(slugDir, "s.jsonl"), JSON.stringify({ cwd: project }) + "\n");
      mkdirSync(join(slugDir, "memory"), { recursive: true });
      return join(slugDir, "memory");
    },
    sync: (extra = {}) => {
      Object.assign(process.env, vars);
      resetProjectCache();
      return memorySync({ env, run: stub, ...extra });
    },
  };
}

const hubToml = (r: string) => `central = "device:hub"
mirror = "${r}/mirror.git"
mirror_fallback = true
[devices.hub]
ssh = "hub"
bare_repo = ${JSON.stringify(`${r}/hub.git`)}
[devices.a]
[devices.b]
[resolver]
command = ["stub-resolver"]
timeout_s = 5
`;

const hub = (mode: string) => writeFileSync(join(root, "hub-state"), mode);

let parties = 0;
function thirdParty(file: string, text: string): void {
  const dir = join(root, `third-${parties++}`);
  git(root, "clone", "-q", join(root, "mirror.git"), dir);
  put(join(dir, ...file.split("/")), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--author", `x <x@${NAME}>`, "-m", `${NAME}: memory from x`);
  git(dir, "push", "-q", "origin", "HEAD:refs/heads/main");
}

function topology(toml: (t: string) => string = (t) => t) {
  const hubBare = join(root, "hub.git");
  const mirror = bareRepo("mirror");
  bareRepo("hub", toml(hubToml(root)));
  const h = device("hub", hubBare);
  const a = device("a", hubBare);
  const b = device("b", hubBare);
  const claudeA = a.claude(a.project("proj"));
  return { hubBare, mirror, h, a, b, claudeA };
}

const unchangedCodes = (r: { unchanged: { reason_code: string }[] }) => r.unchanged.map((u) => u.reason_code);
const needsCodes = (r: { needsYou: { reason_code: string }[] }) => r.needsYou.map((n) => n.reason_code);

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
  writeFileSync(
    join(root, "ssh.sh"),
    `#!/bin/sh
mode=$(cat '${root}/hub-state' 2>/dev/null)
for last; do :; done
case "$mode" in
  all:*) echo "\${mode#all:}" >&2; exit 255 ;;
  push:*) case "$last" in git-receive-pack*) echo "\${mode#push:}" >&2; exit 255 ;; esac ;;
esac
exec sh -c "git \${last#git-}"
`,
  );
  hub("");
  process.env.GIT_SSH_COMMAND = `sh ${root}/ssh.sh`;
  process.env.GIT_SSH_VARIANT = "simple";
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("memory mirror fallback", { timeout: 60_000 }, () => {
  it("a client whose hub refuses the connection syncs through the mirror and returns to the hub next pass", async () => {
    const { hubBare, mirror, h, a, claudeA } = topology();
    await h.sync();
    await a.sync();
    hub(`all:${DOWN}`);
    put(join(claudeA, "x.md"), fact("x"));

    const r = await a.sync();
    expect(r.needsYou).toEqual([]);
    expect(unchangedCodes(r)).toContain("memory_using_mirror");
    expect(unchangedCodes(r)).not.toContain("memory_central_unreachable");
    expect(g(mirror, "show", "main:claude/home%2Fproj/x.md") + "\n").toBe(fact("x"));
    expect(loadMemoryState(a.stateFile).usingMirror?.since).toBeDefined();
    expect(g(a.clone, "remote").split("\n")).toContain("mirror");
    expect(unchangedCodes((await memoryStatus({})) as { unchanged: { reason_code: string }[] })).toContain("memory_using_mirror");

    hub("");
    const back = await a.sync();
    expect(back.needsYou).toEqual([]);
    expect(unchangedCodes(back)).not.toContain("memory_using_mirror");
    expect(loadMemoryState(a.stateFile).usingMirror).toBeUndefined();
    expect(g(hubBare, "show", "main:claude/home%2Fproj/x.md") + "\n").toBe(fact("x"));
    expect(unchangedCodes((await memoryStatus({})) as { unchanged: { reason_code: string }[] })).not.toContain("memory_using_mirror");
  });

  it.each([
    ["the sshd is slow", undefined, `all:${SLOW}`, "unchanged", "memory_central_unreachable"],
    ["only the push fails", undefined, `push:${DOWN}`, "unchanged", "memory_central_unreachable"],
    ["the hub refuses the key", undefined, `all:${AUTH}`, "needsYou", "memory_sync_failed"],
    ["mirror_fallback is off", (t: string) => t.replace("mirror_fallback = true\n", ""), `all:${DOWN}`, "unchanged", "memory_central_unreachable"],
  ] as const)("does not use the mirror when %s", async (_n, toml, mode, where, code) => {
    const { mirror, h, a, claudeA } = topology(toml);
    await h.sync();
    await a.sync();
    const before = g(mirror, "rev-parse", "main");
    hub(mode);
    put(join(claudeA, "x.md"), fact("x"));

    const r = await a.sync();
    expect(where === "unchanged" ? unchangedCodes(r) : needsCodes(r)).toContain(code);
    expect(unchangedCodes(r)).not.toContain("memory_using_mirror");
    expect(g(mirror, "rev-parse", "main")).toBe(before);
    expect(g(a.clone, "remote").split("\n")).not.toContain("mirror");
  });

  it.each([
    ["a missing mirror", () => rmSync(join(root, "mirror.git"), { recursive: true, force: true })],
    ["a mirror with unrelated history", () => {
      rmSync(join(root, "mirror.git"), { recursive: true, force: true });
      bareRepo("mirror", "# other\n");
    }],
  ])("reports %s as memory_mirror_unreachable, never a failed sync", async (_n, breakMirror) => {
    const { h, a, claudeA } = topology();
    await h.sync();
    await a.sync();
    hub(`all:${DOWN}`);
    put(join(claudeA, "w.md"), fact("w"));
    await a.sync();
    expect(loadMemoryState(a.stateFile).usingMirror).toBeDefined();
    breakMirror();
    put(join(claudeA, "x.md"), fact("x"));

    const r = await a.sync();
    expect(unchangedCodes(r)).toEqual(expect.arrayContaining(["memory_central_unreachable", "memory_mirror_unreachable"]));
    expect(r.needsYou).toEqual([]);
    expect(loadMemoryState(a.stateFile).usingMirror).toBeUndefined();
    expect(unchangedCodes((await memoryStatus({})) as { unchanged: { reason_code: string }[] })).not.toContain("memory_using_mirror");
    expect(g(a.clone, "show", "HEAD:claude/home%2Fproj/x.md") + "\n").toBe(fact("x"));
  });

  const ON = parseMemoryConfig(`central = "device:hub"\nmirror = "https://example.com/m.git"\nmirror_fallback = true\n[devices.hub]\nssh = "hub"\nbare_repo = "/h.git"\n`);
  const OFF = parseMemoryConfig(`central = "device:hub"\nmirror = "https://example.com/m.git"\n[devices.hub]\nssh = "hub"\nbare_repo = "/h.git"\n`);
  it.each([
    ["feature off", OFF, "a", {}, null, undefined],
    ["this device is the hub", ON, "hub", {}, null, undefined],
    ["the user set GIT_SSH_COMMAND", ON, "a", { GIT_SSH_COMMAND: "ssh -i k" }, null, undefined],
    ["the user set core.sshCommand", ON, "a", {}, "ssh -i k", undefined],
    ["a client with the feature on and no ssh command configured", ON, "a", {}, null, { GIT_SSH_COMMAND: "ssh -o ConnectTimeout=10" }],
  ])("hubNetworkEnv: %s", (_n, cfg, self, env, sshCommand, want) => {
    expect(hubNetworkEnv(cfg, self, env, sshCommand)).toEqual(want);
  });

  it("a client on the mirror fetches it at most every mirror_poll_seconds, but pushes a local note at once", async () => {
    const t0 = Date.now();
    const at = (s: number) => ({ now: () => new Date(t0 + s * 1000) });
    const { mirror, h, a, claudeA } = topology();
    await h.sync(at(0));
    await a.sync(at(0));
    hub(`all:${DOWN}`);
    expect(unchangedCodes(await a.sync(at(0)))).toContain("memory_using_mirror");
    thirdParty("claude/home%2Fproj/m.md", fact("m"));

    expect(unchangedCodes(await a.sync(at(30)))).toContain("memory_using_mirror");
    expect(read(join(claudeA, "m.md"))).toBeNull();

    put(join(claudeA, "y.md"), fact("y"));
    expect(unchangedCodes(await a.sync(at(40)))).toContain("memory_using_mirror");
    expect(g(mirror, "show", "main:claude/home%2Fproj/y.md") + "\n").toBe(fact("y"));
    expect(read(join(claudeA, "m.md"))).toBe(fact("m"));
  });
  it("the hub reads the mirror at most every mirror_poll_seconds, and always before it publishes", async () => {
    const t0 = Date.now();
    const at = (s: number) => ({ now: () => new Date(t0 + s * 1000) });
    const { hubBare, mirror, h } = topology();
    const claudeH = h.claude(h.project("proj"));
    await h.sync(at(0));
    thirdParty("claude/home%2Fproj/m.md", fact("m"));

    const early = await h.sync(at(30));
    expect(() => g(hubBare, "show", "main:claude/home%2Fproj/m.md")).toThrow();
    expect(unchangedCodes(early)).not.toContain("memory_mirror_merged");

    const due = await h.sync(at(61));
    expect(g(hubBare, "show", "main:claude/home%2Fproj/m.md") + "\n").toBe(fact("m"));
    expect(due.unchanged.find((u) => u.reason_code === "memory_mirror_merged")?.text).toContain("1 memory commit");
    expect(read(join(claudeH, "m.md"))).toBe(fact("m"));

    thirdParty("claude/home%2Fproj/m2.md", fact("m2"));
    const before = g(mirror, "rev-parse", "main");
    put(join(claudeH, "h.md"), fact("h"));
    await h.sync(at(70));
    expect(g(mirror, "show", "main:claude/home%2Fproj/h.md") + "\n").toBe(fact("h"));
    expect(g(mirror, "show", "main:claude/home%2Fproj/m2.md") + "\n").toBe(fact("m2"));
    g(mirror, "merge-base", "--is-ancestor", before, "main");
    expect(g(mirror, "rev-parse", "main")).toBe(g(hubBare, "rev-parse", "main"));
    expect(loadMemoryState(h.stateFile).mirroredHead).toBe(g(mirror, "rev-parse", "main"));
  });

  it("a fact edited on the hub and on the mirror is merged by the resolver", async () => {
    const t0 = Date.now();
    const at = (s: number) => ({ now: () => new Date(t0 + s * 1000) });
    const { mirror, h } = topology();
    const claudeH = h.claude(h.project("proj"));
    put(join(claudeH, "x.md"), fact("x"));
    await h.sync(at(0));
    expect(g(mirror, "show", "main:claude/home%2Fproj/x.md") + "\n").toBe(fact("x"));

    thirdParty("claude/home%2Fproj/x.md", fact("mirror edit"));
    put(join(claudeH, "x.md"), fact("hub edit"));
    const r = await h.sync(at(61));
    expect(r.needsYou).toEqual([]);
    expect(read(join(claudeH, "x.md"))).toBe(MERGED);
    expect(g(mirror, "show", "main:claude/home%2Fproj/x.md") + "\n").toBe(MERGED);
  });

  it("a rejected mirror publish is merged and retried", async () => {
    const { hubBare, mirror, h } = topology();
    const claudeH = h.claude(h.project("proj"));
    await h.sync();
    let calls = 0;
    const beforeMirrorPush = async () => {
      if (calls++ === 0) thirdParty("claude/home%2Fproj/r.md", fact("r"));
    };
    put(join(claudeH, "h.md"), fact("h"));

    const r = await h.sync({ beforeMirrorPush });
    expect(calls).toBe(2);
    expect(r.needsYou).toEqual([]);
    expect(g(mirror, "show", "main:claude/home%2Fproj/h.md") + "\n").toBe(fact("h"));
    expect(g(mirror, "show", "main:claude/home%2Fproj/r.md") + "\n").toBe(fact("r"));
    expect(g(mirror, "rev-parse", "main")).toBe(g(hubBare, "rev-parse", "main"));
  });

  it("a failing mirror waits out the backoff, and mirroredHead records the published head", async () => {
    const t0 = Date.now();
    const at = (s: number) => ({ now: () => new Date(t0 + s * 1000) });
    const { hubBare, mirror, h } = topology();
    rmSync(mirror, { recursive: true, force: true });
    const failures = (r: { unchanged: { reason_code: string }[] }) => unchangedCodes(r).filter((c) => c === "memory_mirror_failed");

    expect(failures(await h.sync(at(0)))).toHaveLength(1);
    bareRepo("mirror");
    expect(failures(await h.sync(at(30)))).toHaveLength(1);
    expect(() => g(mirror, "rev-parse", "--verify", "-q", "main")).toThrow();

    expect(failures(await h.sync(at(61)))).toHaveLength(0);
    expect(g(mirror, "rev-parse", "main")).toBe(g(hubBare, "rev-parse", "main"));
    expect(loadMemoryState(h.stateFile).mirroredHead).toBe(g(hubBare, "rev-parse", "main"));
  });

  it("an unrelated mirror is left alone while the hub keeps syncing", async () => {
    const t0 = Date.now();
    const at = (s: number) => ({ now: () => new Date(t0 + s * 1000) });
    const { hubBare, mirror, h, a, claudeA } = topology();
    rmSync(mirror, { recursive: true, force: true });
    bareRepo("mirror", "# other\n");
    const before = g(mirror, "rev-parse", "main");
    const claudeH = h.claude(h.project("proj"));
    put(join(claudeH, "h.md"), fact("h"));
    put(join(claudeA, "a.md"), fact("a"));
    const statusCodes = async () => needsCodes((await memoryStatus({})) as { needsYou: { reason_code: string }[] });

    await a.sync(at(0));
    const r = await h.sync(at(0));
    expect(needsCodes(r)).toEqual(["memory_mirror_diverged"]);
    expect(r.needsYou[0]!.action).toContain("push --force");
    expect(r.needsYou[0]!.action).toContain(mirror);
    expect(r.needsYou[0]!.action).toContain(`push --force ${mirror} refs/heads/main`);
    expect(g(hubBare, "show", "main:claude/home%2Fproj/h.md") + "\n").toBe(fact("h"));
    expect(g(hubBare, "show", "main:claude/home%2Fproj/a.md") + "\n").toBe(fact("a"));
    expect(g(mirror, "rev-parse", "main")).toBe(before);
    expect(g(h.clone, "rev-list", "--max-parents=0", "HEAD").split("\n")).toHaveLength(1);
    expect(g(h.clone, "status", "--porcelain")).toBe("");
    expect(await statusCodes()).toContain("memory_mirror_diverged");
    expect(needsCodes(await h.sync(at(61)))).toEqual(["memory_mirror_diverged"]);

    g(hubBare, "push", "--force", mirror, "refs/heads/main:refs/heads/main");
    const fixed = await h.sync(at(122));
    expect(needsCodes(fixed)).not.toContain("memory_mirror_diverged");
    expect(loadMemoryState(h.stateFile).mirrorDiverged).toBeUndefined();
    expect(await statusCodes()).not.toContain("memory_mirror_diverged");
  });

  it("notes and deletions made during a hub outage reach every device, and the mirror keeps them", async () => {
    const t0 = Date.now();
    const at = (s: number) => ({ now: () => new Date(t0 + s * 1000) });
    const { hubBare, mirror, h, a, b, claudeA } = topology();
    const claudeH = h.claude(h.project("proj"));
    const claudeB = b.claude(b.project("proj"));
    const rel = (f: string) => `main:claude/home%2Fproj/${f}`;
    const has = (repo: string, f: string) => {
      try {
        g(repo, "cat-file", "-e", rel(f));
        return true;
      } catch {
        return false;
      }
    };

    put(join(claudeA, "keep.md"), fact("keep"));
    put(join(claudeA, "gone.md"), fact("gone"));
    await a.sync(at(0));
    await h.sync(at(0));
    await b.sync(at(0));
    for (const dir of [claudeA, claudeH, claudeB]) {
      expect(read(join(dir, "keep.md"))).toBe(fact("keep"));
      expect(read(join(dir, "gone.md"))).toBe(fact("gone"));
    }

    hub(`all:${DOWN}`);
    put(join(claudeA, "new.md"), fact("new"));
    rmSync(join(claudeA, "gone.md"));
    expect(unchangedCodes(await a.sync(at(1)))).toContain("memory_using_mirror");
    const m1 = g(mirror, "rev-parse", "main");
    expect(has(mirror, "new.md")).toBe(true);
    expect(has(mirror, "gone.md")).toBe(false);

    put(join(claudeH, "h.md"), fact("h"));
    expect(unchangedCodes(await h.sync(at(61)))).toContain("memory_mirror_merged");
    g(mirror, "merge-base", "--is-ancestor", m1, "main");
    expect(g(mirror, "rev-parse", "main")).toBe(g(hubBare, "rev-parse", "main"));
    for (const f of ["new.md", "h.md", "keep.md"]) expect(has(mirror, f)).toBe(true);
    expect(has(mirror, "gone.md")).toBe(false);

    hub("");
    await b.sync(at(62));
    for (const f of ["new.md", "h.md", "keep.md"]) expect(read(join(claudeB, f))).not.toBeNull();
    expect(read(join(claudeB, "gone.md"))).toBeNull();

    const back = await a.sync(at(63));
    expect(unchangedCodes(back)).not.toContain("memory_using_mirror");
    expect(loadMemoryState(a.stateFile).usingMirror).toBeUndefined();
    expect(read(join(claudeA, "h.md"))).toBe(fact("h"));
    expect(read(join(claudeA, "gone.md"))).toBeNull();

    await h.sync(at(125));
    await a.sync(at(126));
    await b.sync(at(127));
    for (const dir of [claudeA, claudeH, claudeB]) expect(read(join(dir, "gone.md"))).toBeNull();
    g(mirror, "merge-base", "--is-ancestor", m1, "main");
  });
});
