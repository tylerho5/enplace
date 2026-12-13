import { mkdirSync, utimesSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { branchState, classifyRemote, commitAndPush, pull, remoteMoved, remoteReasonLine, withLock } from "../src/repo.js";
import { NAME } from "../src/name.js";
import { denyPublickey, git, tempDir } from "./helpers/git.js";

function setup() {
  const root = tempDir();
  const remote = join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  const clone = (name: string) => {
    const dir = join(root, name);
    git(root, "clone", "-q", remote, dir);
    git(dir, "config", "user.name", name);
    git(dir, "config", "user.email", `${name}@example.com`);
    git(dir, "checkout", "-q", "-B", "main");
    return dir;
  };
  const a = clone("a");
  writeFileSync(join(a, "enplace.toml"), "# seed\n");
  git(a, "add", "-A");
  git(a, "commit", "-q", "-m", "seed");
  git(a, "push", "-q", "-u", "origin", "main");
  const b = clone("b");
  return { root, remote, a, b };
}

const write = (dir: string, file: string, text: string) => writeFileSync(join(dir, file), text);

describe("pull", () => {
  it("fast-forwards when the remote has new commits", async () => {
    const { a, b } = setup();
    write(a, "x.txt", "x");
    await commitAndPush(a, "add x");
    expect((await pull(b)).state).toBe("ok");
    expect(existsSync(join(b, "x.txt"))).toBe(true);
  });

  it("reports ahead when only local commits exist", async () => {
    const { a } = setup();
    git(a, "commit", "-q", "--allow-empty", "-m", "local");
    expect((await pull(a)).state).toBe("ahead");
  });

  it("reports diverged without merging", async () => {
    const { a, b } = setup();
    write(a, "x.txt", "x");
    await commitAndPush(a, "add x");
    write(b, "y.txt", "y");
    git(b, "add", "-A");
    git(b, "commit", "-q", "-m", "local y");
    const head = git(b, "rev-parse", "HEAD");
    expect((await pull(b)).state).toBe("diverged");
    expect(git(b, "rev-parse", "HEAD")).toBe(head);
  });

  it("names a local edit git hides with skip-worktree when the remote changes that file", async () => {
    const { a, b } = setup();
    write(b, "enplace.toml", "# mine\n");
    git(b, "update-index", "--skip-worktree", "enplace.toml");
    write(a, "enplace.toml", "# theirs\n");
    await commitAndPush(a, "theirs");
    const head = git(b, "rev-parse", "HEAD");
    expect(await pull(b)).toEqual({ state: "flagged", files: ["enplace.toml"] });
    expect(git(b, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(b, "enplace.toml"), "utf8")).toBe("# mine\n");
  });

  it("dirty clone skips pull, reports", async () => {
    const { a, b } = setup();
    write(a, "x.txt", "x");
    await commitAndPush(a, "add x");
    write(b, "enplace.toml", "# edited\n");
    expect((await pull(b)).state).toBe("dirty");
    expect(existsSync(join(b, "x.txt"))).toBe(false);
  });

  it("dirty clone still fetches, so the remote no longer reads as moved", async () => {
    const { a, b } = setup();
    write(a, "x.txt", "x");
    await commitAndPush(a, "add x");
    write(b, "enplace.toml", "# edited\n");
    expect(await remoteMoved(b)).toBe(true);
    expect((await pull(b)).state).toBe("dirty");
    expect(await remoteMoved(b)).toBe(false);
  });

  it("treats untracked files as dirty but not ignored ones", async () => {
    const { a } = setup();
    write(a, ".gitignore", "ignored.txt\n");
    await commitAndPush(a, "ignore");
    write(a, "ignored.txt", "i");
    expect((await pull(a)).state).toBe("ok");
    write(a, "new.txt", "n");
    expect((await pull(a)).state).toBe("dirty");
  });

  it.each([
    ["a refused connection", "offline"],
    ["a nonexistent path", "fetch_failed"],
    ["an ssh key denial", "fetch_failed"],
  ])("a failed fetch over %s is %s, without throwing", async (n, state) => {
    const { root, a } = setup();
    if (n === "a refused connection") git(a, "remote", "set-url", "origin", "http://127.0.0.1:9/x.git");
    if (n === "a nonexistent path") git(a, "remote", "set-url", "origin", join(root, "missing.git"));
    if (n === "an ssh key denial") denyPublickey(root, a);
    const r = await pull(a, { timeoutMs: 3000 });
    expect(r.state).toBe(state);
    expect(r.detail).toBeTruthy();
  });
});

describe("commitAndPush", () => {
  it("commits and pushes to the remote", async () => {
    const { a, remote } = setup();
    write(a, "x.txt", "x");
    const r = await commitAndPush(a, "add x");
    expect(r.pushed).toBe(true);
    expect(git(remote, "rev-parse", "main")).toBe(r.commit);
  });

  it("makes no empty commit when nothing changed", async () => {
    const { a } = setup();
    const head = git(a, "rev-parse", "HEAD");
    expect(await commitAndPush(a, "noop")).toEqual({ commit: head, pushed: true });
    expect(git(a, "rev-parse", "HEAD")).toBe(head);
  });

  it("limits staging to the given paths", async () => {
    const { a } = setup();
    write(a, "one.txt", "1");
    write(a, "two.txt", "2");
    await commitAndPush(a, "one", ["one.txt"]);
    expect(git(a, "status", "--porcelain")).toBe("?? two.txt");
  });

  it("stages nothing for an empty path list and still pushes earlier commits", async () => {
    const { a, remote } = setup();
    write(a, "x.txt", "x");
    git(a, "add", "x.txt");
    git(a, "commit", "-qm", "earlier");
    write(a, "y.txt", "y");
    const r = await commitAndPush(a, "nothing new", []);
    expect(r.pushed).toBe(true);
    expect(git(remote, "rev-parse", "main")).toBe(git(a, "rev-parse", "HEAD"));
    expect(git(a, "status", "--porcelain")).toBe("?? y.txt");
  });

  it("rejected push is rebased onto the remote and retried", async () => {
    const { a, b, remote } = setup();
    write(a, "fa.txt", "a");
    await commitAndPush(a, `${NAME}: from a`);
    write(b, "fb.txt", "b");
    const r = await commitAndPush(b, `${NAME}: from b`);
    expect(r.pushed).toBe(true);
    const files = git(remote, "ls-tree", "-r", "--name-only", "main").split("\n");
    expect(files).toEqual(expect.arrayContaining(["fa.txt", "fb.txt"]));
  });

  it("two clones pushing at once: second retries and succeeds", async () => {
    const { a, b, remote } = setup();
    write(a, "fa.txt", "a");
    write(b, "fb.txt", "b");
    const [ra, rb] = await Promise.all([commitAndPush(a, `${NAME}: from a`), commitAndPush(b, `${NAME}: from b`)]);
    expect(ra.pushed).toBe(true);
    expect(rb.pushed).toBe(true);
    const files = git(remote, "ls-tree", "-r", "--name-only", "main").split("\n");
    expect(files).toEqual(expect.arrayContaining(["fa.txt", "fb.txt"]));
  });

  it("aborts the rebase and reports when the retry conflicts", async () => {
    const { a, b, remote } = setup();
    write(a, "enplace.toml", "a\n");
    await commitAndPush(a, `${NAME}: a edit`);
    write(b, "enplace.toml", "b\n");
    const r = await commitAndPush(b, `${NAME}: b edit`);
    expect(r.pushed).toBe(false);
    expect(r.reason).toMatch(/conflict/i);
    expect(existsSync(join(b, ".git", "rebase-merge"))).toBe(false);
    expect(git(b, "rev-parse", "HEAD")).toBe(r.commit);
    expect(git(remote, "show", "main:enplace.toml")).toBe("a");
  });

  it("returns pushed false when offline", async () => {
    const { root, a } = setup();
    git(a, "remote", "set-url", "origin", join(root, "missing.git"));
    write(a, "x.txt", "x");
    const r = await commitAndPush(a, "add x");
    expect(r.pushed).toBe(false);
    expect(r.reason).toBeTruthy();
  });

  it.each([
    ["fails clearly when no identity is configured", {}, null],
    ["commits with an identity set only in the environment", { GIT_AUTHOR_NAME: "env", GIT_AUTHOR_EMAIL: "e@x", GIT_COMMITTER_NAME: "env", GIT_COMMITTER_EMAIL: "e@x" }, "env"],
  ])("%s", async (_n, identity: Record<string, string>, author) => {
    const { a } = setup();
    git(a, "config", "--unset", "user.name");
    git(a, "config", "--unset", "user.email");
    write(a, "x.txt", "x");
    const saved = { ...process.env };
    const home = tempDir();
    for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[k];
    Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: join(home, "none"), GIT_CONFIG_NOSYSTEM: "1" }, identity);
    try {
      if (author === null) await expect(commitAndPush(a, "add x")).rejects.toThrow(/identity|user\.name/i);
      else {
        await commitAndPush(a, "add x");
        expect(git(a, "log", "-1", "--format=%an")).toBe(author);
      }
    } finally {
      process.env = saved;
    }
  });
});

