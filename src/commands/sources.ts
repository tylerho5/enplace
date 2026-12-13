import { runGit } from "../git.js";
import { NAME } from "../name.js";
import { agentLabel, type Effect, type Result } from "../output.js";
import { setReach, writeSource } from "../policy/edit.js";
import { everywhere, holdsTarget, nowhere, sameReach } from "../policy/reach.js";
import { sourceUrlCredential } from "../policy/parse.js";
import { NATIVE_AGENTS, type SourceDef, type SourceFields, type SourceMode } from "../policy/types.js";
import { redactRepoArg, redactUrl } from "../redact.js";
import { bareDir, commitsBehind, ensurePinTree, fetchSource, refHead, scanSkills, skillDirs, type FetchOutcome } from "../sources/cache.js";
import { pluginName } from "../sources/native.js";
import { noChange, propose } from "./change.js";
import {
  EVERYWHERE, closest, listText, loadWorkspace, note, refused, result, unknown, usage,
  type Invocation, type Workspace,
} from "./common.js";

const GIT_TIMEOUT_MS = 60_000;
const ALIAS = /^[a-z0-9][a-z0-9-]*$/;
const isWorkspace = (w: Workspace | Result): w is Workspace => "policy" in w;
const fieldsOf = ({ skills: _skills, ...fields }: SourceDef): SourceFields => fields;
const isResult = (x: Record<string, string> | Result): x is Result => "needsYou" in x;
const itemOf = (alias: string) => `source:${alias}`;

export interface SourceAddFlags {
  ref?: string;
  path?: string;
  mode: string[];
  native: string[];
  pick: string[];
  adopt: boolean;
  follow: boolean;
}

export interface SourceDiffJson {
  source: string;
  pin: string;
  ref: string;
  head: string;
  behind: number;
  commits: { sha: string; subject: string }[];
  skills: { name: string; status: "added" | "modified" | "deleted"; patch: string }[];
  outside: { path: string; status: string }[];
}

function fetchRefusal(alias: string, repo: string, out: Exclude<FetchOutcome, { state: "ok" }>): Result {
  const url = redactUrl(repo);
  const code = out.state === "offline" ? "source_offline" : out.state === "auth" ? "source_auth" : "source_fetch_failed";
  const why = out.state === "auth"
    ? `the remote refused this device's git credentials for ${url}`
    : `${url} could not be fetched (${out.detail})`;
  return refused(code, {
    effectNote: "None. The source could not be fetched.",
    unchanged: `${itemOf(alias)}: ${why}`,
    needs: out.state === "auth" ? "Set up an SSH key or run gh auth setup-git" : "Check the URL and your connection",
    next: "Fix that, then retry",
  });
}

function unknownSource(ws: Workspace, alias: string): Result {
  return unknown("source", alias, closest(alias, Object.keys(ws.policy.sources)), "the [sources] tables in enplace.toml");
}

function assignments(flag: string, values: string[]): Record<string, string> | Result {
  const out: Record<string, string> = {};
  for (const v of values.flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean)) {
    const at = v.indexOf("=");
    if (at <= 0 || at === v.length - 1) return usage(`${flag} takes agent=value, such as claude=native; got ${v}.`);
    out[v.slice(0, at)] = v.slice(at + 1);
  }
  return out;
}

type ModeRequest = { modes: Record<string, SourceMode>; native: Record<string, string> };

function modeRequest(f: { mode: string[]; native: string[] }): ModeRequest | Result {
  const modeFlags = assignments("--mode", f.mode);
  if (isResult(modeFlags)) return modeFlags;
  const native = assignments("--native", f.native);
  if (isResult(native)) return native;
  const modes: Record<string, SourceMode> = {};
  for (const [agent, mode] of Object.entries(modeFlags)) {
    if (mode !== "flat" && mode !== "native") return usage(`--mode takes agent=flat or agent=native; got ${agent}=${mode}.`);
    modes[agent] = mode;
  }
  return { modes, native };
}

