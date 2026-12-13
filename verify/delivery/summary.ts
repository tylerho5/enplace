import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Outcome } from "./harness.js";
import { report } from "./report.js";
import { ENVS } from "./space.js";

// vitest global setup: gives the environments a folder for their outcomes, then prints one grouped report over all of them.
export default function setup() {
  const dir = mkdtempSync(join(tmpdir(), "enplace-delivery-"));
  process.env.DELIVERY_OUT = dir;
  const started = Date.now();
  return () => {
    const outcomes = readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Outcome);
    const lines = report(outcomes);
    if (process.env.DELIVERY_RECORD) {
      const findings = Object.fromEntries(
        outcomes.map((o) => [o.env, report([o])] as const)
          .filter(([, l]) => l.length).sort(([a], [b]) => a.localeCompare(b)));
      writeFileSync(join(import.meta.dirname, "findings.json"), `${JSON.stringify(findings, null, 2)}\n`);
    }
    const excused: Record<string, number> = {};
    for (const o of outcomes) for (const [why, n] of Object.entries(o.excused)) excused[why] = (excused[why] ?? 0) + n;
    const seconds = Math.round((Date.now() - started) / 1000);
    process.stdout.write(
      `\ndelivery: ${outcomes.length} of ${ENVS.length} environments in ${seconds}s; ${lines.length} failing line(s)\n` +
      Object.entries(excused).map(([why, n]) => `  excused, ${n} cell(s): ${why}\n`).join("") +
      lines.map((l) => `  ${l}\n`).join(""),
    );
    rmSync(dir, { recursive: true, force: true });
  };
}
