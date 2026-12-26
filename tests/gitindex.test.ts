import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { trackedStatus, trackedStatusSync } from "../src/fsedit.js";
import { clearIndexViews, indexCacheDir, indexKey, indexStamp, indexView } from "../src/gitindex.js";
import { trackedPaths } from "../src/worktrees.js";
import { git, tempDir } from "./helpers/git.js";
import { gitBin } from "../src/git.js";

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function fixture() {
  const repo = tempDir();
  git(repo, "init", "-q", "-b", "main");
  for (const f of ["a.txt", "sub/b.txt", "skip.txt", "u.txt"]) write(join(repo, f), `${f}\n`);
  git(repo, "add", "a.txt", "sub/b.txt", "skip.txt");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "update-index", "--skip-worktree", "skip.txt");
  const wt = join(tempDir(), "wt");
  git(repo, "worktree", "add", "-q", "-b", "side", wt);
  return { repo, wt };
}

const rel = (dir: string, path: string) => relative(dir, path).split(sep).join("/");
const raw = (dir: string, args: string[]) => spawnSync(gitBin(), args, { cwd: dir, encoding: "utf8", windowsHide: true });

// What each caller asked git before the view; `entry` is the path's own index line, empty for a folder.
function direct(dir: string, path: string) {
  const r = raw(dir, ["--literal-pathspecs", "ls-files", "-s", "-v", "-z", "--", rel(dir, path)]);
  const u = raw(dir, ["ls-files", "--error-unmatch", "--", rel(dir, path)]);
  const first = r.stdout.split("\0")[0] ?? "";
  return {
    tracked: r.status === 0 ? r.stdout.length > 0 : null,
    entry: r.status === 0 ? (first.endsWith(`\t${rel(dir, path)}`) ? first : "") : null,
    status: u.status === 0 ? "tracked" : u.status === 1 || /not a git repository/i.test(u.stderr) ? "untracked" : "unknown",
  };
}

async function viewed(dir: string, path: string) {
  const at = await indexView(dir);
  const key = at && indexKey(at, rel(dir, path));
  const e = at && key !== null ? at.view.entries.get(key) : undefined;
  const tracked = await trackedPaths(dir, [path]);
  return {
    tracked: tracked === null ? null : tracked.has(path),
    // Where the view declines, overlay asks git itself.
    entry: at === null || key === null ? direct(dir, path).entry : e ? `${e.tag} ${e.mode} ${e.blob} ${e.stage}\t${rel(dir, path)}` : "",
    status: await trackedStatus(path),
  };
}

