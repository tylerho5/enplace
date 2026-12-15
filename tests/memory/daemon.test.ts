import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { MemoryConfig } from "../../src/memory/config.js";
import { startMemoryDaemon } from "../../src/memory/daemon.js";
import type { Result } from "../../src/output.js";
import { tempDir } from "../helpers/git.js";

interface Timer { id: number; at: number; ms: number; fn: () => void }

function harness(platform: NodeJS.Platform = "darwin") {
  let now = 1_000_000;
  let next = 1;
  const timers: Timer[] = [];
  const watchers: { path: string; recursive: boolean; emit: (name: string | null) => void; closed: boolean }[] = [];
  const setTimer = ((fn: () => void, ms: number) => {
    const t = { id: next++, at: now + ms, ms, fn };
    timers.push(t);
    return t;
  }) as unknown as typeof setTimeout;
  const clearTimer = ((t?: Timer) => {
    const i = t ? timers.indexOf(t) : -1;
    if (i >= 0) timers.splice(i, 1);
  }) as unknown as typeof clearTimeout;
  const watch = ((path: string, opts: { recursive?: boolean }, listener: (e: string, n: string | null) => void) => {
    const w = { path, recursive: !!opts.recursive, closed: false, emit: (n: string | null) => listener("rename", n) };
    watchers.push(w);
    return { close: () => { w.closed = true; }, on: () => undefined };
  }) as never;
  const flush = () => new Promise((r) => setImmediate(r));
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      now = Math.max(now, due.at);
      due.fn();
      await flush();
    }
    now = end;
  };
  const jump = (ms: number) => { now += ms; };
  return { clock: () => now, setTimer, clearTimer, watch, watchers, timers, advance, jump, flush, platform };
}

const cfg = (root: string, central: MemoryConfig["central"] = { kind: "device", device: "hub" }): MemoryConfig => ({
  central,
  devices: {},
  stores: [{ kind: "folders", id: "claude", root, folders: "*/memory", enabled: true } as never],
  storeErrors: [],
  excludePaths: [],
  excludeFolders: [],
  timing: { pushDebounceMs: 2000, pollSeconds: { hub: 5, remote: 15 } },
});

let root: string;
beforeEach(() => {
  root = tempDir();
  mkdirSync(join(root, "p1", "memory"), { recursive: true });
});

const HEARTBEAT = 7_001;
const pollTimer = (h: ReturnType<typeof harness>) => h.timers.find((t) => t.ms !== HEARTBEAT)!;

function start(h: ReturnType<typeof harness>, sync: () => Promise<unknown>, c = cfg(root), reload?: () => MemoryConfig | null, self = "client") {
  return startMemoryDaemon({ cfg: c, sync, heartbeatMs: HEARTBEAT, ...(reload ? { reload } : {}), self, env: { HOME: root }, clock: h.clock, setTimer: h.setTimer, clearTimer: h.clearTimer, watch: h.watch, platform: h.platform });
}

