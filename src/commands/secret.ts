import { readFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { safeMessage } from "../agents/mcpserver.js";
import { inlineSecret } from "../capture.js";
import { NAME, POLICY_FILE } from "../name.js";
import type { Result } from "../output.js";
import { nativeCredential } from "../policy/parse.js";
import type { Policy } from "../policy/types.js";
import { getSecret, SecretLocked, setSecret, type Stored } from "../secrets.js";
import { withCommandLock } from "../repo.js";
import type { SyncDeps } from "../sync.js";
import { busy } from "./change.js";
import { closest, listText, loadWorkspace, note, refused, result, unknown, usage, type Invocation } from "./common.js";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function findSecret(text: string, names?: string[]): { name: string; field: string; line: number } | null {
  let raw: unknown;
  try {
    raw = parseToml(text);
  } catch {
    return null;
  }
  const mcp = isTable(raw) && isTable(raw.mcp) ? raw.mcp : {};
  const lines = text.split("\n");
  for (const [name, def] of Object.entries(mcp)) {
    if ((names && !names.includes(name)) || !isTable(def)) continue;
    const args = Array.isArray(def.args) ? def.args.filter((a): a is string => typeof a === "string") : [];
    const url = typeof def.url === "string" ? def.url : undefined;
    let field: string | null = null;
    if (isTable(def.env)) field = `env.${Object.keys(def.env)[0] ?? ""}`;
    else if (Array.isArray(def.env) && def.env.some((v) => typeof v !== "string" || !ENV_NAME.test(v))) field = "env";
    else if (inlineSecret(url, [])) field = "url";
    else if (typeof def.command === "string" && inlineSecret(undefined, [], def.command)) field = "command";
    else if (inlineSecret(undefined, args)) field = "args";
    else if (isTable(def.oauth) && def.oauth.client_secret !== undefined &&
      (typeof def.oauth.client_secret !== "string" || !ENV_NAME.test(def.oauth.client_secret))) field = "oauth.client_secret";
    else if (isTable(def.native) && nativeCredential(def.native)) field = "native";
    if (!field) continue;
    const header = lines.findIndex((l) => new RegExp(`^\\s*\\[\\s*mcp\\.["']?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*\\]`).test(l));
    const key = field.split(".")[0]!;
    const rel = header < 0 ? -1 : lines.slice(header + 1).findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
    return { name, field, line: header < 0 ? 0 : rel < 0 ? header + 1 : header + rel + 2 };
  }
  return null;
}

export function secretRefusal(hit: { name: string; field: string; line: number }, agents: string[], scope: string): Result {
  return refused("secret_value", {
    effect: agents.map((agent) => ({ item: `mcp:${hit.name}`, agent, scope, layer: "definition", before: "absent", after: "absent", state: "unchanged" as const })),
    unchanged: `${POLICY_FILE}${hit.line ? `:${hit.line}` : ""} contains a secret value in ${hit.field}. The value is hidden`,
    needs: "Replace the value with a local credential reference", next: `Remove the secret from ${POLICY_FILE}, then retry`,
  });
}


export interface SecretSetOptions {
  dryRun: boolean;
  yes: boolean;
}

// Every credential name the policy reads, with the servers that read it.
export function secretNames(policy: Policy): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [server, def] of Object.entries(policy.mcp)) {
    for (const n of new Set([...(def.env ?? []), ...(def.oauth?.client_secret ? [def.oauth.client_secret] : [])])) {
      out.set(n, [...(out.get(n) ?? []), `mcp:${server}`]);
    }
  }
  return out;
}

