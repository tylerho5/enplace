import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { activeAgents, builtinAgents, DEFAULT_ACTIVE, loadRegistry } from "./agents/registry.js";
import { adoptPath } from "./commands/skills.js";
import { configDir, discoverCheckouts, expandHome, listLibrary, loadDevice, NO_TRIGGERS, triggersOf, withTriggers, type Device, type Triggers } from "./device.js";
import { runCommand } from "./exec.js";
import { editFile } from "./fsedit.js";
import { runGit } from "./git.js";
import { installGitHooks, POST_CHECKOUT, removeGitHooks } from "./hooks/git.js";
import { addStep, emptyStep, installedLaunch, type Step } from "./hooks/launch.js";
import { removeSessionHooks } from "./hooks/session.js";
import { installServices, SYNC_INTERVAL_MIN } from "./hooks/timer.js";
import { normalizeRemote } from "./identity.js";
import { adopt, type IntakeCandidate } from "./intake.js";
import { DEVICE_FILE, NAME, POLICY_FILE } from "./name.js";
import type { Change, Effect, NeedsYou, Result } from "./output.js";
import { redactUrl } from "./redact.js";
import { commitAndPush, withCommandLock } from "./repo.js";
import { loadState, saveState, stateBusy } from "./state.js";
import { sync, type SyncDeps } from "./sync.js";
import { parsePolicyAt } from "./sources/catalog.js";
import { packageVersion } from "./version.js";

export const BUNDLED_SKILL = "managing-enplace-config";
export const BUNDLED_STAMP = ".enplace.json";

export interface InstallDeps extends SyncDeps {
  platform?: NodeJS.Platform;
  hostname?: string;
  uid?: number;
  bundledSkill?: string;
  version?: string;
}

export interface InstallRequest {
  repoUrl: string;
  dryRun?: boolean;
  // A flag given on the command line; one left out keeps the device's current setting.
  triggers?: Partial<Triggers>;
}

const resolveTriggers = (existing: Device | null, asked: Partial<Triggers> = {}): Triggers => ({
  ...(existing ? triggersOf(existing) : NO_TRIGGERS),
  ...Object.fromEntries(Object.entries(asked).filter(([, v]) => v !== undefined)),
});

const onOff = (t: Triggers) =>
  `timer ${t.timer ? "on" : "off"}, watch ${t.watch ? "on" : "off"}, git hooks ${t.gitHooks ? "on" : "off"}, serve ${t.serve ? "on" : "off"}`;


export const repoDirName = (url: string) => normalizeRemote(url).split(/[\\/]/).filter(Boolean).pop()!.replace(/\.git$/, "");

const deviceToml = (device: string, repo: string) =>
  `device       = ${JSON.stringify(device)}\nrepo         = ${JSON.stringify(repo)}\nsearch_roots = ["~/code"]\nlink_kind    = "symlink"\n`;

function refusedResult(reason_code: string, unchanged: string, action: string): Result {
  return {
    status: "refused", changed: [], effect: [], changedText: "Nothing.",
    unchanged: [{ items: [], reason_code, reason: unchanged }], needsYou: [{ reason_code, action }],
    next: [`Fix that, then run ${NAME} install-device again.`],
  };
}

const originMatches = async (repo: string, repoUrl: string): Promise<boolean> => {
  const origin = await runGit(repo, ["remote", "get-url", "origin"]).catch(() => null);
  return origin?.status === 0 && normalizeRemote(origin.stdout).toLowerCase() === normalizeRemote(repoUrl).toLowerCase();
};

async function ensureClone(repoUrl: string, safeUrl: string, repo: string, step: Step): Promise<Result | null> {
  if (!existsSync(repo)) {
    mkdirSync(dirname(repo), { recursive: true });
    const r = await runGit(dirname(repo), ["clone", "-q", repoUrl, repo], { timeoutMs: 300_000 })
      .catch((e: unknown) => ({ status: -1, stdout: "", stderr: (e as Error).message }));
    if (r.status !== 0) {
      const why = redactUrl(r.stderr.trim().split("\n")[0] ?? "");
      return refusedResult("clone_failed", `${safeUrl} was not cloned`, `Could not clone ${safeUrl} to ${repo} (${why}); check the URL and your git access.`);
    }
    step.changed.push({ operation: "clone", item: "library", summary: `Cloned ${safeUrl} to ${repo}` });
    return null;
  }
  if (!(await originMatches(repo, repoUrl))) {
    return refusedResult("repo_mismatch", `${repo} already exists and is not a clone of ${safeUrl}`, `Move ${repo}, or set repo in ${join(configDir(), DEVICE_FILE)} to an existing clone of ${safeUrl}.`);
  }
  return null;
}