describe("memory daemon triggers", () => {
  it("a burst of memory writes runs one sync after the debounce", async () => {
    const h = harness();
    let n = 0;
    const d = start(h, async () => { n++; });
    for (const f of ["p1/memory/a.md", "p1/memory/b.md", "p1/memory/MEMORY.md"]) h.watchers[0]!.emit(f);
    await h.advance(1999);
    expect(n).toBe(0);
    await h.advance(1);
    expect(n).toBe(1);
    d.close();
  });

  it.each([
    ["transcripts under the Claude root", "p1/abc.jsonl"],
    ["copy-out temp files", "p1/memory/.a.md.enplace-123.tmp"],
  ])("%s start no sync", async (_n, file) => {
    const h = harness();
    let n = 0;
    const d = start(h, async () => { n++; });
    h.watchers[0]!.emit(file);
    await h.advance(2500);
    expect(n).toBe(0);
    d.close();
  });

  it.each([["a new project folder", "p2"], ["a null filename", null]])("%s starts a sync", async (_n, file) => {
    const h = harness();
    mkdirSync(join(root, "p2"), { recursive: true });
    let n = 0;
    const d = start(h, async () => { n++; });
    h.watchers[0]!.emit(file);
    await h.advance(2000);
    expect(n).toBe(1);
    d.close();
  });

  it("keeps polling when listing the watched folders throws", async () => {
    const h = harness("linux");
    const bad = { kind: "folders", id: "claude", root, enabled: true, get folders(): string { throw new Error("boom"); } };
    let n = 0;
    const d = start(h, async () => { n++; }, { ...cfg(root), stores: [bad as never] });
    await h.advance(5000);
    await h.advance(5000);
    expect(n).toBe(2);
    d.close();
  });

  it("a tick gap over twice the interval syncs at once and drops the pending debounce", async () => {
    const h = harness();
    let n = 0;
    const d = start(h, async () => { n++; });
    h.watchers[0]!.emit("p1/memory/a.md");
    h.jump(11_000);
    const poll = h.timers.find((t) => t.ms === 5000)!;
    h.timers.splice(h.timers.indexOf(poll), 1);
    poll.fn();
    await h.flush();
    expect(n).toBe(1);
    await h.advance(2500);
    expect(n).toBe(1);
    d.close();
  });

  it("a wake during a long backoff resets it and syncs at once", async () => {
    const h = harness();
    let n = 0;
    const d = start(h, () => { n++; return Promise.reject(new Error("x")); });
    for (let i = 0; i < 6; i++) await h.advance(pollTimer(h).ms);
    expect(pollTimer(h).ms).toBe(300_000);
    const before = n;
    h.jump(600_000);
    const beat = h.timers.find((t) => t.ms === HEARTBEAT)!;
    h.timers.splice(h.timers.indexOf(beat), 1);
    beat.fn();
    await h.flush();
    expect(n).toBe(before + 1);
    expect(h.timers.filter((t) => t.ms !== HEARTBEAT)).toHaveLength(1);
    d.close();
  });

  it("a poll during a local sync does not queue a second pass", async () => {
    const h = harness();
    let n = 0;
    let release!: () => void;
    const d = start(h, async () => {
      n++;
      await new Promise<void>((resolve) => { release = resolve; });
    });
    h.watchers[0]!.emit("p1/memory/a.md");
    await h.advance(5000);
    release();
    await h.flush();
    expect(n).toBe(1);
    d.close();
  });

  it("a change during a running sync runs one more after it finishes", async () => {
    const h = harness();
    let n = 0;
    let release!: () => void;
    const d = start(h, () => { n++; return n === 1 ? new Promise<void>((r) => { release = r; }) : Promise.resolve(); });
    h.watchers[0]!.emit("p1/memory/a.md");
    await h.advance(2000);
    h.watchers[0]!.emit("p1/memory/b.md");
    await h.advance(2000);
    expect(n).toBe(1);
    release();
    await h.flush();
    expect(n).toBe(2);
    d.close();
  });
});

describe("memory daemon polling", () => {
  const fail = { reject: () => Promise.reject(new Error("x")),
    failed: () => Promise.resolve({ needsYou: [{ reason_code: "memory_sync_failed", action: "" }], unchanged: [] } as unknown as Result),
    unreachable: () => Promise.resolve({ needsYou: [], unchanged: [{ items: [], reason_code: "memory_central_unreachable", reason: "" }] } as unknown as Result) };

  it.each([["hub", { kind: "device", device: "h" } as const, 5000], ["remote", { kind: "remote", url: "u" } as const, 15000]])(
    "polls at the %s interval", async (_n, central, ms) => {
      const h = harness();
      let n = 0;
      const d = start(h, async () => { n++; }, cfg(root, central));
      await h.advance(ms * 3);
      expect(n).toBe(3);
      d.close();
    });

  it.each(Object.entries(fail))("failures (%s) back off to 5 minutes and reset on success", async (_n, failing) => {
    const h = harness();
    let ok = false;
    const d = start(h, () => (ok ? Promise.resolve({}) : failing()));
    const delays: number[] = [];
    for (let i = 0; i < 9; i++) {
      const t = pollTimer(h);
      delays.push(t.ms);
      await h.advance(t.ms);
    }
    expect(delays).toEqual([5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000, 300000]);
    ok = true;
    await h.advance(300_000);
    expect(pollTimer(h).ms).toBe(5000);
    d.close();
  });
});