describe("withLock", () => {
  const lockDir = () => join(tempDir(), "cfg");

  it("runs fn and releases the lock", async () => {
    const dir = lockDir();
    expect(await withLock(async () => 42, { dir })).toBe(42);
    expect(existsSync(join(dir, "sync.lock"))).toBe(false);
  });

  it("lock held → busy, caller exits quietly", async () => {
    const dir = lockDir();
    let inner: unknown;
    let calls = 0;
    await withLock(async () => {
      inner = await withLock(async () => void calls++, { dir });
    }, { dir });
    expect(inner).toBe("busy");
    expect(calls).toBe(0);
  });

  it("replaces a stale lock and runs", async () => {
    const dir = lockDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "sync.lock");
    writeFileSync(file, JSON.stringify({ pid: 999999, machine: "x", at: Date.now() - 11 * 60_000, owner: "old" }));
    expect(await withLock(async () => readFileSync(file, "utf8"), { dir })).toContain('"pid"');
    expect(existsSync(file)).toBe(false);
  });

  it("two takers of the same stale lock: fn runs once", async () => {
    const dir = lockDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sync.lock"), JSON.stringify({ pid: 999999, machine: "x", at: Date.now() - 11 * 60_000, owner: "old" }));
    let calls = 0;
    const run = () => withLock(async () => { calls++; await new Promise((r) => setTimeout(r, 50)); }, { dir });
    const results = await Promise.all([run(), run()]);
    expect(calls).toBe(1);
    expect(results).toContain("busy");
  });

  it("treats an unreadable lock as stale by mtime", async () => {
    const dir = lockDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "sync.lock");
    writeFileSync(file, "garbage");
    expect(await withLock(async () => "ran", { dir })).toBe("busy");
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(file, old, old);
    expect(await withLock(async () => "ran", { dir })).toBe("ran");
  });

  it("releases when fn throws, and does not remove a lock it no longer owns", async () => {
    const dir = lockDir();
    await expect(withLock(async () => { throw new Error("boom"); }, { dir })).rejects.toThrow("boom");
    expect(existsSync(join(dir, "sync.lock"))).toBe(false);
    await withLock(async () => writeFileSync(join(dir, "sync.lock"), JSON.stringify({ owner: "other", at: Date.now() })), { dir });
    expect(existsSync(join(dir, "sync.lock"))).toBe(true);
  });
});