function addRequest(alias: string, f: SourceAddFlags): ModeRequest | Result {
  if (!ALIAS.test(alias)) return usage(`A source alias uses lowercase letters, digits and hyphens; got ${alias}.`);
  const req = modeRequest(f);
  if ("status" in req) return req;
  return { ...req, modes: { ...Object.fromEntries(NATIVE_AGENTS.map((a) => [a, "flat" as const])), ...req.modes } };
}

function nativeRefusal(ws: Workspace, alias: string, tree: string, modes: Record<string, SourceMode>): Result | null {
  for (const [agent, mode] of Object.entries(modes)) {
    if (mode !== "native") continue;
    const lever = ws.registry[agent]?.nativeInstall;
    if (lever && pluginName(lever, tree, alias) !== null) continue;
    return refused("native_unsupported", {
      effectNote: "None. The agent cannot install this source natively.",
      unchanged: `${agentLabel(agent)} cannot install ${itemOf(alias)} natively: ${lever ? "the tree has no plugin manifest" : "it has no native install"}`,
      needs: `Use flat mode for ${agent}`, next: `Retry with --mode ${agent}=flat`,
    });
  }
  return null;
}

export function sourceAdd(inv: Invocation, alias: string, repo: string, f: SourceAddFlags): Promise<Result> {
  return propose(inv, async (ws) => {
    if (sourceUrlCredential(repo)) {
      return refused("url_has_credentials", {
        effectNote: "None. The URL was refused.",
        unchanged: `Source add. The URL ${redactRepoArg(repo)} carries a username or token`,
        needs: "Use an SSH URL or an https URL with a git credential helper; a token in the URL is not kept, so later syncs would fail to authenticate",
        next: "Retry with a URL that has no credentials",
      });
    }
    const req = addRequest(alias, f);
    if ("status" in req) return req;
    if (ws.policy.sources[alias]) {
      return refused("source_exists", {
        effectNote: "None. The source already exists.", unchanged: `${itemOf(alias)} is already defined in enplace.toml`,
        needs: `Use ${NAME} source update to move its pin`, next: `Run ${NAME} source update ${alias}`,
      });
    }
    const ref = f.ref ?? "main";
    const skillsPath = f.path ?? "skills";
    const url = redactUrl(repo);
    const fetched = await fetchSource(alias, repo);
    if (fetched.state !== "ok") return fetchRefusal(alias, repo, fetched);
    const pin = await refHead(alias, ref);
    const tree = pin ? await ensurePinTree(alias, pin) : null;
    if (!pin || !tree) {
      return refused("unknown_ref", {
        effectNote: "None. The branch was not found.", unchanged: `${url} has no branch ${ref}`,
        needs: "Name an existing branch with --ref", next: "Retry with --ref <branch>",
      });
    }
    const scan = scanSkills(tree, skillsPath, f.pick.length ? f.pick : undefined);
    if (scan.missingPicks.length) {
      return refused("source_pick_missing", {
        effectNote: "None. A picked skill does not exist.",
        unchanged: `${url} at ${pin.slice(0, 7)} has no skill named ${listText(scan.missingPicks)} under ${skillsPath}`,
        needs: "Fix the --pick names or --path", next: "Retry with names that exist in the repo",
      });
    }
    const unsupported = nativeRefusal(ws, alias, tree, req.modes);
    if (unsupported) return unsupported;
    const def: SourceFields = {
      repo, ref, follow: f.follow, pin, skillsPath, modes: req.modes, native: req.native, adopt: f.adopt, exclude: [],
      ...(f.pick.length ? { pick: f.pick } : {}),
    };
    // A source table with no reach keys reaches every agent everywhere.
    return {
      op: "source_add", summary: `Added ${itemOf(alias)} at ${pin.slice(0, 7)}${f.follow ? `, following ${ref}` : ""}`, items: [itemOf(alias)], targets: [EVERYWHERE],
      ask: { verb: "give", items: [itemOf(alias)] }, edit: (text) => writeSource(text, alias, def),
    };
  });
}

