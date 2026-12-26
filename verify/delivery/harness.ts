import { mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NAME } from "../../src/name.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { effective } from "../../src/policy/resolve.js";
import { sync, type SyncResult } from "../../src/sync.js";
import { git, tempDir } from "../../tests/helpers/git.js";
import { AGENTS, fakeClaude, loads, type AgentId, type Start } from "./agents.js";
import { reportsOf } from "./reported.js";
import { envText, ITEMS, policyText, REPO_A, SCOPES, SKILLS, startForm, type Env, type Item, type Scope } from "./space.js";

// One environment, end to end: build a scratch HOME, run the real `sync` (pull, capture, commit, render) in it, start
// every agent in every scope by reading its files back, and compare each item with effective().

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];

export interface Fixture {
  root: string;
  home: string;
  clone: string;
  starts: Record<string, Start>;
}

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function repo(dir: string, origin: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", origin);
}

const skillMd = (name: string, what: string) => `---\nname: ${name}\ndescription: ${what}\n---\n`;

// HOME holds the skills clone (with a bare remote), checkouts a and b under the search root, a linked worktree of a,
// a plain folder and a checkout c outside the search root.
export function build(env: Env, policy: string): Fixture {
  const root = tempDir();
  const home = join(root, "home");
  const clone = join(home, "skills");
  const a = join(home, "code/a");
  const b = join(home, "code/b");
  const wt = join(home, "worktrees/a-feature");
  const plain = join(home, "notes");
  const c = join(home, "elsewhere/c");

  const bare = join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(clone, { recursive: true });
  git(clone, "init", "-q", "-b", "main");
  git(clone, "remote", "add", "origin", bare);
  write(join(clone, "enplace.toml"), policy);
  for (const s of SKILLS) write(join(clone, s, "SKILL.md"), skillMd(s, "library copy"));
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", "seed");
  git(clone, "push", "-q", "-u", "origin", "main");

  repo(a, "git@github.com:o/a.git");
  repo(b, "git@github.com:o/b.git");
  repo(c, "git@github.com:o/c.git");
  mkdirSync(plain, { recursive: true });
  if (env.tracked) {
    for (const r of [".agents/skills", ".claude/skills"]) for (const s of SKILLS) write(join(a, r, s, "SKILL.md"), skillMd(s, "repo copy"));
    git(a, "add", ".agents/skills", ".claude/skills");
    git(a, "commit", "-q", "-m", "team skills");
  }
  mkdirSync(dirname(wt), { recursive: true });
  git(a, "worktree", "add", "-q", "-b", "feature", wt);

  write(join(home, ".config", NAME, "device.toml"),
    `device = "t"\nrepo = ${JSON.stringify(clone)}\nsearch_roots = [${JSON.stringify(join(home, "code"))}]\n\n[triggers]\ntimer = false\nwatch = false\ngit_hooks = false\nserve = false\n`);
  write(join(home, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
  write(join(home, ".pi/agent/trust.json"), JSON.stringify(env.trust ? Object.fromEntries([a, wt, b, c].map((d) => [d, true])) : {}));
  if (env.trust) write(join(home, ".codex/config.toml"), [a, b, c].map((d) => `[projects.${JSON.stringify(d)}]\ntrust_level = "trusted"\n`).join("\n"));
  return {
    root, home, clone,
    starts: {
      "checkout a": { dir: a, checkout: a },
      "linked worktree of a": { dir: wt, checkout: a },
      "checkout b": { dir: b, checkout: b },
      "plain folder": { dir: plain, checkout: null },
      "undiscovered repo c": { dir: c, checkout: c },
    },
  };
}

export async function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const runSync = (fx: Fixture, here: boolean): Promise<SyncResult> =>
  sync({ scope: here ? "here" : "all", quiet: true }, {
    run: fakeClaude(fx.home), cwd: here ? fx.starts["checkout a"]!.dir : fx.home, env: process.env,
    getSecret: async () => null, setSecret: async () => undefined, managedSettingsFile: join(fx.home, "managed-settings.json"),
  });

function commitPolicy(fx: Fixture, text: string) {
  writeFileSync(join(fx.clone, "enplace.toml"), text);
  git(fx.clone, "commit", "-q", "-am", "policy");
  git(fx.clone, "push", "-q");
}

// scope name -> agent -> the names it loads
type Matrix = Record<string, Record<AgentId, string[]>>;

function observe(fx: Fixture): Matrix {
  return Object.fromEntries(SCOPES.map((s) => [s.name, Object.fromEntries(AGENTS.map((a) => {
    const l = loads(a, fx.home, fx.starts[s.name]!);
    return [a, [...l.skills, ...l.mcp].sort()];
  }))])) as Matrix;
}

// Every agent config file and checkout file, so a second sync that rewrites anything shows up. Of enplace's own config
// folder only antigravity/ counts: it holds Antigravity's user skill links (src/agents/antigravity.ts), and the rest is
// state, journal and lock files that every sync stamps.
function snapshot(fx: Fixture): Record<string, string> {
  const out: Record<string, string> = {};
  const own = join(fx.home, ".config", NAME);
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (p === fx.clone || e.name === ".git" || (dir === own && e.name !== "antigravity")) continue;
      if (e.isSymbolicLink()) out[p] = `link:${readlinkSync(p)}`;
      else if (e.isDirectory()) walk(p);
      else out[p] = readFileSync(p, "utf8");
    }
  };
  walk(fx.home);
  return out;
}

