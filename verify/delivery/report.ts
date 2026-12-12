import type { Failure, Outcome } from "./harness.js";
import { ENVS, envText, type Env } from "./space.js";

const DIMENSIONS: { value: (e: Env) => string; any: string }[] = [
  { value: (e) => (e.tracked ? "repo a ships its own copy" : "no repo copy"), any: "repo copy or not" },
  { value: (e) => (e.trust ? "trusted" : "untrusted"), any: "trusted or not" },
  { value: (e) => envText(e).split(", ").slice(2).join(", "), any: "any sync" },
];

// The environments a failure shows in, by dimension when they form a product of per-dimension values, otherwise in full.
function envsText(texts: Set<string>): string {
  const envs = ENVS.filter((e) => texts.has(envText(e)));
  if (envs.length === ENVS.length) return "every environment";
  const per = DIMENSIONS.map((d) => ({ d, seen: [...new Set(envs.map(d.value))], all: new Set(ENVS.map(d.value)).size }));
  if (per.reduce((n, p) => n * p.seen.length, 1) !== envs.length) return [...texts].sort().join(" | ");
  return per.map((p) => (p.seen.length === p.all ? p.d.any : p.seen.join(" or "))).join("; ");
}

// One line per failure, with identical failures merged across environments and then across scopes.
export function report(outcomes: Outcome[]): string[] {
  const byCell = new Map<string, { f: Failure; envs: Set<string> }>();
  for (const f of outcomes.flatMap((o) => o.failures)) {
    const key = [f.reach, f.agent, f.scope, f.item, f.verdict, f.reported].join("\0");
    const g = byCell.get(key) ?? { f, envs: new Set<string>() };
    g.envs.add(f.env);
    byCell.set(key, g);
  }
  const byScopes = new Map<string, { f: Failure; scopes: string[]; envs: string }>();
  for (const { f, envs } of byCell.values()) {
    const where = envsText(envs);
    const key = [f.reach, f.agent, f.item, f.verdict, f.reported, where].join("\0");
    const g = byScopes.get(key) ?? { f, scopes: [], envs: where };
    g.scopes.push(f.scope);
    byScopes.set(key, g);
  }
  const lines = [...byScopes.values()].map(({ f, scopes, envs }) =>
    `${f.reach}: ${f.agent} in ${scopes.sort().join(" and ")}: ${f.item} ${f.verdict}; ${f.reported}; ${envs}`);
  for (const o of outcomes) {
    for (const r of o.repeat) lines.push(`${o.env}: ${r}`);
    if (o.policy.length) lines.push(`${o.env}: the sync changed the entries of ${o.policy.join(", ")}`);
  }
  return lines.sort();
}