export function sourceRemove(inv: Invocation, alias: string): Promise<Result> {
  return propose(inv, (ws) => {
    if (!ws.policy.sources[alias]) return unknownSource(ws, alias);
    const item = itemOf(alias);
    return {
      op: "source_remove", summary: `Removed ${item}`, items: [item], targets: [EVERYWHERE], entry: item,
      edit: (text) => writeSource(text, alias, null),
    };
  });
}

// on reaches every agent everywhere, and off writes agents = [].
export function sourceSwitch(inv: Invocation, alias: string, on: boolean): Promise<Result> {
  return propose(inv, (ws) => {
    if (!ws.policy.sources[alias]) return unknownSource(ws, alias);
    const item = itemOf(alias);
    const current = ws.policy.reach[item];
    const want = on ? everywhere() : nowhere();
    const base = { items: [item], targets: [EVERYWHERE], summary: on ? `Turned ${item} on for every agent in every repo` : `Turned ${item} off`, entry: item };
    if (sameReach(current, want)) return noChange(ws, base, `${item} is already ${on ? "on" : "off"}`);
    const narrow = !holdsTarget(current, EVERYWHERE, ws.policy.groups);
    const hint = on
      ? `source on gives ${item} every agent in every repo. To give it fewer, run ${NAME} give ${item} --agent <id> --repo <repo> instead.`
      : narrow ? `To remove some agents or repos and keep the rest of ${item}'s reach, run ${NAME} deny ${item} --agent <id> --repo <repo> instead.` : undefined;
    return { ...base, op: on ? "source_on" : "source_off", edit: (text) => setReach(text, item, want), ...(hint ? { hint } : {}) };
  });
}

export function sourceSetMode(inv: Invocation, alias: string, f: { mode: string[]; native: string[]; adopt: boolean }): Promise<Result> {
  return propose(inv, async (ws) => {
    const def = ws.policy.sources[alias];
    if (!def) return unknownSource(ws, alias);
    const req = modeRequest(f);
    if ("status" in req) return req;
    if (!Object.keys(req.modes).length && !Object.keys(req.native).length && !f.adopt) {
      return usage("Name a change: --mode agent=flat|native, --native agent=id or --adopt.");
    }
    const item = itemOf(alias);
    if (Object.values(req.modes).includes("native")) {
      const tree = await ensurePinTree(alias, def.pin);
      if (!tree) {
        return refused("source_pin_missing", {
          effectNote: "None. The pinned tree is not on this device.", unchanged: `${item} at ${def.pin.slice(0, 7)} could not be checked out`,
          needs: `Run ${NAME} sync so the source is fetched`, next: "Sync, then retry",
        });
      }
      const unsupported = nativeRefusal(ws, alias, tree, req.modes);
      if (unsupported) return unsupported;
    }
    const fields = fieldsOf(def);
    const next: SourceFields = {
      ...fields, modes: { ...fields.modes, ...req.modes }, native: { ...fields.native, ...req.native }, adopt: fields.adopt || f.adopt,
    };
    const moved = Object.keys(req.modes).filter((a) => (def.modes[a] ?? "flat") !== req.modes[a]);
    const summary = moved.length
      ? `Set ${item} to ${listText(moved.map((a) => `${req.modes[a]} for ${agentLabel(a)}`))}`
      : `Updated ${item}'s native settings`;
    const base = { items: [item], targets: [EVERYWHERE], summary };
    const row = (state: Effect["state"]): Effect[] =>
      moved.map((agent) => ({ item, agent, scope: "user", layer: "source", before: def.modes[agent] ?? "flat", after: req.modes[agent]!, state }));
    return {
      ...base, op: "source_mode", edit: (text) => writeSource(text, alias, next), extraEffect: row,
      alreadyText: () => `${item} already has these settings. Nothing was written`,
    };
  });
}