export async function secretSet(inv: Invocation, name: string, opts: SecretSetOptions): Promise<Result> {
  if (!ENV_NAME.test(name)) return usage(`${JSON.stringify(name)} is not a credential name; use letters, digits and underscores, starting with a letter or underscore`);
  const ws = await loadWorkspace(inv.deps);
  if (!("policy" in ws)) return ws;
  const names = secretNames(ws.policy);
  const servers = names.get(name);
  if (!servers) {
    return unknown("credential", name, closest(name, [...names.keys()]), `the env and oauth.client_secret names in ${POLICY_FILE}`);
  }
  const used = listText(servers);
  if (opts.dryRun) {
    return result("planned", {
      plannedExit: 0, effectNote: `None. A dry run reads no value.`,
      unchanged: [note("dry_run", `${name} was not read or stored. ${used} reads it`)],
      next: [`Run ${NAME} secret set ${name} without --dry-run to store it`],
    });
  }

  let value: string;
  try {
    value = await readValue(inv.deps, name);
  } catch (e) {
    return refused("secret_unread", { effectNote: "None.", unchanged: `Nothing was stored. Could not read the value (${safeMessage(e)})`, needs: `Pipe the value in or type it at the prompt`, next: `Run ${NAME} secret set ${name}` });
  }
  if (value === "") {
    return refused("secret_empty", { effectNote: "None.", unchanged: "Nothing was stored. The value was empty", needs: "Give a non-empty value", next: `Run ${NAME} secret set ${name}` });
  }

  // Sync stores credentials under the same lock; the read, compare and store are one step.
  const locked = await withCommandLock(async (): Promise<Result> => {
    const get = inv.deps.getSecret ?? ((n: string) => getSecret(n));
    // undefined: the store could not be read, so a value may exist and replacing it still needs --yes.
    const before = await get(name).catch((e: unknown) => (e instanceof SecretLocked ? e : undefined));
    // A value stored now would land in the fallback file, which a session that can read the keychain never consults.
    if (before instanceof SecretLocked) {
      return refused("credential_unreadable", {
        effectNote: "None.", unchanged: `Nothing was stored. ${before.store} holds ${name}, but this session cannot unlock it (as over SSH)`,
        needs: "Unlock the keychain", next: `Run ${NAME} secret set ${name} from a desktop session, or run security unlock-keychain first`,
      });
    }
    if (before === value) {
      return result("no_change", { unchanged: [note("secret_same", `${name} already holds this value on this device`, servers)], next: [`Run ${NAME} sync if ${used} is still missing it`] });
    }
    if (before !== null && !opts.yes) {
      return result("planned", {
        plannedExit: 2, effectNote: `This device's stored ${name} would be replaced. ${used} would use the new value after the next sync.`,
        unchanged: [before === undefined
          ? note("secret_unreadable", `Could not read the ${name} stored on this device, so it may hold a value; nothing was replaced`, servers)
          : note("secret_exists", `${name} already holds a different value on this device; nothing was replaced`, servers)],
        next: [`Run ${NAME} secret set ${name} --yes with the same value to replace it`],
      });
    }

    let stored: unknown;
    try {
      stored = await (inv.deps.setSecret ?? ((n: string, v: string) => setSecret(n, v)))(name, value);
    } catch (e) {
      return refused("secret_store_failed", { effectNote: "None.", unchanged: `Nothing was stored. The credential store failed (${safeMessage(e)})`, needs: "Fix this device's credential store", next: `Run ${NAME} secret set ${name} again` });
    }
    const file = typeof stored === "object" && stored !== null && (stored as Stored).store === "file" ? (stored as Stored).file : undefined;
    return result("applied", {
      changed: [{ operation: before === null ? "store_secret" : "replace_secret", item: `secret:${name}`, summary: `${before === null ? "Stored" : "Replaced"} ${name} on this device` }],
      effectNote: `${used} can use ${name} on this device after the next sync. The value is hidden.`,
      unchanged: file ? [note("secret_file", `No platform credential store was available, so ${name} is in ${file} with mode 0600`)] : [],
      next: [`Run ${NAME} sync`, `Run ${NAME} secret set ${name} on each other device that needs it`],
    });
  }, inv.deps.lockWaitMs);
  return locked === "busy" ? busy("The credential was not stored") : locked;
}

async function readValue(deps: SyncDeps, name: string): Promise<string> {
  let raw: string;
  if (deps.stdin !== undefined) raw = Buffer.from(deps.stdin).toString("utf8");
  else if (process.stdin.isTTY) raw = await promptHidden(`Value for ${name} (hidden): `);
  else raw = readFileSync(0, "utf8");
  return raw.replace(/\r?\n$/, "");
}

// Reads one line from the terminal with echo off.
function promptHidden(label: string): Promise<string> {
  const input = process.stdin;
  process.stderr.write(label);
  input.setRawMode(true);
  input.setEncoding("utf8");
  input.resume();
  return new Promise((resolve, reject) => {
    let chars: string[] = [];
    const finish = (err?: Error) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(chars.join(""));
    };
    const onData = (s: string) => {
      for (const ch of s) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return finish();
        if (ch === "\u0003") return finish(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") chars = chars.slice(0, -1);
        else chars.push(ch);
      }
    };
    input.on("data", onData);
  });
}