describe("classifyRemote", () => {
  it.each([
    ["non-fast-forward", " ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs to 'o'", "non_fast_forward"],
    ["rebase conflict on retry", "rebase conflict while retrying push: CONFLICT (content)", "non_fast_forward"],
    ["hook declined", " ! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs to 'o'", "push_rejected"],
    ["auth", "remote: Permission to o/r.git denied.\nfatal: unable to access 'https://github.com/o/r/': The requested URL returned error: 403", "push_auth"],
    ["ssh key", "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", "push_auth"],
    ["dns", "fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com", "offline"],
    ["local path missing", "fatal: '/x/gone.git' does not appear to be a git repository\nfatal: Could not read from remote repository.", "push_rejected"],
    ["ssh repo not found", "ERROR: Repository not found.\nfatal: Could not read from remote repository.", "push_rejected"],
    ["deploy key denied", "ERROR: Permission to o/r.git denied to deploy key.\nfatal: Could not read from remote repository.", "push_auth"],
    ["host key", "Host key verification failed.\nfatal: Could not read from remote repository.", "push_auth"],
    ["https ssl", "fatal: unable to access 'https://h/o/r/': SSL certificate problem: unable to get local issuer certificate", "push_rejected"],
    ["https 5xx", "fatal: unable to access 'https://h/o/r/': The requested URL returned error: 502", "push_rejected"],
    ["bare read failure", "fatal: Could not read from remote repository.", "push_rejected"],
    ["connection refused", "fatal: unable to access 'http://127.0.0.1:9/x.git/': Failed to connect to 127.0.0.1 port 9 after 0 ms: Connection refused", "offline"],
    ["ssh unresolvable", "ssh: Could not resolve hostname nohost.invalid: nodename nor servname provided, or not known\nfatal: Could not read from remote repository.", "offline"],
    ["curl connect", "fatal: unable to access 'http://127.0.0.1:9/x.git/': Failed to connect to 127.0.0.1 port 9 after 0 ms: Couldn't connect to server", "offline"],
    ["no route", "ssh: connect to host 10.255.255.1 port 22: No route to host", "offline"],
    ["host down", "ssh: connect to host hub.local port 22: Host is down\nfatal: Could not read from remote repository.", "offline"],
    ["network down", "ssh: connect to host hub port 22: Network is down", "offline"],
    ["connection reset", "kex_exchange_identification: read: Connection reset by peer\nfatal: Could not read from remote repository.", "offline"],
    ["ssh connect timeout", "ssh: connect to host hub port 22: Connection timed out", "offline"],
    ["operation timeout", "ssh: connect to host hub port 22: Operation timed out", "offline"],
    ["git timeout", "timed out", "offline"],
    ["unrecognized", "error: failed to push some refs to 'o'", "push_rejected"],
  ])("%s", (_name, reason, kind) => {
    expect(classifyRemote(reason)).toBe(kind);
    expect(remoteReasonLine(reason)).not.toContain("\n");
  });
});

