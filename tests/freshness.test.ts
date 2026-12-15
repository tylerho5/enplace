import { mkdirSync, utimesSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Device } from "../src/device.js";
import { MAX_POLL_MS, POLL_MS, settledEdits, startFreshness } from "../src/hooks/watch.js";
import { remoteMoved } from "../src/repo.js";
import { commitSkillEdits } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

describe("startFreshness", () => {
  afterEach(() => { vi.useRealTimers(); });

  function watch() {
    vi.useFakeTimers();
    const remote = vi.fn<() => Promise<boolean | null>>().mockResolvedValue(false);
    const dirty = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
    const poke = vi.fn();
    const watcher = startFreshness({ remote, dirty, poke });
    return { remote, dirty, poke, ...watcher };
  }

  it("slows idle remote checks and retries a moved branch until the clone catches up", async () => {
    const { remote, poke } = watch();
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(remote).toHaveBeenCalledTimes(1);
    remote.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(poke).toHaveBeenCalledTimes(2);
    remote.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(poke).toHaveBeenCalledTimes(2);
  });

  it("checks for settled edits even while the remote is offline, once per edit", async () => {
    const { remote, dirty, poke } = watch();
    remote.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(MAX_POLL_MS * 2);
    const checks = remote.mock.calls.length;
    dirty.mockResolvedValue("a@1");
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(remote).toHaveBeenCalledTimes(checks);
    expect(poke).toHaveBeenCalledTimes(1);
    dirty.mockResolvedValue("a@2");
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(poke).toHaveBeenCalledTimes(2);
  });

  it("keeps checking a quiet remote within five minutes", async () => {
    const { remote } = watch();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const checks = remote.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(remote).toHaveBeenCalledTimes(checks + 1);
  });

  it("stops both checks even when the remote replies after close", async () => {
    const { remote, poke, close } = watch();
    let reply!: (moved: boolean) => void;
    remote.mockReturnValue(new Promise((resolve) => { reply = resolve; }));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    close();
    reply(true);
    await vi.advanceTimersByTimeAsync(MAX_POLL_MS);
    expect(poke).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

function clones() {
  const root = tempDir();
  const bare = remote(root, "", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
  const [a, b] = ["a", "b"].map((n) => {
    const clone = join(root, n);
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", n);
    git(clone, "config", "user.email", `${n}@example.com`);
    return clone;
  });
  return { root, a: a!, b: b! };
}

describe("remoteMoved", () => {
  it("is true once another clone pushed, false after a fetch, and null when the remote is unreachable", async () => {
    const { root, a, b } = clones();
    expect(await remoteMoved(a)).toBe(false);
    writeFileSync(join(b, "x.txt"), "x");
    git(b, "add", "x.txt");
    git(b, "commit", "-qm", "x");
    git(b, "push", "-q");
    expect(await remoteMoved(a)).toBe(true);
    git(a, "fetch", "-q");
    expect(await remoteMoved(a)).toBe(false);
    git(a, "remote", "set-url", "origin", join(root, "missing.git"));
    expect(await remoteMoved(a)).toBe(null);
  }, 30_000);
});

describe("settled library edits", () => {
  const age = (file: string, ms: number) => {
    const t = (Date.now() - ms) / 1000;
    utimesSync(file, t, t);
  };

  it("names an edit once it has been still for a minute, and nothing while it is fresh or the clone is clean", async () => {
    const { a } = clones();
    expect(await settledEdits(a)).toBe(null);
    const skill = join(a, "pr", "SKILL.md");
    writeFileSync(skill, "---\nname: pr\ndescription: edited\n---\n");
    expect(await settledEdits(a)).toBe(null);
    age(skill, 90_000);
    expect(await settledEdits(a)).toBe(null);
    age(join(a, "pr"), 90_000);
    expect(await settledEdits(a)).toMatch(/^pr\/SKILL\.md@/);
  }, 30_000);

  it("dates a deletion-only edit by its skill folder, so the sync that follows finds it settled", async () => {
    const { a } = clones();
    const extra = join(a, "pr", "notes.md");
    writeFileSync(extra, "n");
    git(a, "add", "pr/notes.md");
    git(a, "commit", "-qm", "notes");
    rmSync(extra);
    expect(await settledEdits(a)).toBe(null);
    age(join(a, "pr"), 120_000);
    age(join(a, "pr", "SKILL.md"), 120_000);
    expect(await settledEdits(a)).toMatch(/^pr\/notes\.md@\d+$/);
  }, 30_000);

  it("commits a library skill edit two minutes after it was last touched", async () => {
    const { a } = clones();
    mkdirSync(join(a, "pr"), { recursive: true });
    const skill = join(a, "pr", "SKILL.md");
    writeFileSync(skill, "---\nname: pr\ndescription: edited\n---\n");
    age(skill, 120_000);
    age(join(a, "pr"), 120_000);
    const out = { changed: [], needsYou: [] };
    const device = { device: "a", repo: a, searchRoots: [] } as unknown as Device;
    expect(await commitSkillEdits(device, out, new Date())).toBe(true);
    expect(git(a, "status", "--porcelain")).toBe("");
  }, 30_000);
});
