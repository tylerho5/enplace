import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { expect, it } from "vitest";
import { takeSlot } from "./helpers/slots.js";

const freePort = async () => {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = (s.address() as { port: number }).port;
  s.close();
  return port;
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
