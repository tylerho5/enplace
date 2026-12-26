import { existsSync } from "node:fs";
import { join } from "node:path";
import { listLibrary } from "../device.js";
import { repoSkillNames } from "../inventory.js";
import { gitObjects, runGit } from "../git.js";
import { NAME, POLICY_FILE } from "../name.js";
import type { NeedsYou, Unchanged } from "../output.js";
import { writeSource } from "../policy/edit.js";
import { parsePolicy } from "../policy/parse.js";
import type { Policy, PolicyError, SourceDef } from "../policy/types.js";
import { redactUrl } from "../redact.js";
import { ensurePinTree, fetchSource, isAncestor, pinTree, refHead, scanSkills, sourceRoot } from "./cache.js";

export interface SourceSkills {
  alias: string;
  tree: string | null;
  skills: Map<string, string>;
  missingPicks: string[];
  duplicates: string[];
  unsafe: string[];
}

export function sourceCatalog(policy: Policy): Record<string, SourceSkills> {
  const out: Record<string, SourceSkills> = {};
  for (const [alias, def] of Object.entries(policy.sources)) {
    const tree = pinTree(alias, def.pin);
    if (!existsSync(tree)) {
      out[alias] = { alias, tree: null, skills: new Map(), missingPicks: [], duplicates: [], unsafe: [] };
      continue;
    }
    out[alias] = { alias, tree, ...scanSkills(tree, def.skillsPath, def.pick) };
  }
  return out;
}

export function sourceSkillNames(text: string): Record<string, string[] | null> {
  const { policy } = parsePolicy(text, []);
  return Object.fromEntries(
    Object.entries(sourceCatalog(policy)).map(([alias, s]) => [alias, s.tree === null ? null : [...s.skills.keys()]]),
  );
}

export function parsePolicyAt(repo: string, text: string, extra: string[] = []): { policy: Policy; errors: PolicyError[] } {
  return parsePolicy(text, [...listLibrary(repo).keys(), ...extra], sourceSkillNames(text), undefined, repoSkillNames(repo));
}

// A pin counts as held while some branch of the bare clone still reaches it.
async function pinReachable(alias: string, pin: string): Promise<boolean> {
  try {
    const r = await runGit(join(sourceRoot(alias), "repo.git"), ["for-each-ref", "--count=1", "--contains", pin, "refs/heads"]);
    return r.status === 0 && r.stdout !== "";
  } catch {
    return false;
  }
}

export interface PinMove {
  alias: string;
  ref: string;
  from: string;
  to: string;
}

// The pin stays unless the head is provably not behind it; a rewritten ref, which shares no line with the pin, moves it.
async function followHead(alias: string, def: SourceDef): Promise<string | null> {
  const head = await refHead(alias, def.ref);
  if (!head || head === def.pin || (await isAncestor(alias, head, def.pin)) !== false) return null;
  return (await ensurePinTree(alias, head)) ? head : null;
}

export async function refreshSources(text: string, opts: { follow?: boolean; signal?: AbortSignal } = {}): Promise<{ needsYou: NeedsYou[]; notes: Unchanged[]; text: string; moves: PinMove[] }> {
  const out = { needsYou: [] as NeedsYou[], notes: [] as Unchanged[], text, moves: [] as PinMove[] };
  const { policy } = parsePolicy(text, []);
  for (const [alias, def] of Object.entries(policy.sources)) {
    const item = `source:${alias}`;
    const url = redactUrl(def.repo);
    const fetched = await fetchSource(alias, def.repo, opts.signal);
    if (opts.signal?.aborted) return out;
    if (fetched.state === "offline") {
      const reason = `Could not reach ${url}; ${item} stays at its last fetched state`;
      out.notes.push({ items: [item], reason_code: "source_offline", reason, text: `${reason}.` });
      continue;
    }
    if (fetched.state === "auth") {
      out.needsYou.push({
        reason_code: "source_auth",
        action: `Could not fetch ${item} from ${url}: the remote refused this device's git credentials. Set up an SSH key or run gh auth setup-git, then sync again.`,
      });
    } else if (fetched.state === "failed") {
      out.needsYou.push({ reason_code: "source_fetch_failed", action: `Could not fetch ${item} from ${url} (${fetched.detail}); check the URL and access, then sync again.` });
    }
    const head = fetched.state === "ok" && opts.follow !== false && def.follow ? await followHead(alias, def) : null;
    if (head) {
      const { skills: _skills, ...fields } = def;
      out.text = writeSource(out.text, alias, { ...fields, pin: head });
      out.moves.push({ alias, ref: def.ref, from: def.pin, to: head });
    }
    const tree = await ensurePinTree(alias, def.pin);
    if (!head && fetched.state === "ok" && (!tree || !(await pinReachable(alias, def.pin)))) {
      out.needsYou.push({
        reason_code: "source_pin_missing",
        action: `${item} is pinned to ${def.pin.slice(0, 7)}, which ${url} no longer has${tree ? "; the copy on this device keeps serving" : ""}. Run ${NAME} source update ${alias} --to <sha> to choose another commit.`,
      });
    }
  }
  return out;
}

// A build without follow support rewrites a source table without the key. A deliberate stop (--no-follow, --to)
// changes only follow and pin, so a commit that drops follow and changes anything else is reported.
export async function droppedFollows(repo: string, since: string, until = "HEAD"): Promise<NeedsYou[]> {
  const log = await runGit(repo, ["log", "--format=%H", `${since}..${until}`, "--", POLICY_FILE]);
  if (log.status !== 0) return [];
  const sourcesAt = (spec: string) => objects.read(spec).then((text) => (text === null ? {} : parsePolicy(text, []).policy.sources));
  const settings = ({ pin: _p, follow: _f, skills: _s, ...rest }: SourceDef) => JSON.stringify(rest);
  const out: NeedsYou[] = [];
  // One process serves both reads of every commit in the range, and closes even where a read throws.
  const objects = gitObjects(repo);
  try {
    for (const sha of log.stdout.split("\n").filter(Boolean)) {
      const [before, after] = await Promise.all([sourcesAt(`${sha}^:${POLICY_FILE}`), sourcesAt(`${sha}:${POLICY_FILE}`)]);
      for (const [alias, was] of Object.entries(before)) {
        const now = after[alias];
        if (!was.follow || !now || now.follow || settings(was) === settings(now)) continue;
        out.push({
          reason_code: "source_follow_dropped",
          action: `source:${alias} stopped following ${was.ref} in commit ${sha.slice(0, 7)}, which also rewrote its other settings, as an ${NAME} build without follow support does. Upgrade ${NAME} on every device, then run ${NAME} source update ${alias} --follow.`,
        });
      }
    }
  } finally {
    objects.close();
  }
  return out;
}
