import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { AgentDef } from "./agents/registry.js";
import { replaceFile } from "./fsedit.js";
import { runGit } from "./git.js";
import { discoverCheckouts, expandHome, listLibrary, type Checkout, type Device } from "./device.js";
import { NAME, POLICY_FILE } from "./name.js";
import type { Change, NeedsYou } from "./output.js";
import { setReach } from "./policy/edit.js";
import { give } from "./policy/reach.js";
import { createDirLink, linkKey, yamlGet, type LinkOptions } from "./render/links.js";
import { trackedPaths } from "./worktrees.js";
import { loadState, saveState, type State } from "./state.js";
import { parsePolicyAt } from "./sources/catalog.js";

export const SETTLE_MS = 10 * 60_000;
// A library edit commits sooner than a folder is adopted: committing never moves the files an editor holds open.
export const EDIT_SETTLE_MS = 60_000;

export type IntakeKind = "adopt" | "collision" | "personal_or_team" | "check_failed" | "unsafe_name" | "nested_repo";

export interface IntakeCandidate {
  kind: IntakeKind;
  name: string;
  path: string;
  agents: string[];
  author?: string;
  needsYou?: NeedsYou;
}

export interface IntakeOptions {
  checkouts?: Checkout[];
  state?: State;
  settle?: boolean;
}

export interface AdoptOptions {
  now?: Date;
  state?: State;
  link?: LinkOptions;
  settle?: boolean;
  linkBack?: boolean;
  rename?: (from: string, to: string) => Promise<void>;
  remove?: (path: string) => Promise<void>;
  // Runs right before the policy write; true means the file changed since policyText was read, so adopt backs out.
  beforeWrite?: () => boolean;
}

export interface AdoptResult {
  changed: Change[];
  needsYou: NeedsYou[];
  text: string;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export async function isSkillDir(dir: string): Promise<boolean> {
  try {
    return (await lstat(dir)).isDirectory() && (await lstat(join(dir, "SKILL.md"))).isFile();
  } catch {
    return false;
  }
}

// A skill folder that is its own git clone: adopting it would push a bare gitlink.
export function nestedRepo(path: string): boolean {
  try {
    return existsSync(join(path, ".git"));
  } catch {
    return false;
  }
}

const nestedNeedsYou = (path: string): NeedsYou => ({
  reason_code: "intake_nested_repo",
  action: `${path} contains its own .git, so ${NAME} did not adopt it. Remove ${join(path, ".git")}, then run ${NAME} adopt ${path}; the upstream history is yours to keep or drop.`,
});

async function realSkillDirs(root: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isDirectory() && (await isSkillDir(join(root, e.name)))) out.push(join(root, e.name));
  }
  return out;
}

export async function newestMtime(dir: string): Promise<number> {
  let newest = (await lstat(dir)).mtimeMs;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? await newestMtime(p) : (await lstat(p)).mtimeMs);
  }
  return newest;
}

export async function settled(path: string, now: Date, ms = SETTLE_MS): Promise<boolean> {
  return now.getTime() - (await newestMtime(path)) >= ms;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

type Tracked = "tracked" | "untracked" | "failed";

export async function userScopeTracked(path: string, policyRepo: string): Promise<Tracked> {
  const dir = dirname(path);
  const top = await runGit(dir, ["rev-parse", "--show-toplevel"]).catch(() => null);
  if (top === null) return "failed";
  if (top.status !== 0) return /not a git repository/i.test(top.stderr) ? "untracked" : "failed";
  try {
    const root = await realpath(top.stdout.trim());
    if (root === (await realpath(policyRepo).catch(() => policyRepo))) return "untracked";
    const real = join(await realpath(dir), basename(path));
    const t = await trackedPaths(root, [real]);
    return t === null ? "failed" : t.size > 0 ? "tracked" : "untracked";
  } catch {
    return "failed";
  }
}

export function frontmatterAuthor(dir: string): string | undefined {
  let text = "";
  try {
    text = readFileSync(join(dir, "SKILL.md"), "utf8");
  } catch {
    return undefined;
  }
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (fm === undefined) return undefined;
  return yamlGet(fm, "author") || yamlGet(fm, "metadata.author") || undefined;
}

export const authorSlug = (author: string) =>
  author.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|[-.]+$/g, "");