function agentsOf(repo: string, env: NodeJS.ProcessEnv | Record<string, string | undefined>) {
  try {
    const parsed = parsePolicyAt(repo, readFileSync(join(repo, POLICY_FILE), "utf8"));
    if (!parsed.errors.length) {
      const registry = loadRegistry(parsed.policy, env);
      return { registry, agents: activeAgents(parsed.policy).filter((a) => registry[a]) };
    }
  } catch {
    // no readable policy yet: the built-in agents still get their hooks
  }
  return { registry: builtinAgents(env), agents: DEFAULT_ACTIVE };
}

// ---- bundled skill ------------------------------------------------------------------------------------------

const IGNORED = (rel: string) => rel.split("/").some((s) => s === ".DS_Store" || s === "__pycache__") || rel.endsWith(".pyc");

function readTree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string) => {
    for (const e of readdirSync(rel ? join(dir, rel) : dir, { withFileTypes: true })) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (path === BUNDLED_STAMP || IGNORED(path)) continue;
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) out.set(path, readFileSync(join(dir, path), "utf8"));
    }
  };
  walk("");
  return out;
}

function treeHash(files: Map<string, string>): string {
  const h = createHash("sha256");
  for (const key of [...files.keys()].sort()) h.update(`${key}\0${files.get(key)}\0`);
  return h.digest("hex");
}

interface Stamp {
  version: string;
  hash: string;
}

const stampText = (version: string, hash: string) => `${JSON.stringify({ version, hash }, null, 2)}\n`;

function readStamp(dir: string): Stamp | null {
  try {
    const s = JSON.parse(readFileSync(join(dir, BUNDLED_STAMP), "utf8")) as Partial<Stamp>;
    return typeof s.version === "string" && typeof s.hash === "string" ? { version: s.version, hash: s.hash } : null;
  } catch {
    return null;
  }
}

