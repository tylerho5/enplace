import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitError, gitBin, gitEnv, runGit } from "../src/git.js";
import { repoIdentity, normalizeRemote } from "../src/identity.js";
import { listWorktrees } from "../src/worktrees.js";
import { git, initRepo, tempDir } from "./helpers/git.js";

describe("git environment", () => {
  it("forces English messages so stderr matching works under any locale", () => {
    expect(gitEnv({ LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", LANGUAGE: "de" })).toMatchObject({ LC_ALL: "C", LANGUAGE: "C" });
  });

  it("strips repo-pinning and identity env vars case-insensitively on Windows", () => {
    const env = gitEnv({ git_dir: "/a", Git_Index_File: "/b", git_work_tree: "/c", git_common_dir: "/d", git_author_name: "x", KEEP: "1" }, true, true, "win32");
    expect(env).not.toHaveProperty("git_dir");
    expect(env).not.toHaveProperty("Git_Index_File");
    expect(env).not.toHaveProperty("git_work_tree");
    expect(env).not.toHaveProperty("git_common_dir");
    expect(env).not.toHaveProperty("git_author_name");
    expect(env.KEEP).toBe("1");
    expect(gitEnv({ git_index_file: "/b", GIT_INDEX_FILE: "/c" }, true, false, "linux")).toMatchObject({ git_index_file: "/b" });
    expect(gitEnv({ git_index_file: "/b", GIT_INDEX_FILE: "/c" }, true, false, "linux")).not.toHaveProperty("GIT_INDEX_FILE");
  });
});

describe("git binary", () => {
  it("on Windows, spawns the first git on PATH by its full path, and looks again when PATH changes", () => {
    const [empty, first, second] = ["empty", "first", "second"].map((d) => join(tempDir(), d));
    for (const d of [empty!, first!, second!]) mkdirSync(d, { recursive: true });
    for (const d of [first!, second!]) writeFileSync(join(d, "git.exe"), "");
    expect(gitBin("win32", `relative;${empty};${first};${second}`)).toBe(join(first!, "git.exe"));
    expect(gitBin("win32", `${empty};${second}`)).toBe(join(second!, "git.exe"));
    expect(gitBin("win32", empty)).toBe("git");
  });

  it("on macOS, skips /usr/bin/git for a git earlier on PATH and looks again when PATH changes", () => {
    const [first, second] = ["first", "second"].map((d) => join(tempDir(), d));
    for (const d of [first!, second!]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "git"), "");
    }
    expect(gitBin("darwin", first!)).toBe(join(first!, "git"));
    expect(gitBin("darwin", second!)).toBe(join(second!, "git"));
  });
});

describe("git failures", () => {
  it("throws GitError when git cannot run, instead of reporting no origin", async () => {
    const dir = initRepo({ origin: "https://github.com/o/r" });
    const bin = join(tempDir(), "no-such-git");
    await expect(repoIdentity(dir, { bin })).rejects.toBeInstanceOf(GitError);
    await expect(listWorktrees(dir, { bin })).rejects.toBeInstanceOf(GitError);
  });

  it("throws GitError on timeout", async () => {
    const opts = { bin: process.execPath, timeoutMs: 200 };
    await expect(runGit(tempDir(), ["-e", "setTimeout(() => {}, 5000)"], opts)).rejects.toBeInstanceOf(GitError);
  });

  it("ends a network command with a GitError when its signal aborts, or is already aborted", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "fetch"), "setTimeout(() => {}, 5000);\n");
    const opts = { bin: process.execPath, timeoutMs: 20_000 };
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    const started = Date.now();
    await expect(runGit(dir, ["fetch"], { ...opts, signal: stop.signal })).rejects.toThrow(/aborted/);
    expect(Date.now() - started).toBeLessThan(4_000);
    await expect(runGit(dir, ["fetch"], { ...opts, signal: stop.signal })).rejects.toBeInstanceOf(GitError);
  });

  it("passes non-interactive env to git", async () => {
    const dump = ["-e", "console.log(JSON.stringify(process.env))"];
    const saved = process.env.GIT_SSH_COMMAND;
    delete process.env.GIT_SSH_COMMAND;
    try {
      const env = JSON.parse((await runGit(tempDir(), dump, { bin: process.execPath })).stdout);
      expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
      process.env.GIT_SSH_COMMAND = "ssh -i mine";
      const own = JSON.parse((await runGit(tempDir(), dump, { bin: process.execPath })).stdout);
      expect(own.GIT_SSH_COMMAND).toBe("ssh -i mine");
    } finally {
      if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = saved;
    }
  });

  it("passes a caller's GIT_SSH_COMMAND to ssh with BatchMode added, and keeps the default without one", async () => {
    const dir = tempDir();
    const out = join(dir, "argv");
    const fake = join(dir, "fake-ssh.sh");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${out}'\nexit 255\n`);
    const saved = process.env.GIT_SSH_COMMAND;
    delete process.env.GIT_SSH_COMMAND;
    try {
      const repo = initRepo({});
      await runGit(repo, ["ls-remote", "somehost:/x.git"], { env: { GIT_SSH_COMMAND: `sh ${fake} -o ConnectTimeout=7` }, timeoutMs: 20_000 });
      const argv = readFileSync(out, "utf8").split("\n");
      expect(argv).toEqual(expect.arrayContaining(["-o", "ConnectTimeout=7", "BatchMode=yes"]));
      expect(argv.indexOf("ConnectTimeout=7")).toBeLessThan(argv.indexOf("BatchMode=yes"));
      expect(gitEnv({}).GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");
    } finally {
      if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = saved;
    }
  });

  it("uses a core.sshCommand set in the global config after an earlier fetch", async () => {
    const [repo, source, home] = [initRepo(), initRepo(), tempDir()];
    const marker = join(home, "ran");
    const script = join(home, "ssh.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1"); process.exit(255);\n`);
    const fwd = (p: string) => p.replace(/\\/g, "/");
    const keys = ["HOME", "USERPROFILE", "GIT_CONFIG_GLOBAL", "GIT_SSH_COMMAND"];
    const saved = keys.map((k) => [k, process.env[k]] as const);
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, { HOME: home, USERPROFILE: home });
    try {
      expect((await runGit(repo, ["fetch", source])).status).toBe(0);
      writeFileSync(join(home, ".gitconfig"), `[core]\n\tsshCommand = '${fwd(process.execPath)}' '${fwd(script)}'\n`);
      await runGit(repo, ["fetch", "git@example.invalid:o/r.git"], { timeoutMs: 20_000 });
      expect(existsSync(marker)).toBe(true);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("strips repo-pinning env vars from the child", async () => {
    const a = initRepo({ origin: "https://github.com/o/a" });
    const b = initRepo({ origin: "https://github.com/o/b" });
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(a, ".git");
    try {
      expect(await repoIdentity(b)).toBe("github.com/o/b");
      expect((await runGit(b, ["rev-parse", "--show-toplevel"])).stdout).toBe(git(b, "rev-parse", "--show-toplevel"));
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});

describe("normalizeRemote malformed input", () => {
  it("does not throw on a bad percent escape", () => {
    expect(() => normalizeRemote("https://github.com/o/r%zz")).not.toThrow();
  });
});