const pinState = (def: Pick<SourceDef, "follow" | "ref">) => (def.follow ? `follows ${def.ref}` : "pinned");

// A --to pin stops a followed source following, or the next sync would move it back to the head.
export async function sourceUpdate(inv: Invocation, alias: string, f: { to?: string; follow?: boolean }): Promise<Result> {
  if (f.to && f.follow) return usage("--to pins a commit and --follow moves the pin to the branch head; use one.");
  return propose(inv, async (ws) => {
    const def = ws.policy.sources[alias];
    if (!def) return unknownSource(ws, alias);
    const item = itemOf(alias);
    const follow = f.follow ?? (f.to ? false : def.follow);
    let target = def.pin;
    if (f.to || f.follow !== false) {
      const fetched = await fetchSource(alias, def.repo);
      if (fetched.state !== "ok" && !f.to) return fetchRefusal(alias, def.repo, fetched);
      const found = f.to ?? (await refHead(alias, def.ref));
      if (!found) {
        return refused("unknown_ref", {
          effectNote: "None. The branch was not found.", unchanged: `${redactUrl(def.repo)} has no branch ${def.ref}`,
          needs: "Fix ref in enplace.toml", next: "Fix the file, then retry",
        });
      }
      if (!(await ensurePinTree(alias, found))) {
        return refused("unknown_commit", {
          effectNote: "None. The commit was not found.", unchanged: `${redactUrl(def.repo)} has no commit ${found}; --to needs the full 40-character sha`,
          needs: "Name a commit the repo has", next: `Run ${NAME} source diff ${alias} to see the commits`,
        });
      }
      target = found;
    }
    const [from, to] = [def.pin.slice(0, 7), target.slice(0, 7)];
    const after = { ...def, follow };
    const moved = target !== def.pin ? `Moved ${item} from ${from} to ${to}` : "";
    const switched = follow !== def.follow ? (follow ? `${item} follows ${def.ref}` : `${item} stopped following ${def.ref}`) : "";
    const summary = [moved, switched].filter(Boolean).join("; ");
    const base = { items: [item], targets: [EVERYWHERE], summary };
    if (!moved && !switched) return noChange(ws, base, `${item} is already at ${from}${follow ? `, following ${def.ref}` : ""}. Nothing was written`);
    const row = (state: Effect["state"]): Effect[] => [
      ...(moved ? [{ item, agent: "all", scope: "user", layer: "source", before: from, after: to, state }] : []),
      ...(switched ? [{ item, agent: "all", scope: "user", layer: "source", before: pinState(def), after: pinState(after), state }] : []),
    ];
    return { ...base, op: "source_update", edit: (text) => writeSource(text, alias, { ...fieldsOf(def), follow, pin: target }), extraEffect: row };
  });
}

const STATUS_WORD: Record<string, string> = { A: "added", D: "deleted" };

