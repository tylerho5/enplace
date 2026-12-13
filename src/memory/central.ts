import type { Env } from "../agents/registry.js";
import { NAME } from "../name.js";
import { redactUrl } from "../redact.js";
import type { MemoryConfig } from "./config.js";
import { expandPath } from "./spec.js";

export function centralUrl(cfg: MemoryConfig, self: string, env: Env = process.env): string {
  if (cfg.central.kind === "remote") return cfg.central.url;
  const hub = cfg.central.device;
  const bare = cfg.devices[hub]?.bareRepo;
  if (!bare) throw new Error(`memory.toml: devices.${hub}.bare_repo is required when central is device:${hub}`);
  if (self === hub) return expandPath(bare, {}, env);
  const ssh = cfg.devices[hub]?.ssh;
  if (!ssh) throw new Error(`memory.toml: devices.${hub}.ssh is required when central is device:${hub}`);
  return `${ssh}:${bare.replace(/\\/g, "/")}`;
}

export function mirrorDivergedAction(mirror: string, bare: string, reason: string): string {
  const m = redactUrl(mirror);
  const target = m === mirror ? m : "<the mirror URL from memory.toml>";
  return `The mirror ${m} has history the hub cannot merge (${reason}); save any notes you want from it, then replace it with the hub's copy: git -C ${bare} push --force ${target} refs/heads/main:refs/heads/main, and run ${NAME} memory sync`;
}

const OWN_KILL = /\bgit \S+ failed: timed out\b/;
const CONNECT = /could not resolve (host|hostname)|name or service not known|temporary failure in name resolution|no such host is known|connect to host \S+ port \d+: (connection refused|connection timed out|operation timed out|no route to host|network is unreachable|host is down)|failed to connect to \S+ port \d+/i;

export function isHubUnreachable(reason: string): boolean {
  if (OWN_KILL.test(reason)) return false;
  return CONNECT.test(reason);
}

export function hubNetworkEnv(cfg: MemoryConfig, self: string, env: Env, gitSshCommand: string | null): Env | undefined {
  if (!cfg.mirrorFallback || cfg.central.kind !== "device" || cfg.central.device === self) return undefined;
  if (env.GIT_SSH_COMMAND || gitSshCommand !== null) return undefined;
  return { GIT_SSH_COMMAND: "ssh -o ConnectTimeout=10" };
}
