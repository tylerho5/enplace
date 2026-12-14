import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "./helpers/git.js";
import { takeSlot } from "./helpers/slots.js";
import { startRun } from "./helpers/temp-root.js";

const freePort = async () => {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = (s.address() as { port: number }).port;
  s.close();
  return port;
};
// Removal runs in a detached process, so a test waits for the folder to go.
const goneSoon = async (p: string) => {
  for (let i = 0; i < 100 && existsSync(p); i++) await new Promise((r) => setTimeout(r, 200));
  return !existsSync(p);
};
const settled = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);

it("a run waits for a free slot when every slot is held", async () => {
  const port = await freePort();
  const release = await takeSlot(port, 1);
  const waiting = takeSlot(port, 1);
  expect(await settled(waiting, 1500)).toBe(false);
  release();
  expect(await settled(waiting, 5000)).toBe(true);
  (await waiting)();
});

it("a slot held by a process that is killed is free", async () => {
  const port = await freePort();
  const holder = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${port}, "127.0.0.1", () => console.log("up"))`]);
  await once(holder.stdout, "data");
  const waiting = takeSlot(port, 1);
  expect(await settled(waiting, 1500)).toBe(false);
  holder.kill();
  expect(await settled(waiting, 5000)).toBe(true);
  (await waiting)();
});

it("a run removes its temp folder when it ends, pinned source trees enplace locked included", async () => {
  const tmp = tempDir();
  const run = startRun(tmp);
  const pin = join(run.root, "f-1", "sources", "s", "pins", "abc");
  mkdirSync(pin, { recursive: true });
  writeFileSync(join(pin, "SKILL.md"), "x");
  // The same lock src/sources/cache.ts puts on a pin tree.
  if (process.platform === "win32") spawnSync("icacls", [pin, "/inheritance:r", "/grant:r", `${userInfo().username}:(OI)(CI)(RX)`, "/Q"]);
  else spawnSync("chmod", ["-R", "a-w", pin]);
  run.end();
  expect(await goneSoon(run.root)).toBe(true);
});

it("a run removes the temp folder a killed run left and keeps a live run's", async () => {
  const tmp = tempDir();
  const gone = spawn(process.execPath, ["-e", ""]);
  await once(gone, "exit");
  const dead = join(tmp, `enplace-test-run-${gone.pid}-abc123`);
  const live = join(tmp, `enplace-test-run-${process.pid}-def456`);
  for (const d of [dead, live]) mkdirSync(join(d, "f-1"), { recursive: true });
  startRun(tmp).end();
  expect(await goneSoon(dead)).toBe(true);
  expect(existsSync(live)).toBe(true);
});

it("a run removes a run folder untouched for a day even when a live process now has its pid", async () => {
  const tmp = tempDir();
  const reused = join(tmp, `enplace-test-run-${process.pid}-ghi789`);
  mkdirSync(reused);
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600_000);
  utimesSync(reused, twoDaysAgo, twoDaysAgo);
  startRun(tmp).end();
  expect(await goneSoon(reused)).toBe(true);
});
