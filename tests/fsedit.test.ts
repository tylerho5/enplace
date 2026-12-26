import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { editFile, EditConflictError, replaceFile, replaceFileSync, TrackedPathError } from "../src/fsedit.js";
import { loadState, saveState } from "../src/state.js";
import { git, tempDir } from "./helpers/git.js";

function setup() {
  const dotfiles = tempDir();
  git(dotfiles, "init", "-q", "-b", "main");
  const home = tempDir();
  mkdirSync(join(home, ".codex"));
  return { dotfiles, link: join(home, ".codex/config.toml") };
}

describe("editFile", () => {
  it("refuses a config that is tracked through a symlink", async () => {
    const { dotfiles, link } = setup();
    writeFileSync(join(dotfiles, "config.toml"), "a = 1\n");
    git(dotfiles, "add", "-A");
    git(dotfiles, "commit", "-q", "-m", "x");
    symlinkSync(join(dotfiles, "config.toml"), link);
    await expect(editFile(link, () => "b = 2\n")).rejects.toBeInstanceOf(TrackedPathError);
    expect(readFileSync(join(dotfiles, "config.toml"), "utf8")).toBe("a = 1\n");
  });

  it("writes through an untracked symlink, keeping the link and the mode", async () => {
    const { dotfiles, link } = setup();
    const real = join(dotfiles, "config.toml");
    writeFileSync(real, "a = 1\n");
    chmodSync(real, 0o600);
    symlinkSync(real, link);
    expect(await editFile(link, (c) => `${c}b = 2\n`)).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("a = 1\nb = 2\n");
    expect(statSync(real).mode & 0o777).toBe(0o600);
  });

  it("re-reads and re-applies after the file moves under it", async () => {
    const dir = tempDir();
    const file = join(dir, "config.toml");
    writeFileSync(file, "a = 1\n");
    let writes = 0;
    const moved = () => {
      if (writes++ === 0) writeFileSync(file, "a = 1\nuser = 9\n");
    };
    expect(await editFile(file, (c) => `${c}b = 2\n`, { beforeReplace: moved })).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("a = 1\nuser = 9\nb = 2\n");
  });

  it("reports a conflict and cleans its temp file when the file keeps changing", async () => {
    const dir = tempDir();
    const file = join(dir, "config.toml");
    writeFileSync(file, "a = 0\n");
    let writes = 0;
    const moving = () => writeFileSync(file, `a = ${++writes}\n`);
    await expect(editFile(file, (c) => `${c}b = 2\n`, { beforeReplace: moving }))
      .rejects.toBeInstanceOf(EditConflictError);
    expect(readdirSync(dir)).toEqual(["config.toml"]);
    expect(readFileSync(file, "utf8")).toBe(`a = ${writes}\n`);
  });

  it("re-applies on new content that lands while a locked replace waits to retry", async () => {
    const dir = tempDir();
    const file = join(dir, "config.toml");
    writeFileSync(file, "a = 1\n");
    let attempts = 0;
    const locked = async (from: string, to: string) => {
      if (attempts++ > 0) return rename(from, to);
      writeFileSync(file, "a = 1\nuser = 9\n");
      throw errno("EPERM");
    };
    const replace = { platform: "win32" as const, sleep: async () => undefined, rename: locked };
    expect(await editFile(file, (c) => `${c}b = 2\n`, { replace })).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("a = 1\nuser = 9\nb = 2\n");
    expect(readdirSync(dir)).toEqual(["config.toml"]);
  });

  it("leaves no temp file when the replace fails", async () => {
    const dir = tempDir();
    const file = join(dir, "settings.json");
    writeFileSync(file, "{}\n");
    const fail = () => {
      throw new Error("EBUSY");
    };
    await expect(editFile(file, () => `{"a":1}`, { beforeReplace: fail })).rejects.toThrow("EBUSY");
    expect(readdirSync(dir)).toEqual(["settings.json"]);
    expect(readFileSync(file, "utf8")).toBe("{}\n");
  });
});

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

