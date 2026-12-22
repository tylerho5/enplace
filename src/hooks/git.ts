import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, readFile, stat, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Env } from "../agents/registry.js";
import { checkoutAt, loadDevice } from "../device.js";
import { EditConflictError, editFile, TrackedCheckError, TrackedPathError } from "../fsedit.js";
import { runGit } from "../git.js";
import { NAME, POLICY_FILE } from "../name.js";
import type { NeedsYou } from "../output.js";
import { applyLinks, inside, planLinks, worktreeLookup } from "../render/links.js";
import { overlayFiles, preflightOverlays, readOverlay, settleOverlays } from "../overlay.js";
import { activeAgents, loadRegistry } from "../agents/registry.js";
import { applyOverrides, planOverrides } from "../render/overrides.js";
import { pluginStates } from "../render/plugin-state.js";
import { planPlugins } from "../render/plugins.js";
import { applyMcp, planMcp } from "../render/mcp.js";
import { withLockWait } from "../repo.js";
import { dropReplaced } from "../replaced.js";
import { loadState, saveState } from "../state.js";
import { gitPath } from "../worktrees.js";
import { emptyStep, launchCommand, quotePath, type Launch, type Spawner, type Step } from "./launch.js";
import { parsePolicyAt } from "../sources/catalog.js";

export const POST_CHECKOUT = "post-checkout";
// After a pull or merge, puts back the overlays a moved HEAD unparks.
export const POST_MERGE = "post-merge";
const HOOKS = [POST_CHECKOUT, POST_MERGE] as const;
type Hook = (typeof HOOKS)[number];
export const LOCK_WAIT_MS = 5_000;
export const HOOK_WAIT_MS = 2_000;
const begin = (hook: Hook) => `# >>> ${NAME} ${hook} >>>`;
const end = (hook: Hook) => `# <<< ${NAME} ${hook} <<<`;
const hookArgs = (hook: Hook) => (hook === POST_CHECKOUT ? ['"$1"', '"$2"', '"$3"'] : ["merge"]);
const RC = `${NAME.replace(/\W/g, "_")}_rc`;
const SH = /^#!\s*(\S*\/)?(env\s+)?(sh|bash|dash|zsh|ksh)\b/;
const ESCAPES = /^\s*(exit|exec|\.|source)(\s|$)/m;

export function postCheckoutBlock(l: Launch, platform: NodeJS.Platform = process.platform, hook: Hook = POST_CHECKOUT): string {
  return [
    begin(hook),
    `${RC}=$?`,
    `if ${hook === POST_CHECKOUT ? '[ "$3" = "1" ] && ' : ""}[ -f ${quotePath(l.cli, platform)} ]; then`,
    `  ${launchCommand(l, ["hook", "git", ...hookArgs(hook)], platform)} </dev/null >/dev/null 2>&1 || true`,
    "fi",
    `exit $${RC}`,
    end(hook),
  ].join("\n");
}

// null: an existing hook enplace cannot safely chain into (not sh, exits early, or sources a hook manager's script).
export function chainPostCheckout(current: string | null, block: string, hook: Hook = POST_CHECKOUT): string | null {
  if (current === null || current.trim() === "") return `#!/bin/sh\n${block}\n`;
  const END = end(hook);
  const b = current.indexOf(begin(hook));
  const e = current.indexOf(END);
  const has = b >= 0 && e > b;
  const theirs = has ? current.slice(0, b) + current.slice(e + END.length) : current;
  const first = theirs.split(/\r?\n/, 1)[0]!;
  if (first.startsWith("#!") && !SH.test(first)) return null;
  if (ESCAPES.test(theirs)) return null;
  if (has) return current.slice(0, b) + block + current.slice(e + END.length);
  return `${current}${current.endsWith("\n") ? "" : "\n"}${block}\n`;
}