export async function scanIntake(
  device: Device, registry: Record<string, AgentDef>, now: Date, opts: IntakeOptions = {},
): Promise<IntakeCandidate[]> {
  const state = opts.state ?? loadState();
  const library = listLibrary(device.repo);
  const out: IntakeCandidate[] = [];
  const agents = Object.values(registry);
  const seen = new Set<string>();

  const users = new Map<string, string[]>();
  for (const a of agents) {
    for (const r of a.skillRoots.user) {
      const root = expandHome(r.path);
      users.set(root, [...(users.get(root) ?? []), a.id]);
    }
  }
  for (const [root, ids] of users) {
    for (const path of await realSkillDirs(root)) {
      try {
        const key = realpathSync(path);
        if (seen.has(key) || state.links[path] !== undefined || state.links[linkKey(path)] !== undefined) continue;
        seen.add(key);
        const name = basename(path);
        const base = { name, path, agents: ids };
        if (!SAFE_NAME.test(name)) {
          out.push({ ...base, kind: "unsafe_name", needsYou: { reason_code: "unsafe_skill_name", action: `Rename ${path}; "${name}" cannot be used as a library folder name.` } });
          continue;
        }
        if (opts.settle !== false && !(await settled(path, now))) continue;
        const tracked = await userScopeTracked(path, device.repo);
        if (tracked === "tracked") continue;
        if (tracked === "failed") {
          out.push({
            ...base, kind: "check_failed",
            needsYou: { reason_code: "tracked_check_failed", action: `Could not check whether ${path} is tracked by git; fix the checkout, then sync again.` },
          });
          continue;
        }
        if (library.has(name) || out.some((c) => c.kind === "adopt" && c.name === name)) {
          out.push({
            ...base, kind: "collision",
            needsYou: { reason_code: "intake_collision", action: `${path} has the same name as a skill already in the library; rename or remove one.` },
          });
          continue;
        }
        if (nestedRepo(path)) {
          out.push({ ...base, kind: "nested_repo", needsYou: nestedNeedsYou(path) });
          continue;
        }
        out.push({ ...base, kind: "adopt", author: frontmatterAuthor(path) });
      } catch {
        continue;
      }
    }
  }

  for (const co of opts.checkouts ?? await discoverCheckouts(device)) {
    const scope = `repo:${co.identity ?? co.path}`;
    for (const wt of co.worktrees) {
      const found = new Map<string, string[]>();
      for (const a of agents) {
        for (const r of a.skillRoots.project) {
          for (const path of await realSkillDirs(join(wt, r.path))) found.set(path, [...(found.get(path) ?? []), a.id]);
        }
      }
      if (found.size === 0) continue;
      // git can't see through a tracked symlink, so check each skill at its real location, inside the real checkout.
      const root = await realpath(wt).catch(() => wt);
      const reals = new Map<string, string>();
      for (const path of found.keys()) {
        const real = await realpath(dirname(path)).then((d) => join(d, basename(path)), () => null);
        if (real !== null && inside(root, real)) reals.set(path, real);
      }
      const tracked = await trackedPaths(root, [...reals.values()]);
      if (!tracked) {
        out.push({
          kind: "check_failed", name: basename(wt), path: wt, agents: [],
          needsYou: { reason_code: "tracked_check_failed", scope, action: `git ls-files failed in ${wt}; fix the checkout, then sync again.` },
        });
        continue;
      }
      for (const [path, ids] of found) {
        const real = reals.get(path);
        if (real === undefined) continue;
        const key = realpathSync(path);
        if (tracked.has(real) || seen.has(key) || state.links[path] !== undefined || state.links[linkKey(path)] !== undefined) continue;
        seen.add(key);
        out.push({
          kind: "personal_or_team", name: basename(path), path, agents: [...new Set(ids)],
          needsYou: { reason_code: "personal_or_team", scope, action: `${path} is a new skill in a repo. Is it personal (move it to your library) or team (commit it)?` },
        });
      }
    }
  }
  return out;
}

