import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { needs, note, refused, result } from "../commands/common.js";
import { configDir, expandHome, loadDevice, triggersOf, withTopLevel } from "../device.js";
import { runCommand } from "../exec.js";
import { editFile } from "../fsedit.js";
import { runGit } from "../git.js";
import { installedLaunch } from "../hooks/launch.js";
import { installServices } from "../hooks/timer.js";
import { normalizeRemote } from "../identity.js";
import { DEVICE_FILE, NAME } from "../name.js";
import type { Change, Effect, NeedsYou, Result } from "../output.js";
import { redactUrl } from "../redact.js";
import { remoteReasonLine, withCommandLock } from "../repo.js";
import { loadState, saveState, stateBusy } from "../state.js";
import { centralUrl } from "./central.js";
import { hasUserinfo, loadMemoryConfig, parseMemoryConfig, type MemoryConfig } from "./config.js";
import { DEFAULT_CLAUDE_RESOLVER } from "./resolver.js";
import { expandPath } from "./spec.js";
import { identify, memorySync, type MemorySyncDeps } from "./sync.js";

export interface MemoryInstallDeps extends MemorySyncDeps {
  platform?: NodeJS.Platform;
  uid?: number;
}

export interface MemoryInstallRequest {
  repoUrl: string;
  dryRun: boolean;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const tomlKey = (name: string) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name));

const freshConfig = (repoUrl: string, device: string) =>
  `central = ${JSON.stringify(`remote:${repoUrl}`)}\n\n[devices.${tomlKey(device)}]\n\n[resolver]\ncommand   = ${JSON.stringify(DEFAULT_CLAUDE_RESOLVER)}\ntimeout_s = 90\n`;

async function git(cwd: string, args: string[], timeoutMs = 60_000) {
  const r = await runGit(cwd, args, { timeoutMs, configIdentity: true }).catch((e: unknown) => ({ status: -1, stdout: "", stderr: message(e) }));
  if (r.status !== 0) throw new Error(r.stderr.trim() ? remoteReasonLine(r.stderr) : `git ${args[0]} exited ${r.status}`);
  return r.stdout;
}

const fail = (code: string, unchanged: string, needsText: string) =>
  refused(code, { unchanged, needs: needsText, next: `Fix that, then run ${NAME} memory install again` });

async function isCloneOf(path: string, repoUrl: string): Promise<boolean> {
  const origin = await runGit(path, ["remote", "get-url", "origin"]).catch(() => null);
  if (origin?.status !== 0) return false;
  const same = (a: string, b: string) => normalizeRemote(a).toLowerCase() === normalizeRemote(b).toLowerCase();
  if (same(origin.stdout, repoUrl)) return true;
  try {
    const cfg = loadMemoryConfig(path);
    const device = loadDevice().device;
    return same(centralUrl(cfg, device), origin.stdout);
  } catch {
    return false;
  }
}

