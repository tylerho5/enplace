import { AGENTS } from "./agents.js";

// The configuration space the delivery check enumerates, as data. One generic path (harness.ts) consumes every row.
//
// Each reach form is its own item in one policy: one skill and one server per form. effective() reads only the
// item's own entry, and planLinks, planOverrides and planMcp plan per name, so one policy holding every form covers
// each form in every environment while the items still share every file they land in. The product of skill form by
// server form (18 x 17 policies) would add pairs that share no decision, at about 7 seconds of git per sync.

export const REPO_A = "github.com/o/a";
export const REPO_B = "github.com/o/b";
export const REPO_C = "github.com/o/c";

export interface ReachForm {
  name: string;
  slug: string;
  // the entry's keys, written inline in its TOML table
  keys: string;
  skillOnly?: boolean;
}

const NOT_A = `repos = { except = ["${REPO_A}"] }`;

export const REACH_FORMS: ReachForm[] = [
  { name: "everywhere", slug: "everywhere", keys: "" },
  { name: "off", slug: "off", keys: "agents = []" },
  { name: "only repo a", slug: "only-a", keys: `repos = ["${REPO_A}"]` },
  { name: "everywhere except repo a", slug: "not-a", keys: NOT_A },
  // repo c is cloned outside search_roots, so the device never discovers the repo these entries name
  { name: "only repo c", slug: "only-c", keys: `repos = ["${REPO_C}"]` },
  { name: "everywhere except repo c", slug: "not-c", keys: `repos = { except = ["${REPO_C}"] }` },
  ...AGENTS.map((a) => ({ name: `only ${a}`, slug: `only-${a}`, keys: `agents = ["${a}"]` })),
  ...AGENTS.map((a) => ({ name: `everywhere except ${a}`, slug: `not-${a}`, keys: `agents = { except = ["${a}"] }` })),
  ...AGENTS.map((a) => ({ name: `${a} denied in repo a`, slug: `${a}-denied-in-a`, keys: `on = [{ agents = { except = ["${a}"] } }, { agents = ["${a}"], ${NOT_A} }]` })),
  { name: "user scope only", slug: "user-only", keys: `repos = ["user"]` },
  { name: "retired", slug: "retired", keys: `lifecycle = "retired"`, skillOnly: true },
];

export type Kind = "skills" | "mcp";

export interface Item {
  kind: Kind;
  name: string;
  id: string;
  form: ReachForm;
}

export const ITEMS: Item[] = [
  ...REACH_FORMS.map((form): Item => ({ kind: "skills", name: `s-${form.slug}`, id: `skill:s-${form.slug}`, form })),
  ...REACH_FORMS.filter((f) => !f.skillOnly).map((form): Item => ({ kind: "mcp", name: `m-${form.slug}`, id: `mcp:m-${form.slug}`, form })),
];
export const SKILLS = ITEMS.filter((i) => i.kind === "skills").map((i) => i.name);

// Every item at its own reach form, or every item at one form (where a --here run starts from).
export function policyText(at?: ReachForm): string {
  const keys = (i: Item) => (at && !i.form.skillOnly ? at : i.form).keys;
  const mcp = ITEMS.filter((i) => i.kind === "mcp").map((i) => `${i.name} = { command = "npx", args = ["-y", "${i.name}"]${keys(i) && `, ${keys(i)}`} }`);
  const skills = ITEMS.filter((i) => i.kind === "skills").map((i) => `${i.name} = {${keys(i) && ` ${keys(i)} `}}`);
  return `[mcp]\n${mcp.join("\n")}\n\n[skills]\n${skills.join("\n")}\n`;
}

export interface Env {
  // repo a commits its own copy of every skill in .agents/skills and .claude/skills
  tracked: boolean;
  // Pi's trust.json and Codex's [projects] trust every checkout and worktree
  trust: boolean;
  // full: one `sync` with the policy. here-from-*: a full `sync` with every item on everywhere (or off), then
  // `sync --here` in repo a with the policy.
  sync: "full" | "here-from-everywhere" | "here-from-off";
}

export const ENVS: Env[] = [false, true].flatMap((tracked) =>
  [true, false].flatMap((trust) => (["full", "here-from-everywhere", "here-from-off"] as const).map((sync) => ({ tracked, trust, sync }))));

const SYNC_TEXT: Record<Env["sync"], string> = {
  full: "full sync",
  "here-from-everywhere": "--here in a after a full sync with everything on",
  "here-from-off": "--here in a after a full sync with everything off",
};

export const envText = (e: Env) =>
  [e.tracked ? "repo a ships its own copy" : "no repo copy", e.trust ? "trusted" : "untrusted", SYNC_TEXT[e.sync]].join(", ");

// The form every item had in the full sync before a --here run.
export const startForm = (e: Env): ReachForm | null =>
  e.sync === "full" ? null : REACH_FORMS.find((f) => f.slug === (e.sync === "here-from-off" ? "off" : "everywhere"))!;

// Where the check starts an agent session, and the repo identity the policy sees there (null: user scope only).
export interface Scope {
  name: string;
  repo: string | null;
  // a --here sync in repo a renders these scopes; the rest must keep what they loaded before it
  here: boolean;
  // a full sync renders this place: a checkout under search_roots or a linked worktree of one
  discovered: boolean;
}

export const SCOPES: Scope[] = [
  { name: "checkout a", repo: REPO_A, here: true, discovered: true },
  { name: "linked worktree of a", repo: REPO_A, here: true, discovered: true },
  { name: "checkout b", repo: REPO_B, here: false, discovered: true },
  { name: "plain folder", repo: null, here: false, discovered: false },
  { name: "undiscovered repo c", repo: REPO_C, here: false, discovered: false },
];