async function gitOut(alias: string, args: string[]): Promise<string> {
  const r = await runGit(bareDir(alias), args, { timeoutMs: GIT_TIMEOUT_MS });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().split("\n")[0] ?? ""}`);
  return r.stdout;
}

const posix = (p: string) => p.split(/[\\/]/).filter((s) => s && s !== ".").join("/");

async function buildDiff(alias: string, def: SourceDef, head: string, behind: number): Promise<SourceDiffJson> {
  const sub = posix(def.skillsPath);
  const prefix = sub ? `${sub}/` : "";
  const log = await gitOut(alias, ["log", "--format=%H%x09%s", `${def.pin}..${head}`]);
  const commits = log.split("\n").filter(Boolean).map((row) => {
    const [sha, ...subject] = row.split("\t");
    return { sha: sha!, subject: subject.join("\t") };
  });
  const before = new Set(await skillDirs(alias, def.pin, prefix));
  const after = new Set(await skillDirs(alias, head, prefix));
  const dirs = [...new Set([...before, ...after])].sort((a, b) => b.length - a.length);
  const names = await gitOut(alias, ["diff", "--no-renames", "--name-status", def.pin, head]);
  const changed = new Set<string>();
  const outside: SourceDiffJson["outside"] = [];
  for (const row of names.split("\n").filter(Boolean)) {
    const [code, ...rest] = row.split("\t");
    const path = rest.join("\t");
    const dir = dirs.find((d) => path.startsWith(`${d}/`));
    if (dir) changed.add(dir);
    else outside.push({ path, status: STATUS_WORD[code![0]!] ?? "modified" });
  }
  const skills: SourceDiffJson["skills"] = [];
  for (const dir of [...changed].sort()) {
    const patch = await gitOut(alias, ["diff", "--no-renames", def.pin, head, "--", dir]);
    skills.push({ name: dir.slice(dir.lastIndexOf("/") + 1), status: !before.has(dir) ? "added" : !after.has(dir) ? "deleted" : "modified", patch });
  }
  return { source: alias, pin: def.pin, ref: def.ref, head, behind, commits, skills, outside };
}

function diffLines(d: SourceDiffJson): string[] {
  const lines = [`Commits ${d.pin.slice(0, 7)}..${d.head.slice(0, 7)}:`, ...d.commits.map((c) => `  ${c.sha.slice(0, 7)} ${c.subject}`)];
  for (const s of d.skills) lines.push("", `Skill ${s.name} (${s.status}):`, s.patch);
  if (d.outside.length) lines.push("", "Outside the skills folder (no patch shown):", ...d.outside.map((o) => `  ${o.status} ${o.path}`));
  return lines;
}

export async function sourceDiff(inv: Invocation, alias: string): Promise<Result | { result: Result; lines: string[]; json: SourceDiffJson; page: true }> {
  const ws = await loadWorkspace(inv.deps);
  if (!isWorkspace(ws)) return ws;
  const def = ws.policy.sources[alias];
  if (!def) return unknownSource(ws, alias);
  const item = itemOf(alias);
  const fetched = await fetchSource(alias, def.repo);
  if (fetched.state !== "ok" && fetched.state !== "offline") return fetchRefusal(alias, def.repo, fetched);
  const head = await refHead(alias, def.ref);
  const behind = head ? await commitsBehind(alias, def.pin, def.ref) : null;
  if (!head || behind === null) {
    if (fetched.state === "offline") return fetchRefusal(alias, def.repo, fetched);
    return refused("unknown_commit", {
      effectNote: "None. The pin or branch was not found.", unchanged: `${redactUrl(def.repo)} has no commit ${def.pin.slice(0, 7)} reachable from ${def.ref}`,
      needs: `Choose another commit with ${NAME} source update ${alias} --to <sha>`, next: `Run ${NAME} source update ${alias} --to <sha>`,
    });
  }
  let json: SourceDiffJson;
  try {
    json = await buildDiff(alias, def, head, behind);
  } catch (e) {
    return refused("source_fetch_failed", {
      effectNote: "None. The diff could not be read.", unchanged: `${item}: ${(e as Error).message}`,
      needs: "Fetch the source again", next: `Run ${NAME} source diff ${alias}`,
    });
  }
  const unchanged = [note(behind ? "source_diff" : "already_matches", behind
    ? `${item} is ${behind} commit${behind === 1 ? "" : "s"} behind ${def.ref}. Nothing was written`
    : `${item} is at the head of ${def.ref}. Nothing was written`)];
  if (fetched.state === "offline") unchanged.push(note("source_offline", `Could not reach ${redactUrl(def.repo)}; the diff uses the last fetched state`));
  const res = result("no_change", {
    changedText: "Nothing. Diff is read-only.",
    effect: [{ item, agent: "all", scope: "user", layer: "source", before: def.pin.slice(0, 7), after: head.slice(0, 7), state: "unchanged" }],
    unchanged, next: behind ? [`${NAME} source update ${alias}`] : [],
  });
  return { result: res, lines: diffLines(json), json, page: true };
}