describe("branchState", () => {
  it("reads head, upstream and ahead/behind from a configured upstream", async () => {
    const { a, b } = setup();
    write(a, "x.md", "x\n");
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "x");
    git(a, "push", "-q");
    git(b, "fetch", "-q");
    git(b, "commit", "-q", "--allow-empty", "-m", "local");
    expect(await branchState(b)).toEqual({ head: git(b, "rev-parse", "HEAD"), upstream: "origin/main", ahead: 1, behind: 1, hasUpstream: true });
  });

  it("guesses origin/<branch> when none is configured, and says push has no upstream", async () => {
    const { b } = setup();
    git(b, "branch", "--unset-upstream");
    git(b, "commit", "-q", "--allow-empty", "-m", "local");
    expect(await branchState(b)).toMatchObject({ upstream: "origin/main", ahead: 1, behind: 0, hasUpstream: false });
  });

  it("reads an upstream whose remote branch is gone as none", async () => {
    const { b } = setup();
    git(b, "checkout", "-q", "-b", "topic");
    git(b, "push", "-q", "-u", "origin", "topic");
    git(b, "push", "-q", "origin", "--delete", "topic");
    expect(await branchState(b)).toMatchObject({ upstream: null, ahead: 0, behind: 0, hasUpstream: false });
  });
});
