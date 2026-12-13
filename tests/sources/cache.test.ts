import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changedSkillFolders, commitsBehind, ensurePinTree, fetchSource, pinTree, pruneTrees, scanSkills, sourceRoot } from "../../src/sources/cache.js";
import { git, tempDir } from "../helpers/git.js";
import { makeUpstream } from "../helpers/upstream.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_SSH_COMMAND", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  delete process.env.GIT_SSH_COMMAND;
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const FILES = {
  "skills/a/SKILL.md": "a v1",
  "skills/cat/b/SKILL.md": "b v1",
  "agents/x.md": "agent",
  "README.md": "readme",
};

function put(tree: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    const path = join(tree, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  }
}

describe("source cache", { timeout: 30_000 }, () => {
  it("fetches, pins and holds a tree while upstream moves", async () => {
    const up = makeUpstream(FILES);
    const head0 = up.head();
    expect(await fetchSource("s", up.url)).toEqual({ state: "ok" });
    const tree = await ensurePinTree("s", head0);
    expect(tree).toBe(pinTree("s", head0));
    expect(readFileSync(join(tree!, "skills/a/SKILL.md"), "utf8")).toBe("a v1");

    up.commit({ "skills/cat/b/SKILL.md": "v2" });
    expect(await fetchSource("s", up.url)).toEqual({ state: "ok" });
    expect(readFileSync(join(tree!, "skills/cat/b/SKILL.md"), "utf8")).toBe("b v1");
    expect(await commitsBehind("s", head0, "main")).toBe(1);
    expect(await changedSkillFolders("s", head0, "main", "skills")).toEqual(["b"]);
  });

  it("keeps two pins side by side", async () => {
    const up = makeUpstream(FILES);
    const head0 = up.head();
    const head1 = up.commit({ "skills/a/SKILL.md": "a v2" });
    await fetchSource("s", up.url);
    const t0 = await ensurePinTree("s", head0);
    const t1 = await ensurePinTree("s", head1);
    expect(readFileSync(join(t0!, "skills/a/SKILL.md"), "utf8")).toBe("a v1");
    expect(readFileSync(join(t1!, "skills/a/SKILL.md"), "utf8")).toBe("a v2");
  });

  it("scans nested skills, picks, duplicates and unsafe names", async () => {
    const up = makeUpstream(FILES);
    await fetchSource("s", up.url);
    const tree = (await ensurePinTree("s", up.head()))!;
    const all = scanSkills(tree, "skills");
    expect([...all.skills.keys()]).toEqual(["a", "b"]);
    expect(all.skills.get("b")).toBe(join(tree, "skills/cat/b"));

    const picked = scanSkills(tree, "skills", ["b", "nope"]);
    expect([...picked.skills.keys()]).toEqual(["b"]);
    expect(picked.missingPicks).toEqual(["nope"]);

    const odd = tempDir();
    put(odd, { "skills/x/dup/SKILL.md": "1", "skills/y/dup/SKILL.md": "2", "skills/bad name/SKILL.md": "3", "skills/ok/SKILL.md": "4" });
    const scan = scanSkills(odd, "skills");
    expect(scan.duplicates).toEqual(["dup"]);
    expect(scan.unsafe).toEqual(["bad name"]);
    expect([...scan.skills.keys()]).toEqual(["ok"]);
  });

  it("returns null for a commit the clone lacks and keeps a tree whose commit vanished", async () => {
    const up = makeUpstream(FILES);
    const head0 = up.head();
    const head1 = up.commit({ "skills/a/SKILL.md": "a v2" });
    await fetchSource("s", up.url);
    expect(await ensurePinTree("s", "f".repeat(40))).toBeNull();
    const tree = await ensurePinTree("s", head1);
    git(up.bare, "update-ref", "refs/heads/main", head0);
    expect(await fetchSource("s", up.url)).toEqual({ state: "ok" });
    expect(await ensurePinTree("s", head1)).toBe(tree);
    expect(existsSync(join(tree!, "skills/a/SKILL.md"))).toBe(true);
  });

  it.each([
    ["a missing path", () => `file://${join(home, "nowhere.git")}`, undefined, "failed"],
    ["a refused key", () => "git@github.com:o/private.git", "deny", "auth"],
  ])("reports %s without throwing", async (_label, url, ssh, state) => {
    if (ssh) {
      const script = join(home, "deny-ssh.sh");
      writeFileSync(script, "#!/bin/sh\necho 'git@github.com: Permission denied (publickey).' >&2\nexit 255\n");
      chmodSync(script, 0o755);
      process.env.GIT_SSH_COMMAND = script;
    }
    const r = await fetchSource("s", url());
    expect(r.state).toBe(state);
  });

  describe("a ref lock left by a killed git, on a branch upstream deleted", () => {
    async function leaveLock(ageMs: number) {
      const up = makeUpstream(FILES);
      git(up.bare, "branch", "probe", "main");
      await fetchSource("s", up.url);
      const lock = join(sourceRoot("s"), "repo.git", "refs", "heads", "probe.lock");
      writeFileSync(lock, `${up.head()}\n`);
      const at = new Date(Date.now() - ageMs);
      utimesSync(lock, at, at);
      git(up.bare, "branch", "-D", "probe");
      return { url: up.url, lock };
    }
    const branches = () => git(join(sourceRoot("s"), "repo.git"), "for-each-ref", "--format=%(refname)", "refs/heads");

    it("is deleted once older than the fetch timeout, and the fetch prunes the branch", async () => {
      const { url, lock } = await leaveLock(3 * 60_000);
      expect(await fetchSource("s", url)).toEqual({ state: "ok" });
      expect(existsSync(lock)).toBe(false);
      expect(branches()).toBe("refs/heads/main");
    });

    it("is kept while a live git could still hold it", async () => {
      const { url, lock } = await leaveLock(0);
      expect((await fetchSource("s", url)).state).toBe("failed");
      expect(existsSync(lock)).toBe(true);
    });
  });

  it("locks pin trees against direct and atomic writes and still prunes them", async () => {
    const up = makeUpstream(FILES);
    const head0 = up.head();
    const head1 = up.commit({ "skills/a/SKILL.md": "a v2" });
    await fetchSource("s", up.url);
    const tree0 = (await ensurePinTree("s", head0))!;
    const target = join(tree0, "skills/a/SKILL.md");

    expect(readFileSync(target, "utf8")).toBe("a v1");
    expect(() => writeFileSync(target, "edited")).toThrow();
    expect(() => writeFileSync(`${target}.tmp`, "edited")).toThrow();
    expect(readFileSync(target, "utf8")).toBe("a v1");

    await ensurePinTree("s", head1);
    const removed = await pruneTrees("s", (tree) => tree === pinTree("s", head1));
    expect(removed).toEqual([tree0]);
    expect(existsSync(tree0)).toBe(false);
  });

  it("prunes only the trees keep rejects", async () => {
    const up = makeUpstream(FILES);
    const head0 = up.head();
    const head1 = up.commit({ "skills/a/SKILL.md": "a v2" });
    await fetchSource("s", up.url);
    await ensurePinTree("s", head0);
    await ensurePinTree("s", head1);
    const removed = await pruneTrees("s", (tree) => tree === pinTree("s", head1));
    expect(removed).toEqual([pinTree("s", head0)]);
    expect(existsSync(pinTree("s", head0))).toBe(false);
    expect(existsSync(pinTree("s", head1))).toBe(true);
    expect(sourceRoot("s").startsWith(home)).toBe(true);
  });
});