async function copyVerified(from: string, to: string) {
  const list = async (dir: string, prefix = ""): Promise<string[]> => {
    const rows: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) rows.push(...(await list(p, `${prefix}${e.name}/`)));
      else rows.push(`${prefix}${e.name}:${(await lstat(p)).size}`);
    }
    return rows.sort();
  };
  // The copy lands under a name of its own and is renamed into place, so the destination is only
  // ever touched by that rename. A folder that appears while the copy runs is left alone.
  const tmp = `${to}.${NAME}-copy-${process.pid}.tmp`;
  await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  try {
    await cp(from, tmp, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, preserveTimestamps: true });
    const [a, b] = await Promise.all([list(from), list(tmp)]);
    if (a.join("\n") !== b.join("\n")) throw new Error(`copy of ${from} did not verify`);
    await replaceFile(tmp, to);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
}

async function moveDir(
  from: string, to: string, mv: (a: string, b: string) => Promise<void>,
  remove: (p: string) => Promise<void> = (p) => rm(p, { recursive: true, force: true }),
): Promise<"moved" | "source_left"> {
  await mkdir(dirname(to), { recursive: true });
  try {
    await mv(from, to);
    return "moved";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    await copyVerified(from, to);
    try {
      await remove(from);
      return "moved";
    } catch {
      return "source_left";
    }
  }
}

async function writeAtomic(file: string, text: string, stillCurrent: () => boolean): Promise<boolean> {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, text);
    if (await replaceFile(tmp, file, { stillCurrent })) return true;
    await rm(tmp, { force: true });
    return false;
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

class PolicyChanged extends Error {}

const errText = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

