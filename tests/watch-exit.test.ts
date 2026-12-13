import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const WATCH = new URL("../dist/hooks/watch.js", import.meta.url).href;

// Runs exitWithin in a real node process, with `work` standing in for whatever still runs when the watcher stops.
const stopWith = (graceMs: number, work: string) => {
  const started = Date.now();
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(WATCH)}); ${work}; m.exitWithin(${graceMs});`], { timeout: 15_000 });
  return { code: r.status, ms: Date.now() - started };
};

describe("a stopped watcher", () => {
  it("exits once the grace passes even while work it started never finishes", () => {
    const r = stopWith(500, "setInterval(() => {}, 1_000)");
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(12_000);
  });

  it("exits as soon as its work ends instead of waiting out the grace", () => {
    const r = stopWith(60_000, "setTimeout(() => {}, 100)");
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(12_000);
  });
});