function writeTree(dest: string, files: Map<string, string>): void {
  for (const rel of readTree(dest).keys()) if (!files.has(rel)) unlinkSync(join(dest, rel));
  for (const [rel, body] of files) {
    const abs = join(dest, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

const bundledSource = () => fileURLToPath(new URL(`../skills/${BUNDLED_SKILL}`, import.meta.url));

// The files a first install would copy, stamp included, so sync can place the skill when the library lacks it.
function stageBundled(deps: InstallDeps, stageRoot: string): { dir: string; cleanup: () => void } {
  const version = deps.version ?? packageVersion();
  const source = deps.bundledSkill ?? bundledSource();
  const staged = join(stageRoot, BUNDLED_SKILL);
  rmSync(stageRoot, { recursive: true, force: true });
  cpSync(source, staged, { recursive: true });
  writeFileSync(join(staged, BUNDLED_STAMP), stampText(version, treeHash(readTree(source))));
  return { dir: staged, cleanup: () => rmSync(stageRoot, { recursive: true, force: true }) };
}

const stageRoot = () => join(configDir(), "bundled");

async function refreshBundled(repo: string, dest: string, files: Map<string, string>, version: string, from: string, step: Step): Promise<void> {
  try {
    writeTree(dest, files);
    writeFileSync(join(dest, BUNDLED_STAMP), stampText(version, treeHash(files)));
    const r = await commitAndPush(repo, `${NAME}: refresh skill:${BUNDLED_SKILL}`, [relative(repo, dest).split(sep).join("/")]);
    step.changed.push({ operation: "refresh", item: `skill:${BUNDLED_SKILL}`, summary: `Updated ${dest} from ${NAME} ${from} to ${version}` });
    if (!r.pushed) {
      step.unchanged.push({ items: [], reason_code: "push_pending", reason: `The refresh commit waits for the remote; the next sync pushes it` });
    }
  } catch (e) {
    step.needsYou.push({ reason_code: "bundled_skill_refresh_failed", action: `Could not update ${dest} (${(e as Error).message}); update it by hand, then run ${NAME} install-device again.` });
  }
}

async function placeBundledSkill(repo: string, deps: InstallDeps, step: Step): Promise<void> {
  const version = deps.version ?? packageVersion();
  const source = deps.bundledSkill ?? bundledSource();
  const files = readTree(source);
  const dest = listLibrary(repo).get(BUNDLED_SKILL);
  if (dest) {
    const stamp = readStamp(dest);
    if (!stamp) {
      step.needsYou.push({ reason_code: "bundled_skill_outdated", action: `${dest} has no version stamp, so ${NAME} cannot check whether it has local edits; update it by hand or delete it, then run ${NAME} install-device again.` });
      return;
    }
    if (stamp.version === version) return;
    if (treeHash(readTree(dest)) !== stamp.hash) {
      step.needsYou.push({
        reason_code: "bundled_skill_outdated",
        action: `${dest} came from ${NAME} ${stamp.version} and has local edits; update it by hand or delete it, then run ${NAME} install-device again.`,
      });
      return;
    }
    await refreshBundled(repo, dest, files, version, stamp.version, step);
    return;
  }
  const bundled = stageBundled(deps, stageRoot());
  try {
    const r = await adoptPath({ argv: ["adopt", bundled.dir], flags: { json: false, dryRun: false, yes: true }, deps }, bundled.dir);
    if (r.status === "refused") {
      step.needsYou.push(...(r.needsYou.length ? r.needsYou : [{ reason_code: "bundled_skill_failed", action: `Could not add skill:${BUNDLED_SKILL} to the library (${r.unchanged[0]?.reason ?? r.status}); run ${NAME} install-device again after fixing it.` }]));
      return;
    }
    step.changed.push(...r.changed.filter((c) => !c.summary.includes(stageRoot())));
    step.needsYou.push(...r.needsYou);
  } finally {
    bundled.cleanup();
  }
}

// Sync places the bundled skill itself when the library lacks it, so a device first installed against an empty
// repo gets it after `import`, and a skipped install-time placement repairs itself. Lock-free: sync holds the lock.
export async function ensureBundledSkill(
  repo: string, policyText: string, deps: InstallDeps = {}, beforeWrite?: () => boolean,
): Promise<{ changed: Change[]; needsYou: NeedsYou[]; text: string }> {
  const none = { changed: [], needsYou: [], text: policyText };
  if (listLibrary(repo).has(BUNDLED_SKILL)) return none;
  const bundled = stageBundled(deps, stageRoot());
  try {
    const candidate: IntakeCandidate = { kind: "adopt", name: BUNDLED_SKILL, path: bundled.dir, agents: [] };
    const r = await adopt(candidate, repo, policyText, { settle: false, linkBack: false, beforeWrite });
    return { changed: r.changed, needsYou: r.needsYou, text: r.text };
  } catch (e) {
    return { changed: [], needsYou: [{ reason_code: "bundled_skill_failed", action: `Could not add skill:${BUNDLED_SKILL} to the library (${(e as Error).message}); run ${NAME} install-device again after fixing it.` }], text: policyText };
  } finally {
    bundled.cleanup();
  }
}

// ---- planning -----------------------------------------------------------------------------------------------

interface PlanContext {
  repo: string;
  repoUrl: string;
  existing: Device | null;
  deviceFile: string;
  device: string;
  env: NodeJS.ProcessEnv | Record<string, string | undefined>;
  triggers: Triggers;
}

async function planInstall(p: PlanContext): Promise<Result> {
  const effect: Effect[] = [];
  const scope = `device:${p.device}`;
  const add = (item: string, layer: string, before: string, after: string) =>
    effect.push({ item, agent: "all", scope, layer, before, after, state: "planned" });

  if (!existsSync(p.repo)) {
    add("library", "git", "absent", `clone of ${redactUrl(p.repoUrl)}`);
  } else if (!(await originMatches(p.repo, p.repoUrl))) {
    return refusedResult("repo_mismatch", `${p.repo} already exists and is not a clone of ${redactUrl(p.repoUrl)}`, `Move ${p.repo}, or set repo in ${p.deviceFile} to an existing clone of ${redactUrl(p.repoUrl)}.`);
  }
  if (!p.existing) add("device", "config", "absent", p.deviceFile);

  const { registry } = agentsOf(p.repo, p.env);
  const files = new Set<string>();
  for (const def of Object.values(registry)) {
    const file = def.hook?.file && expandHome(def.hook.file);
    if (file && existsSync(file)) files.add(file);
  }
  for (const file of files) add(file, "config", "hook entry, if an earlier build wrote one", "absent");

  const searchRoots = p.existing?.searchRoots ?? [expandHome("~/code")];
  const checkouts = await discoverCheckouts({ device: p.device, repo: p.repo, searchRoots, linkKind: p.existing?.linkKind ?? "symlink" }).catch(() => []);
  const hooks = `${checkouts.length} checkout hook${checkouts.length === 1 ? "" : "s"}`;
  if (checkouts.length) add(`git:${POST_CHECKOUT}`, "config", p.triggers.gitHooks ? "absent" : hooks, p.triggers.gitHooks ? hooks : "absent");
  add("triggers", "config", p.existing ? onOff(triggersOf(p.existing)) : "absent", onOff(p.triggers));
  add("service:sync", "config", p.triggers.timer ? "absent" : "-", p.triggers.timer ? `every ${SYNC_INTERVAL_MIN} minutes` : "absent");
  add("service:watch", "config", p.triggers.watch ? "absent" : "-", p.triggers.watch ? "at login" : "absent");
  add("service:serve", "config", p.triggers.serve ? "absent" : "-", p.triggers.serve ? "at login" : "absent");
  add(`skill:${BUNDLED_SKILL}`, "source", "absent", "library");
  add("sync", "config", "absent", "first run");

  return {
    status: "planned", plannedExit: 0,
    changed: [],
    effect,
    changedText: "Nothing. This is a dry run.",
    unchanged: [{ items: [], reason_code: "dry_run", reason: `${p.deviceFile}, the harness files and the clone. --dry-run writes nothing` }],
    needsYou: [],
    next: [`Run the same command without --dry-run.`],
  };
}

// ---- install ------------------------------------------------------------------------------------------------

export async function installDevice(req: InstallRequest, deps: InstallDeps = {}): Promise<Result> {
  const step = emptyStep();
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const launch = deps.launch ?? installedLaunch();
  const deviceFile = join(configDir(), DEVICE_FILE);
  const safeUrl = redactUrl(req.repoUrl);

  let existing: Device | null = null;
  if (existsSync(deviceFile)) {
    try {
      existing = loadDevice(deviceFile);
    } catch (e) {
      return refusedResult("device_invalid", `${deviceFile} could not be read`, `Fix ${deviceFile} (${redactUrl((e as Error).message)}), then run ${NAME} install-device again.`);
    }
  }
  const repo = existing?.repo ?? join(homedir(), repoDirName(req.repoUrl));
  const device = existing?.device ?? (deps.hostname ?? hostname()).split(".")[0]!;
  const triggers = resolveTriggers(existing, req.triggers);
  if (req.dryRun) return planInstall({ repo, repoUrl: req.repoUrl, existing, deviceFile, device, env, triggers });

  const cloned = await ensureClone(req.repoUrl, safeUrl, repo, step);
  if (cloned) return cloned;

  if (!existing) {
    await editFile(deviceFile, () => withTriggers(deviceToml(device, repo), triggers));
    step.changed.push({ operation: "device", item: "device", summary: `Wrote ${deviceFile} for device ${device} (${onOff(triggers)})` });
  } else if (await editFile(deviceFile, (cur) => withTriggers(cur ?? "", triggers))) {
    step.changed.push({ operation: "device", item: "triggers", summary: `Set the triggers in ${deviceFile}: ${onOff(triggers)}` });
  }
  const loaded = loadDevice(deviceFile);

  // owned.json is loaded, changed and saved under the sync lock, as a sync does, so neither drops the other's keys.
  const hooked = await withCommandLock(async () => {
    const state = loadState();
    const { registry } = agentsOf(repo, env);
    addStep(step, await removeSessionHooks(registry, state, true));
    const checkouts = await discoverCheckouts(loaded).catch(() => []);
    const hookStep = triggers.gitHooks ? installGitHooks : removeGitHooks;
    addStep(step, await hookStep(checkouts.map((c) => c.path), launch, platform));
    // The hook installers record owned hashes; save them before the first sync loads its own copy (D3).
    const hookState = saveState(state);
    if (hookState) step.needsYou.push(hookState);
  }, deps.lockWaitMs);
  if (hooked === "busy") step.needsYou.push(stateBusy("set up the hooks"));

  // Place the skill and run the first sync before any service starts: a RunAtLoad sync would hold the lock (D3).
  await placeBundledSkill(repo, deps, step);
  const first = await sync({ scope: "all", quiet: false }, deps);
  step.changed.push(...first.changed);
  step.needsYou.push(...first.needsYou);

  // The first sync wrote its own ownership state; reload before the services record their digests.
  const serviced = await withCommandLock(async () => {
    const after = loadState();
    addStep(step, await installServices(launch, { run: deps.run ?? runCommand, state: after, platform, uid: deps.uid, env, triggers }));
    const serviceState = saveState(after);
    if (serviceState) step.needsYou.push(serviceState);
  }, deps.lockWaitMs);
  if (serviced === "busy") step.needsYou.push(stateBusy("set up the services"));

  const conflict = first.status === "conflict";
  const seen = new Set<string>();
  const needsYou = step.needsYou.filter((n) => {
    const key = `${n.reason_code}|${n.action}`;
    return seen.has(key) ? false : (seen.add(key), true);
  });
  return {
    status: conflict ? "conflict" : step.changed.length ? "applied" : "no_change",
    changed: step.changed,
    effect: first.effect,
    unchanged: [...step.unchanged, ...first.unchanged],
    needsYou,
    next: needsYou.length ? [`Fix the items under Needs you, then run ${NAME} sync.`] : [],
    ...(first.commit ? { commit: first.commit } : {}),
    ...(first.pushed !== undefined ? { pushed: first.pushed } : {}),
  };
}