export async function adopt(
  candidate: IntakeCandidate, repo: string, policyText: string, opts: AdoptOptions = {},
): Promise<AdoptResult> {
  const refuse = (n: NeedsYou): AdoptResult => ({ changed: [], needsYou: [n], text: policyText });
  if (candidate.kind !== "adopt") {
    return refuse(candidate.needsYou ?? { reason_code: "not_adoptable", action: `${candidate.path} cannot be adopted.` });
  }
  const { name, path } = candidate;
  if (!SAFE_NAME.test(name)) return refuse({ reason_code: "unsafe_skill_name", action: `Rename ${path}; "${name}" cannot be used as a library folder name.` });
  if (nestedRepo(path)) return refuse(nestedNeedsYou(path));
  const slug = candidate.author ? authorSlug(candidate.author) : "";
  const dest = slug && SAFE_NAME.test(slug) ? join(repo, "installed", slug, name) : join(repo, name);
  const library = listLibrary(repo);
  if (library.has(name) || existsSync(dest)) {
    return refuse({ reason_code: "intake_collision", action: `${path} has the same name as a skill already in the library; rename or remove one.` });
  }

  const before = parsePolicyAt(repo, policyText, [name]);
  let text = policyText;
  try {
    text = setReach(text, `skill:${name}`, give(before.policy.reach[`skill:${name}`], { agents: null, repos: null }));
  } catch (e) {
    return refuse({ reason_code: "policy_invalid", action: `Could not add an entry for skill:${name} (${(e as Error).message}); fix ${POLICY_FILE}, then sync again.` });
  }
  const after = parsePolicyAt(repo, text, [name]);
  if (before.errors.length > 0 || after.errors.length > 0) {
    const first = (before.errors[0] ?? after.errors[0])!;
    return refuse({ reason_code: "policy_invalid", action: `${POLICY_FILE} has errors (${first.message}); fix it, then sync again.` });
  }

  const mv = opts.rename ?? rename;
  let state: State | undefined;
  if (opts.linkBack !== false) {
    try {
      state = opts.state ?? loadState();
    } catch (e) {
      return refuse({ reason_code: "state_unreadable", action: `Could not read the ownership state (${errText(e)}); fix it, then sync again.` });
    }
  }
  try {
    if (!(await isSkillDir(path)) || (opts.settle !== false && !(await settled(path, opts.now ?? new Date())))) {
      return refuse({ reason_code: "adopt_changed", action: `${path} changed since it was scanned; it was left where it is.` });
    }
  } catch {
    return refuse({ reason_code: "adopt_changed", action: `${path} changed since it was scanned; it was left where it is.` });
  }

  let moved: "moved" | "source_left";
  try {
    moved = await moveDir(path, dest, mv, opts.remove);
  } catch (e) {
    return refuse({ reason_code: "adopt_failed", action: `Could not move ${path} into the library (${errText(e)}); it was left where it is.` });
  }

  const policyFile = join(repo, POLICY_FILE);
  const policyUnchanged = () => !opts.beforeWrite?.();
  try {
    if (!policyUnchanged() || !(await writeAtomic(policyFile, text, policyUnchanged))) throw new PolicyChanged();
  } catch (e) {
    const changedMidWay = e instanceof PolicyChanged;
    const why = changedMidWay ? `${policyFile} changed` : `Could not write ${policyFile} (${errText(e)})`;
    let back: "moved" | "source_left";
    try {
      if (moved === "source_left") throw new Error("source still present");
      back = await moveDir(dest, path, mv, opts.remove);
    } catch {
      return refuse({ reason_code: "adopt_failed", action: `${why} and could not move ${name} back; it is now at ${dest} (original location ${path}).` });
    }
    if (back === "source_left") {
      return refuse({ reason_code: "adopt_failed", action: `${why}; ${name} was copied back to ${path}, but ${dest} could not be fully removed; remove it, then sync again.` });
    }
    if (changedMidWay) return refuse({ reason_code: "policy_changed_during_sync", action: `${policyFile} changed while ${name} was being adopted; ${path} was left where it is. Sync again.` });
    return refuse({ reason_code: "adopt_failed", action: `${why}; ${path} was left where it is.` });
  }

  const changed: Change[] = [
    { operation: "adopt", item: `skill:${name}`, summary: `Moved ${path} into the library at ${dest}` },
    { operation: "give", item: `skill:${name}`, summary: `Gave skill:${name} to every agent everywhere` },
  ];
  const needsYou: NeedsYou[] = [];
  if (moved === "source_left") {
    needsYou.push({ reason_code: "source_cleanup_incomplete", action: `${name} was copied to ${dest}, but ${path} could not be fully removed; remove it, then sync again.` });
    return { changed, needsYou, text };
  }
  if (opts.linkBack === false) return { changed, needsYou, text };
  const link = await createDirLink(dest, path, opts.link);
  for (const p of link.leftovers) needsYou.push({ reason_code: "stray_link", action: `Remove ${p}; an agent may load it as an extra skill.` });
  if (link.kind === "failed") {
    needsYou.push({ reason_code: "link_back_failed", action: `${name} is now in the library at ${dest}, but ${path} could not be linked back; fix it, then sync again.` });
  } else {
    state!.links[linkKey(path)] = dest;
    try {
      const blocked = saveState(state!);
      if (blocked) needsYou.push(blocked);
    } catch (e) {
      needsYou.push({ reason_code: "state_save_failed", action: `${path} was linked to ${dest} but the ownership state could not be saved (${errText(e)}); fix it, then sync again.` });
    }
  }
  return { changed, needsYou, text };
}