export async function memoryInstall(req: MemoryInstallRequest, deps: MemoryInstallDeps = {}): Promise<Result> {
  const env = deps.env ?? process.env;
  const deviceFile = join(configDir(), DEVICE_FILE);
  const safeUrl = redactUrl(req.repoUrl);
  if (hasUserinfo(req.repoUrl)) {
    return fail("url_has_credentials", `Memory install. The URL ${safeUrl} carries a username or token`, "Use an SSH URL or an https URL with a git credential helper; a token in the URL is not kept, so later syncs would fail to authenticate");
  }
  let device;
  try {
    device = loadDevice(deviceFile);
  } catch (e) {
    return fail("device_missing", `Memory install. ${deviceFile} could not be read (${message(e)})`, `Run ${NAME} install <repo-url> first, so this device has a name`);
  }
  const name = device.device;
  const clone = device.memoryRepo ?? expandHome("~/agent-memory");
  const exists = existsSync(clone);
  if (exists && !(await isCloneOf(clone, req.repoUrl))) {
    return fail("memory_repo_mismatch", `${clone} already exists and is not a clone of ${safeUrl}`, `Move ${clone}, or set memory_repo in ${deviceFile} to a clone of ${safeUrl}`);
  }

  if (req.dryRun) {
    const scope = `device:${name}`;
    const step = (item: string, before: string, after: string): Effect =>
      ({ item, agent: "all", scope, layer: "memory", before, after, state: "planned" });
    const effect = [
      ...(exists ? [] : [step("clone", "absent", `clone of ${safeUrl} at ${clone}`)]),
      ...(device.memoryRepo ? [] : [step("device", "no memory_repo", `memory_repo = ${clone}`)]),
      step("memory.toml", exists && existsSync(join(clone, "memory.toml")) ? "present" : "absent", `lists device ${name}`),
      step("hub", "-", "bare repo, only when memory.toml names this device as the hub"),
      step("service:watch", "-", "restart so it starts the memory daemon"),
      step("sync", "-", "first run"),
    ];
    return result("planned", {
      plannedExit: 0, effect, changedText: "Nothing. This is a dry run.",
      unchanged: [note("dry_run", `${deviceFile} and ${clone}. --dry-run writes nothing`)],
      next: ["Run the same command without --dry-run."],
    });
  }

  const changed: Change[] = [];
  const needsYou: NeedsYou[] = [];
  try {
    if (!exists) {
      mkdirSync(dirname(clone), { recursive: true });
      await git(dirname(clone), ["clone", "-q", req.repoUrl, clone], 300_000);
      changed.push({ operation: "clone", item: "memory", summary: `Cloned ${safeUrl} to ${clone}` });
    }
    await identify(clone, name);
    const has = async (ref: string) => (await runGit(clone, ["rev-parse", "-q", "--verify", ref])).status === 0;
    if ((await runGit(clone, ["symbolic-ref", "-q", "--short", "HEAD"])).stdout !== "main" || !(await has("HEAD"))) {
      if (await has("refs/heads/main")) await git(clone, ["checkout", "-q", "main"]);
      else if (await has("refs/remotes/origin/main")) await git(clone, ["checkout", "-q", "-B", "main", "refs/remotes/origin/main"]);
      else await git(clone, ["checkout", "-q", "-B", "main"]);
    }

    const tomlPath = join(clone, "memory.toml");
    let text = existsSync(tomlPath) ? readFileSync(tomlPath, "utf8") : null;
    let next: string | null = null;
    if (text === null) next = freshConfig(req.repoUrl, name);
    else if (!(name in parseMemoryConfig(text).devices)) next = `${text.endsWith("\n") ? text : `${text}\n`}\n[devices.${tomlKey(name)}]\n`;
    if (next !== null) {
      parseMemoryConfig(next);
      writeFileSync(tomlPath, next);
      await git(clone, ["add", "memory.toml"]);
      if (text === null && !existsSync(join(clone, ".gitattributes"))) {
        writeFileSync(join(clone, ".gitattributes"), "* -text\n");
        await git(clone, ["add", ".gitattributes"]);
      }
      await git(clone, ["commit", "-q", "--no-verify", "-m", `${NAME}: add device ${name} to memory.toml`]);
      await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/main"], 60_000);
      changed.push({ operation: "write", item: "memory.toml", summary: text === null ? `Wrote memory.toml with this device and pushed it` : `Added device ${name} to memory.toml and pushed it` });
      text = next;
    }

    const cfg: MemoryConfig = parseMemoryConfig(text!);
    if (cfg.central.kind === "device" && cfg.central.device === name) {
      const bareTemplate = cfg.devices[name]?.bareRepo;
      if (!bareTemplate) throw new Error(`memory.toml: devices.${name}.bare_repo is required when central is device:${name}`);
      const bare = expandPath(bareTemplate, {}, env);
      if (!existsSync(bare)) {
        mkdirSync(bare, { recursive: true });
        await git(bare, ["init", "-q", "--bare", "-b", "main"]);
        changed.push({ operation: "create", item: "hub", summary: `Created the hub repo ${bare}` });
      }
      if ((await runGit(bare, ["rev-parse", "-q", "--verify", "refs/heads/main"])).status !== 0) {
        await git(clone, ["push", "-q", bare, "HEAD:refs/heads/main"]);
      }
      if (cfg.mirror) {
        const has = (await runGit(bare, ["remote", "get-url", "mirror"])).status === 0;
        await git(bare, ["remote", has ? "set-url" : "add", "mirror", cfg.mirror]);
      }
    }
    const url = centralUrl(cfg, name, env);
    const origin = await runGit(clone, ["remote", "get-url", "origin"]);
    if (origin.status !== 0) await git(clone, ["remote", "add", "origin", url]);
    else if (origin.stdout !== url) await git(clone, ["remote", "set-url", "origin", url]);
  } catch (e) {
    return fail("memory_install_failed", `Memory install. ${message(e)}`, `Fix that (${message(e)})`);
  }

  if (!device.memoryRepo) {
    await editFile(deviceFile, (cur) => withTopLevel(cur ?? "", `memory_repo = ${JSON.stringify(clone)}`));
    changed.push({ operation: "device", item: "device", summary: `Set memory_repo to ${clone} in ${deviceFile}` });
  }

  const first = await memorySync(deps);
  changed.push(...first.changed);
  needsYou.push(...first.needsYou);

  const platform = deps.platform ?? process.platform;
  const key = `service:${platform}:watch`;
  const state = loadState();
  const triggers = triggersOf(device);
  if (!triggers.watch || state.keys[key] === undefined) {
    needsYou.push(needs("memory_watcher_not_installed", `The ${NAME} watcher is not on, so memory syncs only when you run ${NAME} sync or ${NAME} memory sync; run ${NAME} install <repo-url> --watch to sync it in the background`));
  } else {
    // owned.json is loaded, changed and saved under the sync lock, as a sync does, so neither drops the other's keys.
    const done = await withCommandLock(async () => {
      const locked = loadState();
      delete locked.keys[key];
      const svc = await installServices(deps.launch ?? installedLaunch(), { run: deps.run ?? runCommand, state: locked, platform, uid: deps.uid, env, triggers });
      changed.push(...svc.changed);
      needsYou.push(...svc.needsYou);
      const blocked = saveState(locked);
      if (blocked) needsYou.push(blocked);
    }, deps.lockWaitMs);
    if (done === "busy") needsYou.push(stateBusy("the watcher it installed"));
  }

  return result(changed.length ? "applied" : "no_change", {
    changed, unchanged: first.unchanged, needsYou,
    effectNote: first.effectNote ?? "Memory files only. No agent config changed.",
    next: needsYou.length ? [`Fix the items under Needs you, then run ${NAME} memory sync.`] : [],
  });
}
