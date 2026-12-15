import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_BUSY_RETRY_MS, startWatch, type WatchTarget } from "../src/hooks/watch.js";
import { tempDir } from "./helpers/git.js";

const DEBOUNCE = 1_000;
const BUSY = { skipped: { reason_code: "sync_busy" } };
type Reply = typeof BUSY | void;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("startWatch under lock contention", () => {
  afterEach(() => { vi.useRealTimers(); });

  function watcher(opts: { sync?: () => Promise<Reply>; paths?: () => Promise<WatchTarget[]> } = {}) {
    vi.useFakeTimers();
    const file = join(tempDir(), "enplace.toml");
    writeFileSync(file, "a = 1\n");
    const watched: string[] = [];
    const watch = ((dir: string) => {
      watched.push(dir);
      return { close: () => undefined, on: () => undefined };
    }) as unknown as typeof import("node:fs").watch;
    const syncs: number[] = [];
    const sync = vi.fn(async () => {
      syncs.push(Date.now());
      return opts.sync ? opts.sync() : undefined;
    });
    const paths = vi.fn(opts.paths ?? (async () => [{ path: file }]));
    const w = startWatch({ paths, sync, watch, debounceMs: DEBOUNCE, settleMs: DEBOUNCE * 2 });
    return { ...w, sync, syncs, paths, watched };
  }

  it("retries a busy sync once the lock frees, without another change", async () => {
    const replies: Reply[] = [BUSY];
    const w = watcher({ sync: async () => replies.shift() });
    await vi.advanceTimersByTimeAsync(0);
    w.poke();
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    expect(w.sync).toHaveBeenCalledTimes(1);
    expect(w.paths).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MAX_BUSY_RETRY_MS * 5);
    expect(w.sync).toHaveBeenCalledTimes(2);
    expect(w.paths).toHaveBeenCalledTimes(2);
    w.close();
  });

  it("coalesces pokes during the busy wait into one retry", async () => {
    const replies: Reply[] = [BUSY];
    const w = watcher({ sync: async () => replies.shift() });
    await vi.advanceTimersByTimeAsync(0);
    w.poke();
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    for (let i = 0; i < 5; i++) {
      w.poke();
      await vi.advanceTimersByTimeAsync(DEBOUNCE / 10);
    }
    await vi.advanceTimersByTimeAsync(MAX_BUSY_RETRY_MS * 5);
    expect(w.sync).toHaveBeenCalledTimes(2);
    w.close();
  });

  it("backs off a lock that stays busy to a fixed ceiling and skips discovery", async () => {
    const w = watcher({ sync: async () => BUSY });
    await vi.advanceTimersByTimeAsync(0);
    w.poke();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const gaps = w.syncs.slice(1).map((t, i) => t - w.syncs[i]!);
    expect(gaps[0]).toBeGreaterThanOrEqual(DEBOUNCE);
    expect(Math.max(...gaps)).toBe(MAX_BUSY_RETRY_MS);
    expect(gaps.slice(-3)).toEqual([MAX_BUSY_RETRY_MS, MAX_BUSY_RETRY_MS, MAX_BUSY_RETRY_MS]);
    expect(w.paths).toHaveBeenCalledTimes(1);
    w.close();
  });

  it("stops retrying once closed", async () => {
    const w = watcher({ sync: async () => BUSY });
    await vi.advanceTimersByTimeAsync(0);
    w.poke();
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    w.close();
    await vi.advanceTimersByTimeAsync(MAX_BUSY_RETRY_MS * 5);
    expect(w.sync).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([["busy", BUSY], ["done", undefined]] as const)("does nothing after close when a sync in flight ends %s", async (_name, reply) => {
    const gate = deferred<Reply>();
    const w = watcher({ sync: () => gate.promise });
    await vi.advanceTimersByTimeAsync(0);
    w.poke();
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    w.close();
    gate.resolve(reply);
    await vi.advanceTimersByTimeAsync(MAX_BUSY_RETRY_MS * 5);
    expect(w.sync).toHaveBeenCalledTimes(1);
    expect(w.paths).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no sync while a refresh runs, and runs the poked one after", async () => {
    let gate = deferred<WatchTarget[]>();
    const w = watcher({ paths: () => gate.promise });
    w.poke();
    await vi.advanceTimersByTimeAsync(DEBOUNCE * 3);
    expect(w.sync).not.toHaveBeenCalled();
    const first = gate;
    gate = deferred();
    first.resolve([]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    expect(w.sync).toHaveBeenCalledTimes(1);
    expect(w.paths).toHaveBeenCalledTimes(2);
    w.poke();
    await vi.advanceTimersByTimeAsync(DEBOUNCE * 3);
    expect(w.sync).toHaveBeenCalledTimes(1);
    gate.resolve([]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    expect(w.sync).toHaveBeenCalledTimes(2);
    w.close();
  });

  it("watches nothing when a refresh finishes after close", async () => {
    const gate = deferred<WatchTarget[]>();
    const w = watcher({ paths: () => gate.promise });
    w.close();
    gate.resolve([{ path: tempDir() }]);
    await vi.advanceTimersByTimeAsync(DEBOUNCE * 3);
    expect(w.watched).toEqual([]);
    expect(w.sync).not.toHaveBeenCalled();
  });
});