export interface Failure {
  reach: string;
  env: string;
  agent: AgentId;
  scope: string;
  item: string;
  verdict: "loads but policy says off" | "policy says on but does not load" | "loads but the --here sync changed it" | "does not load but the --here sync changed it";
  reported: string;
}

export interface Outcome {
  env: string;
  failures: Failure[];
  // mismatched cells the product promises that way, by the EXCUSES entry that covers them
  excused: Record<string, number>;
  // anything other than an empty change list, an unchanged matrix and unchanged files on the second identical sync
  repeat: string[];
  // checked entries the sync changed in the policy it was given
  policy: string[];
}

type Policy = ReturnType<typeof parsePolicy>["policy"];
const parse = (text: string) => parsePolicy(text, SKILLS).policy;
const onAt = (p: Policy, agent: AgentId, repo: string | null, item: Item) => effective(p, agent, repo)[item.kind].includes(item.name);
const entryOf = (p: Policy, item: Item) => JSON.stringify([p.skills[item.name] ?? p.mcp[item.name], p.reach[item.id]]);

interface Mismatch {
  env: Env;
  scope: Scope;
  agent: AgentId;
  item: Item;
  has: boolean;
  policy: Policy;
  start: Policy | null;
}

// Mismatches the product promises on purpose, each with where it says so. They are counted, never failed.
const EXCUSES: { why: string; covers: (m: Mismatch) => boolean }[] = [
  {
    // The other direction, an item --here keeps at user scope after its entry turned it off, is reported as reach_gap
    // (links.ts and mcp.ts, docs/repo-items-and-overlays.md "sync --here moves no user-scope link"), so it is not excused.
    why: "--here does not place an item its entry newly turns on at user scope; a full sync does (sync.ts: user-scope settings, like user-scope placement, change only in a full sync)",
    covers: (m) => !!m.start && m.scope.here && !m.has && onAt(m.policy, m.agent, null, m.item) && !onAt(m.start, m.agent, null, m.item),
  },
  {
    why: "a retired skill a repo ships stays as the repo ships it (docs/repo-items-and-overlays.md)",
    covers: (m) => m.item.kind === "skills" && m.has && m.env.tracked && m.scope.repo === REPO_A && m.policy.skills[m.item.name]?.lifecycle === "retired",
  },
];

export async function check(env: Env): Promise<Outcome> {
  const target = policyText();
  const from = startForm(env);
  const fx = build(env, from ? policyText(from) : target);
  try {
    return await withHome(fx.home, async () => {
      let before: Matrix | null = null;
      if (from) {
        await runSync(fx, false);
        before = observe(fx);
        commitPolicy(fx, target);
      }
      const run = await runSync(fx, !!from);
      const after = observe(fx);
      const files = snapshot(fx);
      const policy = parse(target);
      const start = from ? parse(policyText(from)) : null;

      const failures: Failure[] = [];
      const excused: Record<string, number> = {};
      for (const s of SCOPES) {
        for (const agent of AGENTS) {
          for (const item of ITEMS) {
            const has = after[s.name]![agent].includes(item.name);
            const kept = !!before && !s.here;
            const want = kept ? before![s.name]![agent].includes(item.name) : onAt(policy, agent, s.repo, item);
            const cell = { agent, repo: s.repo, discovered: s.discovered, kind: item.kind };
            if (has === want || reportsOf(run, item.name, false, cell).length) continue;
            const excuse = EXCUSES.find((e) => e.covers({ env, scope: s, agent, item, has, policy, start }));
            if (excuse) {
              excused[excuse.why] = (excused[excuse.why] ?? 0) + 1;
              continue;
            }
            const other = reportsOf(run, item.name, true, cell);
            failures.push({
              reach: `${item.kind === "skills" ? "skill" : "server"} ${item.form.name}`, env: envText(env), agent, scope: s.name, item: item.id,
              verdict: kept
                ? (has ? "loads but the --here sync changed it" : "does not load but the --here sync changed it")
                : (has ? "loads but policy says off" : "policy says on but does not load"),
              reported: other.length ? `reported only as ${other.join(", ")}` : "nothing reported",
            });
          }
        }
      }

      const again = await runSync(fx, !!from);
      const repeat: string[] = [];
      if (again.changed.length) repeat.push(`second sync changed: ${again.changed.map((c) => `${c.operation} ${c.item}`).join("; ")}`);
      if (JSON.stringify(observe(fx)) !== JSON.stringify(after)) repeat.push("second sync changed what an agent loads");
      const files2 = snapshot(fx);
      const moved = [...new Set([...Object.keys(files), ...Object.keys(files2)])].filter((p) => files[p] !== files2[p]);
      if (moved.length) repeat.push(`second sync rewrote ${moved.map((p) => p.slice(fx.home.length + 1)).join(", ")}`);
      // A sync adds entries of its own (the bundled skill), so only the checked entries must survive as written.
      const written = parse(readFileSync(join(fx.clone, "enplace.toml"), "utf8"));
      const changedEntries = ITEMS.filter((i) => entryOf(written, i) !== entryOf(policy, i)).map((i) => i.id);
      return { env: envText(env), failures, excused, repeat, policy: changedEntries };
    });
  } finally {
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 3 });
  }
}
