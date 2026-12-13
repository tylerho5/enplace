import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { check } from "./harness.js";
import { report } from "./report.js";
import { ENVS, envText } from "./space.js";

// Property: after a sync, every agent in every scope loads each managed item exactly when effective(policy, agent,
// repo) says it is on, unless the run reported that item; and a second identical sync changes nothing.
//
// Each vitest project checks one environment in its own process (vitest.verify.config.ts) and leaves its outcome for
// the grouped report over all of them (summary.ts). DELIVERY_ONLY, a regular expression matched against the
// environment's description, narrows the run.
//
// findings.json records the failing lines each environment shows on the code as it is, keyed by the environment.
// A run passes when every environment shows exactly its recorded lines, so a new break fails and so does a fixed
// finding until its line is removed. DELIVERY_RECORD=1 rewrites the file from the run (summary.ts).

const index = Number(process.env.DELIVERY_ENV ?? 0);
const env = ENVS[index]!;
const only = new RegExp(process.env.DELIVERY_ONLY ?? "");
const FINDINGS = join(import.meta.dirname, "findings.json");
const recorded = (): string[] => (existsSync(FINDINGS) ? (JSON.parse(readFileSync(FINDINGS, "utf8")) as Record<string, string[]>)[envText(env)] ?? [] : []);

it.skipIf(!only.test(envText(env)))(`delivers every item where its entry reaches: ${envText(env)}`, async () => {
  const outcome = await check(env);
  const out = process.env.DELIVERY_OUT;
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, `${index}.json`), JSON.stringify(outcome));
  }
  if (!process.env.DELIVERY_RECORD) expect(report([outcome])).toEqual(recorded());
});
