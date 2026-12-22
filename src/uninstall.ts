import { existsSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { activeAgents, builtinAgents, DEFAULT_ACTIVE, loadRegistry, type AgentDef } from "./agents/registry.js";
import { parkChanges } from "./commands/park.js";
import { busy } from "./commands/change.js";
import { needs, note, result } from "./commands/common.js";
import { secretNames } from "./commands/secret.js";
import { configDir, expandHome, loadDevice, type Checkout, type Device } from "./device.js";
import { runCommand, type Runner } from "./exec.js";
import { installedGitHooks, removeGitHooks } from "./hooks/git.js";
import { addStep, emptyStep, installedLaunch, type Launch, type Step } from "./hooks/launch.js";
import { removeSessionHooks, sessionHookFiles } from "./hooks/session.js";
import { removeServices, SERVE_PID, serviceFootprints, WATCH_PID } from "./hooks/timer.js";
import { DEVICE_FILE, NAME, POLICY_FILE } from "./name.js";
import type { Change, Effect, NeedsYou, Result, Unchanged } from "./output.js";
import { overlayFiles, parkOverlays, readOverlay, handBack, conflictNeeds, reopenFlagged, type Overlay } from "./overlay.js";
import { emptyPolicy, type Policy } from "./policy/types.js";
import { applyLinks, inside, planLinks } from "./render/links.js";
import { listedManifests, renderSkillManifests } from "./render/skill-manifest.js";
import { applyMcp, planMcp } from "./render/mcp.js";
import { applyOverrides, planOverrides, planUserOverrides } from "./render/overrides.js";
import { pluginStates, type PluginStates } from "./render/plugin-state.js";
import { planPlugins } from "./render/plugins.js";
import { withCommandLock } from "./repo.js";
import { secretsFile } from "./secrets.js";
import { parsePolicyAt } from "./sources/catalog.js";
import { indexCacheDir } from "./gitindex.js";
import { sourceCacheDir } from "./sources/cache.js";
import { applyNative, planNative } from "./sources/native.js";
import { loadState, saveState, stateFile, type State } from "./state.js";
import { planningInputs } from "./sync.js";
import type { InstallDeps } from "./install.js";
import { journalFile } from "./journal.js";
import { memoryStateFile } from "./memory/state.js";
import { tokenFile } from "./dashboard/hub.js";

export interface UninstallRequest {
  // Also remove the skill links, MCP entries, plugins and settings the CLI owns in agent configs.
  purge?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

export interface UninstallPrinted {
  result: Result;
  json: Record<string, unknown>;
}

// What a run reads once: the device, its ownership state and the agents' registry.
interface Ctx {
  purge: boolean;
  platform: NodeJS.Platform;
  uid: number | undefined;
  env: NodeJS.ProcessEnv | Record<string, string | undefined>;
  launch: Launch;
  run: Runner;
  cwd: string;
  device: Device | null;
  state: State;
  policy: Policy | null;
  registry: Record<string, AgentDef>;
  agents: string[];
  notes: Unchanged[];
  // The policy with no item in it: the planners then take out everything the state says enplace owns.
  emptied: Policy;
  scoped: () => Promise<{ device: Device; checkouts: Checkout[] }>;
  plugins: () => PluginStates;
}

// One thing install or sync can leave on a device. detect says what is there now, or null when it is gone;
// remove must tolerate finding it gone, so a rerun after a partial failure finishes the job.
interface Artifact {
  id: string;
  layer: string;
  // Only with --purge: these are what the agents keep using unless the run is asked to take them out.
  purge?: boolean;
  // Config and state: kept when an earlier artifact could not be removed, so a rerun still finds what is left.
  last?: boolean;
  // After a removal that finished, detect must find nothing: that is how a run knows a removal did not finish.
  detect: (c: Ctx) => Promise<string | null> | string | null;
  // What the artifact becomes; "absent" unless it is trimmed.
  after?: (c: Ctx) => Promise<string> | string;
  remove: (c: Ctx) => Promise<Step>;
  // Drops the ownership records detect counts, for what a removal left only because the user edited it by hand.
  release?: (c: Ctx) => void;
}

// A planner reports an owned entry that no longer matches what it wrote with one of these, and leaves it alone.
const HAND_EDITED = new Set(["managed_field_changed", "hand_edited"]);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const count = (o: Record<string, unknown>, ...prefixes: string[]) =>
  Object.keys(o).filter((k) => prefixes.some((p) => k.startsWith(p))).length;
const detail = (n: number, word: string) => (n ? plural(n, word) : null);
const drop = (o: Record<string, unknown>, ...prefixes: string[]) => {
  for (const k of Object.keys(o)) if (prefixes.some((p) => k.startsWith(p))) delete o[k];
};

// A persisted change: the planners' own removal code runs, and the state file keeps what they did.
function persist(c: Ctx, step: Step): Step {
  const blocked = saveState(c.state);
  if (blocked) step.needsYou.push(blocked);
  return step;
}

const asStep = (r: { changed: Change[]; needsYou: NeedsYou[]; unchanged?: Unchanged[] }): Step =>
  ({ changed: r.changed, needsYou: r.needsYou, unchanged: r.unchanged ?? [] });

const fileArtifact = (id: string, layer: string, path: () => string, label: string): Artifact => ({
  id, layer, last: true,
  detect: () => (existsSync(path()) ? path() : null),
  remove: async () => {
    rmSync(path(), { recursive: true, force: true });
    return { ...emptyStep(), changed: [{ operation: "remove", item: id, summary: `Removed ${label} ${path()}` }] };
  },
});

function openOverlays(state: State): { file: string; rec: Overlay }[] {
  return overlayFiles(state).flatMap((file) => {
    const rec = readOverlay(state, file);
    return rec && !rec.parked && existsSync(rec.worktree) ? [{ file, rec }] : [];
  });
}

// Records a plain uninstall removes with their artifacts; the rest describe what it leaves in the agents' configs.
const TRIGGER_KEYS = ["service:", "overlay:", "hook:"];
const withoutTriggers = (s: State): State => ({ ...s, keys: Object.fromEntries(Object.entries(s.keys).filter(([k]) => !TRIGGER_KEYS.some((p) => k.startsWith(p)))) });

// What --purge would still remove, as the render ownership records in `state` say.
async function leftInPlace(c: Ctx, state: State): Promise<string[]> {
  const out: string[] = [];
  for (const a of ARTIFACTS.filter((x) => x.purge && x.id !== "source-cache")) {
    const d = await Promise.resolve(a.detect({ ...c, state })).catch(() => null);
    if (d !== null) out.push(d);
  }
  return out;
}

const SERVICES = [
  { name: "sync", when: "every 20 minutes" },
  { name: "watch", when: "at login" },
  { name: "serve", when: "at login" },
] as const;

// The order is the order of removal: triggers first, then what they wrote, then config and state.
const ARTIFACTS: Artifact[] = [
  ...SERVICES.map((s): Artifact => ({
    id: `service:${s.name}`, layer: "trigger",
    detect: async (c) => {
      const f = serviceFootprints(c.launch, c).find((x) => x.name === s.name)!;
      if (f.files.some((p) => existsSync(p)) || c.state.keys[f.key] !== undefined) return s.when;
      // schtasks /Delete can fail after the files and record are gone, so a Windows task is asked about directly.
      if (c.platform === "win32" && (await c.run(f.loaded.cmd, f.loaded.args).catch(() => ({ status: -1 }))).status === 0) return `${s.when} (scheduled task registered)`;
      return null;
    },
    remove: (c) => removeServices(c.launch, { run: c.run, state: c.state, platform: c.platform, uid: c.uid, env: c.env }, [s.name], { verify: true }),
  })),
  {
    id: "git-hooks", layer: "trigger",
    detect: async (c) => {
      const files = await installedGitHooks((await c.scoped()).checkouts.map((x) => x.path), c.launch, c.platform);
      return files.length ? plural(files.length, "hook file") : null;
    },
    remove: async (c) => removeGitHooks((await c.scoped()).checkouts.map((x) => x.path), c.launch, c.platform),
  },
  {
    id: "session-hooks", layer: "config",
    detect: (c) => {
      const files = sessionHookFiles(c.registry, c.state);
      return files.length ? `an earlier build's hook in ${files.join(", ")}` : null;
    },
    remove: (c) => removeSessionHooks(c.registry, c.state, true).then((s) => persist(c, s)),
  },
  {
    id: "skill-links", layer: "link", purge: true,
    detect: (c) => detail(Object.keys(c.state.links).length, "owned skill link"),
    remove: async (c) => {
      const { device, checkouts } = await c.scoped();
      const plan = await planLinks(c.emptied, device, { scope: "all", checkouts }, c.state, c.env, c.plugins());
      const res = await applyLinks(plan.actions.filter((a) => a.kind !== "link"), c.state, { prefer: device.linkKind });
      return asStep({ ...res, needsYou: [...plan.needsYou, ...res.needsYou] });
    },
  },
  {
    id: "skill-manifests", layer: "config", purge: true,
    detect: (c) => {
      const files = listedManifests(c.registry);
      return files.length ? `the skill folder entry in ${files.join(", ")}` : null;
    },
    remove: async (c) => {
      const res = await renderSkillManifests(c.registry, c.agents, c.state);
      // the links are gone by now, so the folder enplace made for them goes too, unless something else is in it
      for (const r of Object.values(c.registry).flatMap((d) => d.skillRoots.user).filter((x) => x.manifest)) {
        for (const dir of [expandHome(r.path), dirname(expandHome(r.path))]) {
          try {
            rmdirSync(dir);
          } catch {
            break;
          }
        }
      }
      return asStep(res);
    },
  },
  {
    id: "native-sources", layer: "source", purge: true,
    detect: (c) => detail(count(c.state.keys, "native:", "native-adopted:"), "plugin or package installed from a source"),
    remove: async (c) => {
      const plan = planNative(c.emptied, c.state, c.env);
      const res = await applyNative(plan.actions, c.state, c.run, c.env);
      return persist(c, asStep({ changed: res.changed, needsYou: [...plan.needsYou, ...res.needsYou] }));
    },
  },
  {
    id: "skill-settings", layer: "config", purge: true,
    detect: (c) => detail(count(c.state.keys, "override:"), "skill visibility setting"),
    release: (c) => drop(c.state.keys, "override:"),
    remove: async (c) => {
      const step = emptyStep();
      const { device, checkouts } = await c.scoped();
      addStep(step, asStep(await applyOverrides(planUserOverrides(c.emptied, c.state, c.env), c.state)));
      for (const co of checkouts) {
        const plan = await planOverrides(c.emptied, device, co, c.state, c.env, c.plugins());
        addStep(step, asStep({ changed: [], needsYou: plan.needsYou, unchanged: plan.unchanged }));
        addStep(step, asStep(await applyOverrides(plan.actions, c.state)));
      }
      return persist(c, step);
    },
  },
  {
    id: "mcp-entries", layer: "config", purge: true,
    detect: (c) => detail(count(c.state.hashes, "mcp:"), "owned MCP entry"),
    release: (c) => drop(c.state.hashes, "mcp:"),
    remove: async (c) => {
      const step = emptyStep();
      const { device, checkouts } = await c.scoped();
      const plan = await planMcp(c.emptied, device, { scope: "all", checkouts }, c.state, { env: c.env, getSecret: async () => null });
      step.needsYou.push(...plan.needsYou);
      const excludes = plan.actions.filter((a) => a.kind === "exclude");
      for (const a of plan.actions.filter((x) => x.kind !== "exclude")) {
        const mine = a.kind === "connectors" ? [] : excludes.filter((x) => x.kind === "exclude" && x.worktrees.some((w) => a.kind !== "claude" && inside(w, a.file)));
        addStep(step, asStep(await applyMcp([a, ...mine], c.state, { run: c.run })));
      }
      return persist(c, step);
    },
  },
  {
    id: "plugin-settings", layer: "config", purge: true,
    detect: (c) => detail(count(c.state.keys, "pluginwrote:"), "plugin setting"),
    release: (c) => drop(c.state.keys, "pluginwrote:"),
    remove: async (c) => {
      const step = emptyStep();
      const { checkouts } = await c.scoped();
      for (const checkout of [null, ...checkouts]) {
        const plan = await planPlugins({ policy: c.emptied, inventory: c.plugins().inventory, registry: c.registry, agents: c.agents, state: c.state, checkout, env: c.env });
        step.needsYou.push(...plan.needsYou);
        if (plan.actions.length) addStep(step, asStep(await applyOverrides(plan.actions, c.state)));
      }
      return persist(c, step);
    },
  },
  {
    id: "tracked-overlays", layer: "overlay",
    // An overlay whose checkout is gone has nothing left to hide from git.
    detect: (c) => detail(openOverlays(c.state).length, "overlay"),
    remove: async (c) => {
      // A file you handed over goes back to you: the committed file with your edit, still flagged.
      const handed: Change[] = [];
      const lost: NeedsYou[] = [];
      // A taken-over file enplace could not read stays taken over; park would only misreport it.
      const kept = new Set<string>();
      for (const file of overlayFiles(c.state)) {
        if (!readOverlay(c.state, file)?.yours) continue;
        const conflicts = await handBack(c.state, file);
        if (!conflicts) {
          kept.add(file);
          lost.push({ reason_code: "local_edit_unreadable", action: `${NAME} could not read ${file} as the repo commits it, so it kept the file as it is with your local edit. Fix the file, then run ${NAME} uninstall again.` });
          continue;
        }
        handed.push({ operation: "release", item: file, summary: `Handed ${file} back with your local edit, still marked skip-worktree` });
        lost.push(...conflictNeeds(file, conflicts));
      }
      const open = openOverlays(c.state).filter((o) => !kept.has(o.file));
      const res = await parkOverlays(c.state, (f) => !kept.has(f), false);
      // A park that restores a file takes git's refusal (a held index lock) as done, so the flags are read back.
      const stuck = await reopenFlagged(c.state, open);
      const step: Step = { ...emptyStep(), changed: [...handed, ...parkChanges(res).filter((x) => !stuck.includes(x.item))] };
      step.needsYou.push(...lost);
      for (const file of stuck) {
        step.needsYou.push({ reason_code: "overlay_failed", action: `git did not clear skip-worktree on ${file}, so ${NAME}'s edit is still hidden from git. Stop any git process using that checkout and remove its .git/index.lock if one is left, then run ${NAME} uninstall again.` });
      }
      return persist(c, step);
    },
  },
  // Kept links and a Claude marketplace can still point into the cache, so it goes only after every purge step finished.
  { ...fileArtifact("source-cache", "cache", sourceCacheDir, "the source cache"), purge: true },
  fileArtifact("index-cache", "cache", indexCacheDir, "the Git index cache"),
  fileArtifact("watch-pid", "state", () => join(configDir(), WATCH_PID), "the watcher's pid file"),
  fileArtifact("serve-pid", "state", () => join(configDir(), SERVE_PID), "the dashboard server's pid file"),
  fileArtifact("dashboard-token", "state", tokenFile, "the dashboard token"),
  fileArtifact("bundled-staging", "state", () => join(configDir(), "bundled"), "the staging folder"),
  fileArtifact("memory-state", "state", memoryStateFile, "the memory sync state"),
  fileArtifact("journal", "state", journalFile, "the journal"),
  {
    // A plain run keeps the render ownership records, so a later --purge can still tell what is owned.
    id: "state", layer: "state", last: true,
    detect: async (c) => {
      if (!existsSync(stateFile())) return null;
      if (c.purge) return stateFile();
      const t = withoutTriggers(c.state);
      if (!(await leftInPlace(c, t)).length) return stateFile();
      return Object.keys(t.keys).length !== Object.keys(c.state.keys).length ? stateFile() : null;
    },
    after: async (c) => ((await leftInPlace(c, withoutTriggers(c.state))).length && !c.purge ? "trimmed to the records of what stays" : "absent"),
    remove: async (c) => {
      const t = withoutTriggers(c.state);
      if (c.purge || !(await leftInPlace(c, t)).length) {
        rmSync(stateFile(), { force: true });
        return { ...emptyStep(), changed: [{ operation: "remove", item: "state", summary: `Removed the ownership state ${stateFile()}` }] };
      }
      c.state.keys = t.keys;
      return persist(c, { ...emptyStep(), changed: [{ operation: "trim", item: "state", summary: `Trimmed the ownership state ${stateFile()} to the records of the links, MCP entries, settings and plugins left in place` }] });
    },
  },
  {
    // A later --purge needs the repo and search roots in it to find the agents' checkouts and custom agents.
    ...fileArtifact("device", "config", () => join(configDir(), DEVICE_FILE), "the device config"),
    detect: async (c) => {
      const file = join(configDir(), DEVICE_FILE);
      if (!existsSync(file)) return null;
      return !c.purge && (await leftInPlace(c, withoutTriggers(c.state))).length ? null : file;
    },
  },
];

// A removal that reports one of these did not finish, so config and state stay for the rerun.
const incomplete = (s: Step) => s.needsYou.some((n) => /_failed$/.test(n.reason_code));

function credentialHelp(platform: NodeJS.Platform): string {
  if (platform === "darwin") return `security delete-generic-password -s ${NAME} -a <name>`;
  if (platform === "linux") return `secret-tool clear service ${NAME} account <name>`;
  return `powershell -NoProfile -Command "[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]; $v=New-Object Windows.Security.Credentials.PasswordVault; $v.Remove($v.Retrieve('${NAME}','<name>'))"`;
}

// Credentials are never touched: this names the ones the policy reads and how to delete them.
function credentialNeeds(c: Ctx): NeedsYou[] {
  const names = c.policy ? [...secretNames(c.policy).keys()].sort() : [];
  const file = secretsFile();
  const out: NeedsYou[] = [];
  if (names.length) {
    out.push(needs("credentials_kept", `${NAME} left its stored credentials in place. It reads ${names.join(", ")}. To delete one from the credential store, run ${credentialHelp(c.platform)}`));
  }
  if (existsSync(file)) {
    out.push(needs("credentials_file_kept", `${file} holds credential values ${NAME} stored when the platform credential store was unavailable. It was not touched; delete the file, or the lines you no longer need`));
  }
  return out;
}

async function load(req: UninstallRequest, deps: InstallDeps): Promise<Ctx | Result> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const notes: Unchanged[] = [];
  let state: State;
  try {
    state = loadState();
  } catch (e) {
    return result("refused", {
      effectNote: "None. Nothing was removed.", unchanged: [note("state_unreadable", `${NAME}'s ownership state could not be read (${(e as Error).message})`)],
      needsYou: [needs("state_unreadable", `Fix or delete ${join(configDir(), "owned.json")}, then run ${NAME} uninstall again`)], next: [`Run ${NAME} uninstall again after fixing it.`],
    });
  }
  let device: Device | null = null;
  const deviceFile = join(configDir(), DEVICE_FILE);
  if (existsSync(deviceFile)) {
    try {
      device = loadDevice(deviceFile);
    } catch (e) {
      notes.push(note("device_invalid", `${deviceFile} could not be read (${(e as Error).message}), so git hooks outside what state records were not searched for`));
    }
  }
  let policy: Policy | null = null;
  if (device) {
    try {
      const parsed = parsePolicyAt(device.repo, readFileSync(join(device.repo, POLICY_FILE), "utf8"));
      if (!parsed.errors.length) policy = parsed.policy;
    } catch {
      // no readable policy: the built-in agents still get cleaned
    }
    if (!policy) notes.push(note("policy_unreadable", `${join(device.repo, POLICY_FILE)} could not be read, so the built-in agents were used and credential names are not listed`));
  }
  const registry = policy ? loadRegistry(policy, env) : builtinAgents(env);
  const agents = policy ? activeAgents(policy).filter((a) => registry[a]) : DEFAULT_ACTIVE;
  const emptied: Policy = { ...(policy ?? emptyPolicy()), skills: {}, mcp: {}, sources: {}, reach: {}, exports: {}, repoCopy: {}, repoOnly: [] };
  const cwd = deps.cwd ?? process.cwd();
  // With no device file there is no repo or search root; the planners still run against what the state records.
  const base: Device = device ?? { device: (deps.hostname ?? hostname()).split(".")[0]!, repo: join(configDir(), "no-repo"), searchRoots: [], linkKind: "symlink" };
  let found: Promise<{ device: Device; checkouts: Checkout[] }> | undefined;
  let plugins: PluginStates | undefined;
  return {
    purge: !!req.purge, platform, uid: deps.uid, env, launch: deps.launch ?? installedLaunch(), run: deps.run ?? runCommand, cwd,
    device, state, policy, registry, agents, notes, emptied,
    scoped: () => (found ??= planningInputs({ opts: { scope: "all", quiet: true }, cwd }, base, state, notes).then((r) => ({ device: r.scoped, checkouts: r.checkouts }))),
    plugins: () => (plugins ??= pluginStates(emptied, base, state, env)),
  };
}

interface Found {
  artifact: Artifact;
  detail: string;
  after: string;
}

async function inspect(c: Ctx): Promise<Found[]> {
  const out: Found[] = [];
  for (const artifact of ARTIFACTS.filter((a) => c.purge || !a.purge)) {
    const found = await Promise.resolve(artifact.detect(c)).catch(() => null);
    if (found !== null) out.push({ artifact, detail: found, after: (await artifact.after?.(c)) ?? "absent" });
  }
  return out;
}

// What a plain run leaves in place, by kind, as the purge artifacts see it now.
async function keptNote(c: Ctx): Promise<Unchanged | null> {
  if (c.purge) return null;
  const items: string[] = [];
  let records = false;
  for (const a of ARTIFACTS.filter((x) => x.purge)) {
    const d = await Promise.resolve(a.detect(c)).catch(() => null);
    if (d === null) continue;
    items.push(a.id === "source-cache" ? `the source cache (${d})` : d);
    if (a.id !== "source-cache") records = true;
  }
  if (!items.length) return null;
  return note("links_kept", `Kept in place so your agents keep working: ${items.join(", ")}. ` +
    `${records ? `${NAME} also keeps their ownership records in ${stateFile()}${existsSync(join(configDir(), DEVICE_FILE)) ? ` and the device config ${join(configDir(), DEVICE_FILE)}` : ""}, so it can tell them from your own. ` : ""}` +
    `Run ${NAME} uninstall --purge later to remove them`);
}

function untouched(c: Ctx): Unchanged {
  const kept = [c.device?.repo && `The skills repo ${c.device.repo}`, c.device?.memoryRepo && `the memory repo ${c.device.memoryRepo}`].filter(Boolean);
  return note("not_touched", kept.length ? `${kept.join(", ")} and stored credentials were not touched` : "Stored credentials were not touched");
}

function plan(c: Ctx, found: Found[], req: UninstallRequest, kept: Unchanged | null): UninstallPrinted {
  const scope = `device:${c.device?.device ?? "unknown"}`;
  const effect: Effect[] = found.map((f) => ({ item: f.artifact.id, agent: "all", scope, layer: f.artifact.layer, before: f.detail, after: f.after, state: "planned" }));
  const again = `${NAME} uninstall${req.purge ? " --purge" : ""} --yes`;
  const r = result("planned", {
    plannedExit: req.dryRun ? 0 : 2,
    effect,
    changedText: req.dryRun ? "Nothing. This is a dry run." : `Nothing. This is a plan; nothing changes until you pass --yes.`,
    unchanged: [
      ...(kept ? [kept] : []),
      untouched(c), ...c.notes,
    ],
    needsYou: credentialNeeds(c),
    next: [req.dryRun ? `Run ${again} to apply it.` : `Run ${again}.`],
  });
  return { result: r, json: { purge: c.purge, artifacts: found.map((f) => ({ id: f.artifact.id, layer: f.artifact.layer, detail: f.detail })) } };
}

export async function uninstallDevice(req: UninstallRequest, deps: InstallDeps = {}): Promise<UninstallPrinted> {
  const c = await load(req, deps);
  if ("status" in c) return { result: c, json: {} };
  const found = await inspect(c);
  const kept = await keptNote(c);
  if (!found.length) {
    return {
      result: result("no_change", {
        changedText: "Nothing.", effectNote: kept ? "None. What is left needs --purge." : "None. Nothing it set up is left on this device.",
        unchanged: [note("already_gone", `Nothing ${NAME} set up was found on this device${kept ? " besides what --purge removes" : ""}`), ...(kept ? [kept] : []), ...c.notes],
      }),
      json: { purge: c.purge, artifacts: [] },
    };
  }
  if (req.dryRun || !req.yes) return plan(c, found, req, kept);

  const done = await withCommandLock(async (): Promise<UninstallPrinted> => {
    // The plan and the run can be minutes apart: read the device again under the lock.
    const fresh = await load(req, deps);
    if ("status" in fresh) return { result: fresh, json: {} };
    return apply(fresh);
  }, deps.lockWaitMs);
  // The lock file sat in the config folder; with the credentials file gone or absent, the folder is empty now.
  try {
    rmdirSync(configDir());
  } catch {
    // not empty or already gone
  }
  return done === "busy" ? { result: busy(), json: {} } : done;
}

async function apply(c: Ctx): Promise<UninstallPrinted> {
  const step = emptyStep();
  const removed: string[] = [];
  const kept: string[] = [];
  let stuck = false;
  const effect: Effect[] = [];
  const scope = `device:${c.device?.device ?? "unknown"}`;
  for (const artifact of ARTIFACTS.filter((a) => c.purge || !a.purge)) {
    const before = await Promise.resolve(artifact.detect(c)).catch(() => null);
    if (before === null) continue;
    if (artifact.last && stuck) {
      kept.push(artifact.id);
      continue;
    }
    let s: Step;
    try {
      s = await artifact.remove(c);
    } catch (e) {
      s = { ...emptyStep(), needsYou: [{ reason_code: "uninstall_failed", action: `Could not remove ${artifact.id} (${(e as Error).message}); fix it, then run ${NAME} uninstall again.` }] };
    }
    // A removal is done when detect no longer finds it, whatever the planners reported.
    let left = await Promise.resolve(artifact.detect(c)).catch(() => null);
    // Only hand edits are in the way: those entries stay as they are and stop being tracked.
    if (left !== null && artifact.release && s.needsYou.length && s.needsYou.every((n) => HAND_EDITED.has(n.reason_code))) {
      artifact.release(c);
      const blocked = saveState(c.state);
      if (blocked) s.needsYou.push(blocked);
      else {
        s.unchanged.push(note("hand_edited_kept", `${artifact.id}: ${left} was edited outside ${NAME}, so it stays and is no longer tracked`));
        s.needsYou = [];
        left = await Promise.resolve(artifact.detect(c)).catch(() => null);
      }
    }
    if (left !== null && !incomplete(s)) {
      s.needsYou.push({ reason_code: "uninstall_incomplete", action: `${artifact.id} is still on this device after ${NAME} tried to remove it (${left}). Fix what the other items under Needs you say, then run ${NAME} uninstall${c.purge ? " --purge" : ""} --yes again.` });
    }
    addStep(step, s);
    if (left !== null || incomplete(s)) {
      stuck = true;
      effect.push({ item: artifact.id, agent: "all", scope, layer: artifact.layer, before, after: before, state: "unchanged", reason: "could not be removed" });
    } else {
      removed.push(artifact.id);
      effect.push({ item: artifact.id, agent: "all", scope, layer: artifact.layer, before, after: (await artifact.after?.(c)) ?? "absent", state: "applied" });
    }
  }

  const unchanged: Unchanged[] = [...step.unchanged];
  const keptNow = await keptNote(c);
  if (keptNow) unchanged.push(keptNow);
  unchanged.push(untouched(c));
  if (kept.length) unchanged.push(note("kept_for_rerun", `${kept.join(", ")} stayed, so a rerun can find what is left`));
  unchanged.push(...c.notes);
  const needsYou = [...step.needsYou, ...credentialNeeds(c)];
  const seen = new Set<string>();
  const unique = needsYou.filter((n) => (seen.has(n.action) ? false : (seen.add(n.action), true)));
  return {
    result: result(removed.length ? "applied" : "no_change", {
      changed: step.changed, effect, unchanged, needsYou: unique,
      next: stuck ? [`Fix the items under Needs you, then run ${NAME} uninstall${c.purge ? " --purge" : ""} --yes again.`] : [`Remove the program itself with npm uninstall -g ${NAME}.`],
    }),
    json: { purge: c.purge, artifacts: effect.map((e) => ({ id: e.item, layer: e.layer, removed: e.state === "applied" })) },
  };
}