export async function installGitHook(hooksDir: string, l: Launch, platform: NodeJS.Platform = process.platform): Promise<Step> {
  const step = emptyStep();
  for (const hook of HOOKS) {
    const s = await installOne(hooksDir, hook, l, platform);
    step.changed.push(...s.changed);
    step.needsYou.push(...s.needsYou);
    // A post-checkout that cannot be chained belongs to a hook manager; its post-merge is that manager's too.
    if (s.needsYou.length) break;
  }
  return step;
}

async function installOne(hooksDir: string, hook: Hook, l: Launch, platform: NodeJS.Platform): Promise<Step> {
  const step = emptyStep();
  const file = join(hooksDir, hook);
  const block = postCheckoutBlock(l, platform, hook);
  let created = false;
  let refused = false;
  try {
    const wrote = await editFile(file, (current) => {
      const next = chainPostCheckout(current, block, hook);
      created = current === null;
      refused = next === null;
      return next ?? undefined;
    });
    if (refused) {
      step.needsYou.push({
        reason_code: "git_hook_unchainable",
        action: unchainable(file, l, platform, hook),
      });
    } else if (wrote) {
      await chmod(file, created ? 0o755 : ((await stat(file)).mode & 0o7777) | 0o111);
      step.changed.push({ operation: "hook", item: `git:${hook}`, summary: `${created ? "Installed" : "Updated"} the ${hook} hook in ${file}` });
    }
  } catch (e) {
    if (!(e instanceof TrackedPathError || e instanceof TrackedCheckError || e instanceof EditConflictError || (e as NodeJS.ErrnoException).code)) throw e;
    const why = e instanceof TrackedPathError ? "it is tracked by git" : (e as Error).message;
    step.needsYou.push({ reason_code: "git_hook_failed", action: `Could not install the ${hook} hook in ${file} (${why}); new worktrees there get skills on the next sync.` });
  }
  return step;
}

const unchainable = (where: string, l: Launch, platform: NodeJS.Platform, hook: Hook = POST_CHECKOUT) =>
  `${where} cannot be extended safely (not a plain sh script, it exits early, or it hands off to a hook manager such as husky); ` +
  `add this line to the hook script that actually runs (for husky, .husky/${hook}): ${launchCommand(l, ["hook", "git", ...hookArgs(hook)], platform)} || true`;

interface HookDirs {
  dirs: string[];
  needsYou: NeedsYou[];
}

// A relative core.hooksPath belongs to a hook manager that regenerates its folder, so enplace never writes there.
async function hookDirs(checkouts: string[], l: Launch, platform: NodeJS.Platform): Promise<HookDirs> {
  const dirs = new Set<string>();
  const needsYou: NeedsYou[] = [];
  for (const co of checkouts) {
    try {
      const dir = await gitPath(co, "hooks");
      const cfg = await runGit(co, ["config", "--get", "core.hooksPath"]);
      const set = cfg.status === 0 ? cfg.stdout : "";
      if (set && !isAbsolute(set) && !set.startsWith("~")) {
        needsYou.push({ reason_code: "git_hook_unchainable", action: unchainable(`${co} (core.hooksPath = ${set})`, l, platform) });
        continue;
      }
      dirs.add(dir);
    } catch (e) {
      needsYou.push({ reason_code: "git_hook_failed", action: `Could not find the git hooks folder of ${co} (${(e as Error).message}); fix the checkout, then run ${NAME} install-device again.` });
    }
  }
  return { dirs: [...dirs].sort(), needsYou };
}

export async function installGitHooks(checkouts: string[], l: Launch, platform: NodeJS.Platform = process.platform): Promise<Step> {
  const step = emptyStep();
  const found = await hookDirs(checkouts, l, platform);
  step.needsYou.push(...found.needsYou);
  for (const dir of found.dirs) {
    const s = await installGitHook(dir, l, platform);
    step.changed.push(...s.changed);
    step.needsYou.push(...s.needsYou);
  }
  return step;
}