describe("memory daemon config reload", () => {
  it("switching central and stores re-watches and re-times the poll", async () => {
    const h = harness();
    const other = tempDir();
    mkdirSync(join(other, "q"), { recursive: true });
    let current = cfg(root);
    const d = start(h, async () => undefined, cfg(root), () => current);
    expect(pollTimer(h).ms).toBe(5000);
    current = { ...cfg(other, { kind: "remote", url: "u" }) };
    await h.advance(5000);
    expect(h.watchers[0]!.closed).toBe(true);
    expect(h.watchers.at(-1)).toMatchObject({ path: other, closed: false });
    expect(pollTimer(h).ms).toBe(15000);
    d.close();
  });
});

describe("memory daemon watchers", () => {
  it("watches the root recursively on macOS and skips a missing root", () => {
    const h = harness("darwin");
    const d = start(h, async () => undefined, cfg(join(root, "missing")));
    expect(h.watchers).toHaveLength(0);
    d.close();
    const h2 = harness("darwin");
    const d2 = start(h2, async () => undefined);
    expect(h2.watchers.map((w) => [w.path, w.recursive])).toEqual([[root, true]]);
    d2.close();
    expect(h2.watchers[0]!.closed).toBe(true);
  });

  it("on Linux watches the root and each folder, adding new folders on the poll tick", async () => {
    const h = harness("linux");
    const d = start(h, async () => undefined);
    expect(h.watchers.map((w) => [w.path, w.recursive])).toEqual([[root, false], [join(root, "p1", "memory"), false]]);
    mkdirSync(join(root, "p2", "memory"), { recursive: true });
    await h.advance(5000);
    expect(h.watchers.map((w) => w.path)).toContain(join(root, "p2", "memory"));
    h.watchers[2]!.emit("a.md");
    await h.advance(2000);
    d.close();
  });

  it("watches user-instructions directories and ignores unrelated or temp files", async () => {
    const h = harness("darwin");
    const claudeDir = join(root, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    let n = 0;
    const c: MemoryConfig = {
      ...cfg(join(root, "missing")),
      stores: [{ kind: "files", id: "user-instructions", scope: "user", enabled: true }],
    };
    const d = start(h, async () => { n++; }, c);
    const w = h.watchers.find((x) => x.path === claudeDir);
    expect(w).toBeDefined();
    expect(w!.recursive).toBe(false);

    w!.emit("settings.json");
    w!.emit(".CLAUDE.md.enplace-123.tmp");
    await h.advance(2500);
    expect(n).toBe(0);

    w!.emit("CLAUDE.md");
    await h.advance(2000);
    expect(n).toBe(1);
    d.close();
  });

  it("watches user-registered custom [instructions.<id>] directories", async () => {
    const h = harness("darwin");
    const customDir = join(root, ".my-agent");
    mkdirSync(customDir, { recursive: true });
    let n = 0;
    const c: MemoryConfig = {
      ...cfg(join(root, "missing")),
      stores: [{ kind: "files", id: "user-instructions", scope: "user", enabled: true }],
      instructions: {
        "my-agent": { user: { dir: "~/.my-agent", files: ["MY_RULES.md"] }, enabled: true },
      },
    };
    const d = start(h, async () => { n++; }, c);
    const w = h.watchers.find((x) => x.path === customDir);
    expect(w).toBeDefined();

    w!.emit("other.md");
    await h.advance(2500);
    expect(n).toBe(0);

    w!.emit("MY_RULES.md");
    await h.advance(2000);
    expect(n).toBe(1);
    d.close();
  });
});

describe("memory daemon on the hub", () => {
  const hub = (extra: Partial<MemoryConfig> = {}) => {
    const bare = tempDir();
    mkdirSync(join(bare, "refs", "heads"), { recursive: true });
    writeFileSync(join(bare, "refs", "heads", "main"), "a\n");
    return { bare, c: { ...cfg(root), devices: { hub: { bareRepo: bare } }, ...extra } as MemoryConfig };
  };

  it("syncs once at start, then only when the bare repo's main ref or packed-refs moves", async () => {
    const h = harness();
    const { bare, c } = hub();
    let n = 0;
    const d = start(h, async () => { n++; return { status: "no_change" }; }, c, undefined, "hub");
    await h.advance(5000);
    expect(n).toBe(1);
    await h.advance(60_000);
    expect(n).toBe(1);
    expect(pollTimer(h).ms).toBe(5000);
    writeFileSync(join(bare, "refs", "heads", "main"), "b\n");
    await h.advance(5000);
    expect(n).toBe(2);
    writeFileSync(join(bare, "packed-refs"), "c refs/heads/main\n");
    await h.advance(5000);
    expect(n).toBe(3);
    d.close();
  });

  it.each([["5 minutes", undefined, 300_000], ["the mirror fallback interval", { pollSeconds: 60 }, 60_000]])(
    "runs a safety sync every %s with no ref change", async (_n, mirrorFallback, ms) => {
      const h = harness();
      const { c } = hub(mirrorFallback ? { mirrorFallback } : {});
      let n = 0;
      const d = start(h, async () => { n++; return { status: "no_change" }; }, c, undefined, "hub");
      await h.advance(5000);
      await h.advance(ms - 5000);
      expect(n).toBe(1);
      await h.advance(5000);
      expect(n).toBe(2);
      d.close();
    });

  it("retries a failed sync on its backoff without a ref change", async () => {
    const h = harness();
    const { c } = hub();
    let n = 0;
    const d = start(h, () => { n++; return Promise.reject(new Error("x")); }, c, undefined, "hub");
    await h.advance(5000);
    await h.advance(10_000);
    await h.advance(20_000);
    expect(n).toBe(3);
    expect(pollTimer(h).ms).toBe(40_000);
    d.close();
  });

  it("retries a pass skipped because another sync held the lock", async () => {
    const h = harness();
    const { c } = hub();
    let n = 0;
    const d = start(h, async () => {
      n++;
      return { status: "refused", skipped: { reason_code: "memory_sync_busy" } };
    }, c, undefined, "hub");
    await h.advance(15_000);
    expect(n).toBe(2);
    d.close();
  });

  it("a memory write still syncs after the debounce", async () => {
    const h = harness();
    const { c } = hub();
    let n = 0;
    const d = start(h, async () => { n++; return { status: "no_change" }; }, c, undefined, "hub");
    await h.advance(5000);
    h.watchers[0]!.emit("p1/memory/a.md");
    await h.advance(2000);
    expect(n).toBe(2);
    d.close();
  });
});

describe("memory daemon idle backoff off the hub", () => {
  const remote = (pollRemote = 15) => ({ ...cfg(root, { kind: "remote", url: "u" }), timing: { pushDebounceMs: 2000, pollSeconds: { hub: 5, remote: pollRemote } } });

  it("idle passes back off to 5 minutes and activity resets the interval", async () => {
    const h = harness();
    let status = "no_change";
    const d = start(h, async () => ({ status }), remote());
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t = pollTimer(h);
      delays.push(t.ms);
      await h.advance(t.ms);
    }
    expect(delays).toEqual([15000, 30000, 60000, 120000, 240000, 300000, 300000]);
    status = "applied";
    h.watchers[0]!.emit("p1/memory/a.md");
    await h.advance(2000);
    expect(pollTimer(h).ms).toBe(15000);
    d.close();
  });

  it("keeps a custom interval longer than 5 minutes", async () => {
    const h = harness();
    const d = start(h, async () => ({ status: "no_change" }), remote(600));
    await h.advance(600_000);
    expect(pollTimer(h).ms).toBe(600_000);
    d.close();
  });
});