describe("index view", () => {
  it("answers as git does for tracked, untracked, folder, skip-worktree, linked-worktree and outside paths", async () => {
    const { repo, wt } = fixture();
    const outside = tempDir();
    write(join(outside, "free.txt"), "x\n");
    const cases: [string, string][] = [
      [repo, join(repo, "a.txt")],
      [repo, join(repo, "u.txt")],
      [repo, join(repo, "sub")],
      [repo, join(repo, "sub", "b.txt")],
      [repo, join(repo, "skip.txt")],
      [join(repo, "sub"), join(repo, "sub", "b.txt")],
      // From inside .git, git reads the pathspec from the top, so this names the tracked a.txt.
      [join(repo, ".git", "hooks"), join(repo, ".git", "hooks", "a.txt")],
      [wt, join(wt, "a.txt")],
      [wt, join(wt, "skip.txt")],
      [outside, join(outside, "free.txt")],
    ];
    for (const [dir, path] of cases) {
      const want = direct(dir, path);
      expect({ path, ...(await viewed(dir, path)) }).toEqual({ path, ...want });
      expect(trackedStatusSync(path)).toBe(want.status);
    }
    // git matches pathspecs case-sensitively even where the filesystem does not.
    expect(direct(repo, join(repo, "A.TXT")).tracked).toBe(false);
    expect(await trackedPaths(repo, [join(repo, "A.TXT")])).toEqual(new Set());
    expect((await indexView(repo))!.view.entries.get("skip.txt")!.tag).toBe("S");
    expect(await indexView(outside)).toBeNull();
    expect(await indexView(join(repo, ".git", "hooks"))).toBeNull();
  });

  it("sees changes git makes outside the process on the next lookup", async () => {
    const { repo } = fixture();
    const [a, u, b] = [join(repo, "a.txt"), join(repo, "u.txt"), join(repo, "sub", "b.txt")];
    expect(await trackedPaths(repo, [a, u])).toEqual(new Set([a]));
    git(repo, "add", "u.txt");
    git(repo, "rm", "-q", "--cached", "a.txt");
    expect(await trackedPaths(repo, [a, u])).toEqual(new Set([u]));
    expect(trackedStatusSync(a)).toBe("untracked");
    git(repo, "update-index", "--skip-worktree", "sub/b.txt");
    expect((await indexView(repo))!.view.entries.get("sub/b.txt")!.tag).toBe("S");
    git(repo, "update-index", "--no-skip-worktree", "sub/b.txt");
    expect((await indexView(repo))!.view.entries.get("sub/b.txt")!.tag).toBe("H");
    expect(await trackedStatus(b)).toBe("tracked");
  });

  it("answers as git does in a repo where nothing was ever added, and sees the first add", async () => {
    const repo = tempDir();
    git(repo, "init", "-q", "-b", "main");
    write(join(repo, "sub", "b.txt"), "b\n");
    const b = join(repo, "sub", "b.txt");
    for (const path of [b, join(repo, "sub")]) {
      expect({ path, ...(await viewed(repo, path)) }).toEqual({ path, ...direct(repo, path) });
      expect(trackedStatusSync(path)).toBe("untracked");
    }
    git(repo, "add", "sub/b.txt");
    expect({ path: b, ...(await viewed(repo, b)) }).toEqual({ path: b, ...direct(repo, b) });
    expect(await trackedPaths(repo, [b])).toEqual(new Set([b]));
  });

  it("gives no view over the size cap, and callers still get git's answer", async () => {
    const { repo } = fixture();
    expect(await indexView(repo, { maxBytes: 16 })).toBeNull();
    const [a, u] = [join(repo, "a.txt"), join(repo, "u.txt")];
    expect(await trackedPaths(repo, [a, u])).toEqual(new Set([a]));
    expect(await trackedStatus(a)).toBe("tracked");
    expect(await trackedStatus(u)).toBe("untracked");
  });

  it("ignores and replaces an empty or truncated disk cache entry for a non-empty index", async () => {
    const { repo } = fixture();
    const idx = join(realpathSync.native(repo), ".git", "index");
    const stamp = indexStamp(repo)!;
    const cacheFile = join(indexCacheDir(), createHash("sha256").update(idx).digest("hex"));
    mkdirSync(dirname(cacheFile), { recursive: true });

    const single = raw(repo, ["ls-files", "-s", "-v", "-z", "--", "a.txt"]).stdout;
    for (const bad of ["", single.slice(0, -1), single]) {
      clearIndexViews();
      writeFileSync(cacheFile, gzipSync(`${stamp}\n${bad}`));
      const at = await indexView(repo, { save: true });
      expect(at?.view.entries.has("a.txt")).toBe(true);
      expect(at?.view.entries.has("sub/b.txt")).toBe(true);
      expect(await trackedStatus(join(repo, "a.txt"))).toBe("tracked");
      const healed = gunzipSync(readFileSync(cacheFile)).toString("utf8");
      expect(healed.startsWith(`${stamp}\n`)).toBe(true);
      expect(healed.endsWith("\0")).toBe(true);
      expect(healed).toContain("sub/b.txt\0");
    }
  });

  it("caches a legitimately empty index and a conflicted multi-stage index", async () => {
    const emptyRepo = tempDir();
    git(emptyRepo, "init", "-q", "-b", "main");
    write(join(emptyRepo, "a.txt"), "a\n");
    git(emptyRepo, "add", "a.txt");
    git(emptyRepo, "rm", "-q", "--cached", "a.txt");
    clearIndexViews();
    const emptyAt = await indexView(emptyRepo, { save: true });
    expect(emptyAt?.view.entries.size).toBe(0);
    clearIndexViews();
    expect((await indexView(emptyRepo))?.view.entries.size).toBe(0);

    const conflictRepo = tempDir();
    git(conflictRepo, "init", "-q", "-b", "main");
    write(join(conflictRepo, "x.txt"), "base\n");
    git(conflictRepo, "add", "x.txt");
    git(conflictRepo, "commit", "-q", "-m", "base");
    git(conflictRepo, "checkout", "-q", "-b", "side");
    write(join(conflictRepo, "x.txt"), "side\n");
    git(conflictRepo, "commit", "-aq", "-m", "side");
    git(conflictRepo, "checkout", "-q", "main");
    write(join(conflictRepo, "x.txt"), "main\n");
    git(conflictRepo, "commit", "-aq", "-m", "main");
    raw(conflictRepo, ["merge", "side"]);
    clearIndexViews();
    const conflicted = await indexView(conflictRepo, { save: true });
    expect(conflicted?.view.entries.has("x.txt")).toBe(true);
    clearIndexViews();
    expect((await indexView(conflictRepo))?.view.entries.has("x.txt")).toBe(true);
  });
});