describe("replaceFile", () => {
  it("retries transient Windows lock codes and rethrows permanent or non-Windows failures immediately", async () => {
    const waited: number[] = [];
    const codes = ["EPERM", "EBUSY", "EACCES"];
    await replaceFile("a", "b", {
      platform: "win32",
      delaysMs: [1, 2, 3, 4],
      sleep: async (ms) => { waited.push(ms); },
      rename: async () => {
        const next = codes.shift();
        if (next) throw errno(next);
      },
    });
    expect(waited).toEqual([1, 2, 3]);

    let attempts = 0;
    await expect(replaceFile("a", "b", {
      platform: "win32",
      delaysMs: [1, 2],
      sleep: async () => undefined,
      rename: async () => { attempts++; throw errno("EPERM"); },
    })).rejects.toThrow("EPERM");
    expect(attempts).toBe(3);

    attempts = 0;
    await expect(replaceFile("a", "b", {
      platform: "win32",
      delaysMs: [1, 2],
      sleep: async () => undefined,
      rename: async () => { attempts++; throw errno("ENOENT"); },
    })).rejects.toThrow("ENOENT");
    expect(attempts).toBe(1);

    attempts = 0;
    await expect(replaceFile("a", "b", {
      platform: "darwin",
      delaysMs: [1, 2],
      sleep: async () => undefined,
      rename: async () => { attempts++; throw errno("EPERM"); },
    })).rejects.toThrow("EPERM");
    expect(attempts).toBe(1);
  });

  it("retries transient Windows lock codes synchronously too", () => {
    const waited: number[] = [];
    const codes = ["EPERM", "EBUSY"];
    replaceFileSync("a", "b", {
      platform: "win32",
      delaysMs: [1, 2, 3],
      sleepSync: (ms) => { waited.push(ms); },
      renameSync: () => {
        const next = codes.shift();
        if (next) throw errno(next);
      },
    });
    expect(waited).toEqual([1, 2]);

    let attempts = 0;
    expect(() => replaceFileSync("a", "b", {
      platform: "linux",
      delaysMs: [1, 2],
      sleepSync: () => undefined,
      renameSync: () => { attempts++; throw errno("EPERM"); },
    })).toThrow("EPERM");
    expect(attempts).toBe(1);
  });

  it("stops retrying once the destination has changed", () => {
    let attempts = 0;
    expect(replaceFileSync("a", "b", {
      platform: "win32",
      delaysMs: [1, 2],
      sleepSync: () => undefined,
      renameSync: () => { attempts++; throw errno("EPERM"); },
      stillCurrent: () => false,
    })).toBe(false);
    expect(attempts).toBe(1);
  });
});

describe("saveState", () => {
  it("skips rewriting when unchanged and writes again after a mutation or external change", () => {
    const file = join(tempDir(), "owned.json");
    const first = loadState(file);
    first.keys["a"] = "1";
    expect(saveState(first)).toBeNull();
    const past = new Date(2020, 0, 1);
    utimesSync(file, past, past);

    const loaded = loadState(file);
    expect(saveState(loaded)).toBeNull();
    expect(statSync(file).mtimeMs).toBe(past.getTime());

    loaded.keys["b"] = "2";
    expect(saveState(loaded)).toBeNull();
    expect(statSync(file).mtimeMs).not.toBe(past.getTime());
    expect(loadState(file).keys).toEqual({ a: "1", b: "2" });

    utimesSync(file, past, past);
    const external = loadState(file);
    writeFileSync(file, JSON.stringify({ version: 1, links: {}, keys: { a: "9" }, hashes: {} }, null, 2) + "\n");
    expect(saveState(external)).toBeNull();
    expect(loadState(file).keys).toEqual({ a: "1", b: "2" });

    utimesSync(file, past, past);
    const reloaded = loadState(file);
    rmSync(file);
    expect(saveState(reloaded)).toBeNull();
    expect(loadState(file).keys).toEqual({ a: "1", b: "2" });
  });
});