// The hook files in these checkouts that hold an enplace block, which removeGitHooks would take out.
export async function installedGitHooks(checkouts: string[], l: Launch, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const out: string[] = [];
  for (const dir of (await hookDirs(checkouts, l, platform)).dirs) {
    for (const hook of HOOKS) {
      const file = join(dir, hook);
      const current = await readFile(file, "utf8").catch(() => null);
      if (current !== null && current.indexOf(begin(hook)) >= 0 && current.indexOf(end(hook)) >= current.indexOf(begin(hook))) out.push(file);
    }
  }
  return out;
}

// Takes enplace's block out of each hook and deletes a hook left with nothing but its shebang.
export async function removeGitHooks(checkouts: string[], l: Launch, platform: NodeJS.Platform = process.platform): Promise<Step> {
  const step = emptyStep();
  const found = await hookDirs(checkouts, l, platform);
  for (const dir of found.dirs) {
    for (const hook of HOOKS) {
      const file = join(dir, hook);
      const current = await readFile(file, "utf8").catch(() => null);
      if (current === null) continue;
      const b = current.indexOf(begin(hook));
      const e = current.indexOf(end(hook));
      if (b < 0 || e < b) continue;
      const rest = (current.slice(0, b) + current.slice(e + end(hook).length)).replace(/\n{3,}/g, "\n\n");
      try {
        if (rest.replace(/^#!.*$/m, "").trim() === "") await unlink(file);
        else await editFile(file, () => rest);
        step.changed.push({ operation: "hook", item: `git:${hook}`, summary: `Removed the ${NAME} ${hook} hook from ${file}` });
      } catch (err) {
        step.needsYou.push({ reason_code: "git_hook_failed", action: `Could not remove the ${NAME} block from ${file} (${(err as Error).message}); delete the lines between its ${NAME} markers by hand.` });
      }
    }
  }
  return step;
}

// For sync: adds the hook where it is missing; only failures surface, a hook that cannot be chained is install's to report.
export async function ensureGitHooks(checkouts: string[], l: Launch, platform: NodeJS.Platform = process.platform): Promise<NeedsYou[]> {
  const out: NeedsYou[] = [];
  const found = await hookDirs(checkouts, l, platform);
  out.push(...found.needsYou.filter((n) => n.reason_code === "git_hook_failed"));
  for (const dir of found.dirs) {
    const texts = await Promise.all(HOOKS.map((h) => readFile(join(dir, h), "utf8").catch(() => null)));
    if (texts.every((t, i) => t?.includes(begin(HOOKS[i]!)))) continue;
    const s = await installGitHook(dir, l, platform);
    out.push(...s.needsYou.filter((n) => n.reason_code !== "git_hook_unchainable"));
  }
  return out;
}

// Places links and repo-copy overrides for one worktree from the local clone; no pull, no push.
// Only waiting for the lock is bounded: a render that holds the lock always finishes and releases it.
export async function renderWorktree(cwd: string, env: Env = process.env, lockWaitMs = LOCK_WAIT_MS): Promise<void> {
  let device;
  try {
    device = loadDevice();
  } catch {
    return;
  }
  const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return;
  const wt = realpathSync(top.stdout);
  await withLockWait(async () => {
    const state = loadState();
    const parsed = parsePolicyAt(device.repo, readFileSync(join(device.repo, POLICY_FILE), "utf8"));
    if (parsed.errors.length) return;
    const co = await checkoutAt(wt);
    dropReplaced(state, co.worktrees.filter((w) => sameDir(w, wt)));
    const scope = { scope: "here" as const, checkouts: [co] };
    const links = await planLinks(parsed.policy, device, scope, state, env);
    await applyLinks(links.actions.filter((a) => a.kind === "exclude" || inside(wt, a.path)), state, { prefer: device.linkKind });
    const here = (w: string) => sameDir(w, wt);
    // A file belongs to the deepest worktree holding it, so a primary worktree never writes into a nested one.
    const worktreeOf = worktreeLookup(co.worktrees);
    const mine = (file: string) => {
      const w = worktreeOf(file);
      return !!w && here(w);
    };
    await preflightOverlays(state, here);
    const plugins = pluginStates(parsed.policy, device, state, env);
    const over = await planOverrides(parsed.policy, device, co, state, env, plugins);
    await applyOverrides(over.actions.filter((a) => a.kind !== "json" || mine(a.file)), state);
    const registry = loadRegistry(parsed.policy, env);
    const agents = activeAgents(parsed.policy).filter((a) => registry[a]);
    const plug = await planPlugins({ policy: parsed.policy, inventory: plugins.inventory, registry, agents, state, checkout: co, env });
    await applyOverrides(plug.actions.filter((a) => a.kind === "plugin" && a.checkout && mine(a.file)), state);
    const mcp = await planMcp(parsed.policy, device, scope, state, { env });
    await applyMcp(mcp.actions.filter((a) => (a.kind === "json" || a.kind === "codex") && a.scope !== "user" && mine(a.file)), state);
    await settleOverlays(state, here);
    saveState(state);
  }, { waitMs: lockWaitMs });
}

const sameDir = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

// Every pull in every checkout runs post-merge; only a worktree with an overlay record needs the render.
async function hasOverlay(cwd: string): Promise<boolean> {
  try {
    const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (top.status !== 0) return false;
    const state = loadState();
    return overlayFiles(state).some((f) => {
      const rec = readOverlay(state, f);
      return !!rec && sameDir(rec.worktree, top.stdout);
    });
  } catch {
    return false;
  }
}

// Acts on a branch checkout from a null previous HEAD (what `git worktree add` passes), and on post-merge.
export async function gitHook(args: string[], cwd: string, env: Env = process.env, lockWaitMs = LOCK_WAIT_MS): Promise<void> {
  if (args[0] !== "merge" && (args[2] !== "1" || !/^0+$/.test(args[0] ?? ""))) return;
  if (args[0] === "merge" && !(await hasOverlay(cwd))) return;
  await renderWorktree(cwd, env, lockWaitMs).catch(() => undefined);
}

export type SpawnOutcome = "waited" | "detached" | "failed";

// What is left of the 2 s budget once this process has started: startup counts against the agent's wait.
export const hookBudget = (startedAgoMs = process.uptime() * 1000) => Math.max(0, Math.round(HOOK_WAIT_MS - startedAgoMs));

// Runs a detached child and waits for it, so a fast render finishes before git returns and a slow one cannot
// hold `git worktree add` past the hook budget. The child keeps its own lock-protected writes.
export function spawnWait(l: Launch, args: string[], opts: { cwd?: string; env?: Env; waitMs?: number; spawner?: Spawner } = {}): Promise<SpawnOutcome> {
  const waitMs = opts.waitMs ?? hookBudget();
  return new Promise((resolve) => {
    if (!existsSync(l.node) || !existsSync(l.cli)) return resolve("failed");
    let child: ReturnType<Spawner>;
    try {
      child = (opts.spawner ?? spawn)(l.node, [l.cli, ...args], {
        detached: true, stdio: "ignore", windowsHide: true, cwd: opts.cwd, env: opts.env,
      });
    } catch {
      return resolve("failed");
    }
    let settled = false;
    const finish = (outcome: SpawnOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (outcome !== "failed") child.removeAllListeners();
      if (outcome === "detached") child.unref();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish("detached"), waitMs);
    child.on("exit", () => finish("waited"));
    child.on("error", () => finish("failed"));
  });
}

// An unavailable launch leaves the last good config in place rather than blocking git.
export async function gitHookBounded(
  args: string[], cwd: string, env: Env = process.env, opts: { launch: Launch; waitMs?: number; spawner?: Spawner },
): Promise<SpawnOutcome> {
  return spawnWait(opts.launch, ["hook", "git-render", ...args], { cwd, env, waitMs: opts.waitMs, spawner: opts.spawner });
}
