import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { merge3, mergeFetched, mergeIndex, preferOurs, type ConflictInput, type Resolution } from "../../src/memory/merge.js";
import { fromTemplate, tempDir } from "../helpers/git.js";
import { gitBin } from "../../src/git.js";

const g = (cwd: string, ...args: string[]) =>
  execFileSync(gitBin(), args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();

describe("merge3 and preferOurs", () => {
  it("merges non-overlapping line edits and reports false on overlapping conflicts", async () => {
    const base = "a\nb\nc\nd\ne\n";
    expect(await merge3(base, "A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\n")).toEqual({ ok: true, text: "A\nb\nc\nd\nE\n" });
    expect(await merge3(base, "A1\nb\nc\nd\ne\n", "A2\nb\nc\nd\ne\n")).toEqual({ ok: false });
  });

  it("orders timestamps at one-second resolution and breaks ties deterministically by device", () => {
    expect(preferOurs(2000, 1000, "a", "z")).toBe(true);
    expect(preferOurs(1000, 2000, "z", "a")).toBe(false);
    expect(preferOurs(1500, 1900, "win", "mac")).toBe(true);
    expect(preferOurs(1500, 1900, "mac", "win")).toBe(false);
    expect(preferOurs(NaN, 1000, "z", "a")).toBe(false);
  });
});

describe("mergeIndex", () => {
  it.each([
    ["drops an exact duplicate", "- [A](a.md)\n- [B](b.md)\n", "- [B](b.md)\n", ["a.md", "b.md"], "- [A](a.md)\n- [B](b.md)\n"],
    ["adds a line only in theirs", "- [A](a.md)\n", "- [A](a.md)\n- [C](c.md)\n", ["a.md", "c.md"], "- [A](a.md)\n- [C](c.md)\n"],
    ["drops a line whose file is gone", "- [A](a.md)\n- [B](b.md)\n", "- [A](a.md)\n", ["a.md"], "- [A](a.md)\n"],
    ["keeps headings and link-less lines", "# Memory\n\n* note\n- [A](a.md)\n", "- [A](a.md)\n", ["a.md"], "# Memory\n\n* note\n- [A](a.md)\n"],
  ])("%s", (_n, ours, theirs, existing, want) => {
    expect(mergeIndex(ours, theirs, new Set(existing))).toBe(want);
  });
});

describe("mergeIndex stability", () => {
  const head = "# Memory\n\n## Prefs\n- [A](a.md)\n";
  const tail = "\n## Tools\n- [T](t.md)\n";
  it.each([
    ["sectioned indexes with one new entry each", `${head}- [B](b.md)\n${tail}`, `${head}- [C](c.md)\n${tail}`],
    ["extra trailing blank lines", `${head}${tail}\n\n`, `${head}- [C](c.md)\n${tail}\n`],
  ])("%s", (_n, a, b) => {
    const all = new Set(["a.md", "b.md", "c.md", "t.md"]);
    const m1 = mergeIndex(a, b, all);
    expect(m1).not.toMatch(/\n\n\n/);
    expect(m1.endsWith("\n") && !m1.endsWith("\n\n")).toBe(true);
    const m2 = mergeIndex(b, a, all);
    expect(mergeIndex(m1, m2, all)).toBe(m1);
    expect(mergeIndex(m1, a, all)).toBe(m1);
  });
});

describe("mergeFetched", () => {
  let root: string;
  let a: string;
  let b: string;
  const dir = "claude/github.com%2Fo%2Fr";
  const put = (clone: string, rel: string, body: string | Buffer) => {
    const p = join(clone, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  };
  const commit = (clone: string, msg: string, push = false) => {
    g(clone, "add", "-A");
    g(clone, "commit", "-q", "-m", msg);
    if (push) g(clone, "push", "-q", "origin", "main");
  };
  const merge = (resolve: (c: ConflictInput) => Promise<Resolution>, fallback = (_c: ConflictInput) => ".conflicts/x.md") => {
    g(a, "fetch", "-q", "origin");
    return mergeFetched(a, "origin/main", resolve, fallback);
  };
  const never = vi.fn(async (): Promise<Resolution> => ({ kind: "fallback", reason: "unused" }));

  beforeEach(() => {
    never.mockClear();
    root = tempDir();
    fromTemplate(JSON.stringify(["memory-merge", dir]), root, (d) => {
      const bare = join(d, "bare.git");
      g(d, "init", "-q", "--bare", "-b", "main", bare);
      const seed = join(d, "seed");
      g(d, "init", "-q", "-b", "main", seed);
      g(seed, "remote", "add", "origin", bare);
      g(seed, "config", "user.name", "seed");
      g(seed, "config", "user.email", "s@e.com");
      put(seed, `${dir}/fact.md`, "base\n");
      put(seed, `${dir}/other.md`, "other\n");
      put(seed, `${dir}/MEMORY.md`, "- [Fact](fact.md)\n- [Other](other.md)\n");
      commit(seed, "seed", true);
      for (const name of ["a", "b"]) g(d, "clone", "-q", "-c", `user.name=${name}`, "-c", `user.email=${name}@e.com`, bare, join(d, name));
    });
    [a, b] = [join(root, "a"), join(root, "b")];
    for (const repo of [join(root, "seed"), a, b]) g(repo, "remote", "set-url", "origin", join(root, "bare.git"));
  });

  it("sends a fact edited on both sides to the resolver and commits its output", async () => {
    put(a, `${dir}/fact.md`, "ours\n");
    commit(a, "a edit");
    put(b, `${dir}/fact.md`, "theirs\n");
    commit(b, "b edit", true);
    const resolve = vi.fn(async (): Promise<Resolution> => ({ kind: "merged", text: "both\n" }));
    const r = await merge(resolve);
    expect(resolve).toHaveBeenCalledTimes(1);
    const input = (resolve.mock.calls[0] as unknown as [ConflictInput])[0];
    expect(input).toMatchObject({
      store: "claude", key: "github.com/o/r", file: "fact.md",
      base: "base\n", ours: "ours\n", theirs: "theirs\n", oursDevice: "a", theirsDevice: "b",
    });
    expect(input.oursTime).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(readFileSync(join(a, dir, "fact.md"), "utf8")).toBe("both\n");
    expect(r.resolved).toEqual([`${dir}/fact.md`]);
    expect(g(a, "log", "-1", "--format=%s")).toBe("enplace: memory merge from origin/main");
    expect(g(a, "status", "--porcelain")).toBe("");
    expect(g(a, "rev-parse", "HEAD")).toBe(r.commit);
  });

  it("lists the path a fallback wrote", async () => {
    put(a, `${dir}/fact.md`, "ours\n");
    commit(a, "a edit");
    put(b, `${dir}/fact.md`, "theirs\n");
    commit(b, "b edit", true);
    const fallback = vi.fn((c: ConflictInput) => {
      put(a, `.conflicts/claude/${c.key.replace(/\//g, "%2F")}/fact.md.b.1.md`, c.theirs ?? "");
      put(a, `${dir}/fact.md`, c.ours ?? "");
      return `.conflicts/claude/${c.key.replace(/\//g, "%2F")}/fact.md.b.1.md`;
    });
    const r = await merge(async () => ({ kind: "fallback", reason: "timeout" }), fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(r.fellBack).toEqual([".conflicts/claude/github.com%2Fo%2Fr/fact.md.b.1.md"]);
    expect(g(a, "ls-files", ".conflicts")).toContain("fact.md.b.1.md");
    expect(g(a, "status", "--porcelain")).toBe("");
  });

  it("keeps an edit over a concurrent delete without asking the resolver", async () => {
    put(a, `${dir}/fact.md`, "ours\n");
    commit(a, "a edit");
    g(b, "rm", "-q", `${dir}/fact.md`);
    commit(b, "b delete", true);
    const r = await merge(never);
    expect(never).not.toHaveBeenCalled();
    expect(readFileSync(join(a, dir, "fact.md"), "utf8")).toBe("ours\n");
    expect(r.resolved).toEqual([`${dir}/fact.md`]);
    expect(r.fellBack).toEqual([]);
    expect(g(a, "status", "--porcelain")).toBe("");
  });

  it("merges MEMORY.md mechanically without calling the resolver", async () => {
    put(a, `${dir}/mine.md`, "m\n");
    put(a, `${dir}/MEMORY.md`, "- [Fact](fact.md)\n- [Other](other.md)\n- [Mine](mine.md)\n");
    commit(a, "a index");
    put(b, `${dir}/theirs.md`, "t\n");
    put(b, `${dir}/MEMORY.md`, "- [Fact](fact.md)\n- [Other](other.md)\n- [Theirs](theirs.md)\n");
    commit(b, "b index", true);
    await merge(never);
    expect(never).not.toHaveBeenCalled();
    expect(readFileSync(join(a, dir, "MEMORY.md"), "utf8")).toBe(
      "- [Fact](fact.md)\n- [Other](other.md)\n- [Mine](mine.md)\n- [Theirs](theirs.md)\n",
    );
  });

  it("drops index lines for a file deleted on the other side", async () => {
    put(a, `${dir}/MEMORY.md`, "- [Fact](fact.md)\n- [Other](other.md)\n- [New](new.md)\n");
    put(a, `${dir}/new.md`, "n\n");
    commit(a, "a index");
    g(b, "rm", "-q", `${dir}/other.md`);
    put(b, `${dir}/MEMORY.md`, "- [Fact](fact.md)\n");
    commit(b, "b drop", true);
    await merge(never);
    expect(readFileSync(join(a, dir, "MEMORY.md"), "utf8")).toBe("- [Fact](fact.md)\n- [New](new.md)\n");
  });

  it("takes the other side when one deleted MEMORY.md", async () => {
    put(a, `${dir}/MEMORY.md`, "- [Fact](fact.md)\n- [A](a.md)\n- [Gone](gone.md)\n");
    put(a, `${dir}/a.md`, "x\n");
    commit(a, "a index");
    g(b, "rm", "-q", `${dir}/MEMORY.md`);
    commit(b, "b delete", true);
    await merge(never);
    expect(never).not.toHaveBeenCalled();
    expect(readFileSync(join(a, dir, "MEMORY.md"), "utf8")).toBe("- [Fact](fact.md)\n- [A](a.md)\n");
  });

  it.each([
    ["a conflict outside a project folder, beside it", "memory.toml", Buffer.from("ours = 1\n"), Buffer.from("theirs = 1\n"),
      (sha: string) => new RegExp(`^memory\\.toml\\.${sha.slice(0, 12)}\\.theirs$`)],
    ["a binary fact, under .conflicts", `${dir}/img.bin`, Buffer.from([0, 0xff, 0xfe, 1]), Buffer.from([0, 0xc3, 0x28, 2]),
      () => /^\.conflicts\/claude\/github\.com%2Fo%2Fr\/img\.bin\.b\.\d{8}T\d{6}Z\.md$/],
  ])("keeps ours byte for byte and writes theirs for %s", async (_n, path, ours, theirs, where) => {
    put(a, path, ours);
    commit(a, "a");
    put(b, path, theirs);
    commit(b, "b", true);
    const r = await merge(never);
    expect(never).not.toHaveBeenCalled();
    const copy = r.fellBack[0]!;
    expect(r.fellBack).toEqual([expect.stringMatching(where(g(a, "rev-parse", "origin/main")))]);
    expect(readFileSync(join(a, path))).toEqual(ours);
    expect(readFileSync(join(a, copy))).toEqual(theirs);
    expect(g(a, "status", "--porcelain")).toBe("");
  });

  it("merges a store's own index file mechanically and sends a MEMORY.md fact there to the resolver", async () => {
    for (const [clone, line] of [[a, "- [A](fact.md)"], [b, "- [B](other.md)"]] as const) {
      put(clone, `${dir}/INDEX.md`, `${line}\n`);
      put(clone, `${dir}/MEMORY.md`, `${line} as a fact\n`);
      commit(clone, clone, clone === b);
    }
    const resolve = vi.fn(async (): Promise<Resolution> => ({ kind: "merged", text: "fact\n" }));
    g(a, "fetch", "-q", "origin");
    await mergeFetched(a, "origin/main", resolve, () => "", { claude: "INDEX.md" });
    expect(resolve.mock.calls.map((c) => (c as unknown as [ConflictInput])[0].file)).toEqual(["MEMORY.md"]);
    expect(readFileSync(join(a, dir, "INDEX.md"), "utf8")).toBe("- [A](fact.md)\n- [B](other.md)\n");
  });

  it("merges files in different projects plainly", async () => {
    put(a, "claude/github.com%2Fo%2Fx/one.md", "1\n");
    commit(a, "a");
    put(b, "claude/github.com%2Fo%2Fy/two.md", "2\n");
    commit(b, "b", true);
    const r = await merge(never);
    expect(never).not.toHaveBeenCalled();
    expect(r).toMatchObject({ resolved: [], fellBack: [] });
    expect(existsSync(join(a, "claude/github.com%2Fo%2Fy/two.md"))).toBe(true);
    expect(g(a, "log", "-1", "--format=%s")).toBe("enplace: memory merge from origin/main");
  });

  it("fast-forwards when local has no new commits", async () => {
    put(b, `${dir}/new.md`, "n\n");
    commit(b, "b", true);
    const r = await merge(never);
    expect(r).toMatchObject({ resolved: [], fellBack: [] });
    expect(g(a, "rev-parse", "HEAD")).toBe(g(b, "rev-parse", "HEAD"));
    expect(r.commit).toBe(g(a, "rev-parse", "HEAD"));
  });

  it("aborts the merge when the resolver throws", async () => {
    put(a, `${dir}/fact.md`, "ours\n");
    commit(a, "a edit");
    put(b, `${dir}/fact.md`, "theirs\n");
    commit(b, "b edit", true);
    const head = g(a, "rev-parse", "HEAD");
    await expect(merge(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(g(a, "rev-parse", "HEAD")).toBe(head);
    expect(existsSync(join(a, ".git/MERGE_HEAD"))).toBe(false);
    expect(readFileSync(join(a, dir, "fact.md"), "utf8")).toBe("ours\n");
  });
});
