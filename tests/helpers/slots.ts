import { createServer, type Server } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

// Every vitest run on the machine shares these slots, so overlapping runs queue for a slot instead
// of stacking their git processes on one another. A slot is a loopback port: only one process can
// listen on it, and the OS frees it the moment that process exits, so a killed run holds nothing.
const BASE = Number(process.env.ENPLACE_TEST_SLOT_PORT) || 47_830;
const COUNT = Number(process.env.ENPLACE_TEST_SLOTS) || 3;

const listen = (port: number) =>
  new Promise<Server | null>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(null));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(server.unref()));
  });

export async function takeSlot(base = BASE, count = COUNT): Promise<() => void> {
  for (;;) {
    for (let i = 0; i < count; i++) {
      const server = await listen(base + i);
      if (server) return () => server.close();
    }
    await sleep(250 + Math.random() * 500);
  }
}
