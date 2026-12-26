import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configDir } from "../device.js";
import type { Runner } from "../exec.js";
import { replaceFileSync } from "../fsedit.js";
import { DEVICES_DIR } from "../inventory.js";
import { NAME, POLICY_FILE } from "../name.js";
import type { Policy } from "../policy/types.js";
import type { Hub } from "./api.js";

export const DEFAULT_PORT = 47811;
export const tokenFile = () => join(configDir(), "dashboard.token");

// The secret a browser presents. It stays in this device's config folder, never in the skills repo.
export function readOrCreateToken(file = tokenFile()): string {
  try {
    const t = readFileSync(file, "utf8").trim();
    if (t) return t;
  } catch {
    // first run on this device
  }
  const t = randomBytes(24).toString("base64url");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${t}\n`, { mode: 0o600 });
  return t;
}

export function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Each device records a hash of its own token in the skills repo, so the hub accepts a link made on any of them.
const TOKEN_SUFFIX = ".dashboard-token";
export const deviceTokenFile = (device: string) => `${DEVICES_DIR}/${device}${TOKEN_SUFFIX}`;
export const tokenHash = (token: string) => `sha256:${createHash("sha256").update(token).digest("hex")}`;

// Writes this device's token hash into the repo; true when the file changed.
export function recordDeviceToken(repo: string, device: string, token: string): boolean {
  const file = join(repo, ...deviceTokenFile(device).split("/"));
  const next = `${tokenHash(token)}\n`;
  try {
    if (readFileSync(file, "utf8") === next) return false;
  } catch {
    // not recorded yet
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, next);
    replaceFileSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}

export function deviceTokenHashes(repo: string): Set<string> {
  let names: string[];
  try {
    names = readdirSync(join(repo, DEVICES_DIR)).filter((n) => n.endsWith(TOKEN_SUFFIX));
  } catch {
    return new Set();
  }
  const out = new Set<string>();
  for (const n of names) {
    try {
      out.add(readFileSync(join(repo, DEVICES_DIR, n), "utf8").trim());
    } catch {
      continue;
    }
  }
  return out;
}

export const tokenAccepted = (given: string, own: string, hashes: Set<string>) => sameToken(given, own) || hashes.has(tokenHash(given));

const isLoopback = (host: string) => host === "localhost" || host === "::1" || /^127\./.test(host);

// Where serve listens on this device. host undefined listens on every interface.
export interface Listen {
  host: string | undefined;
  port: number;
  hub: Hub | null;
}

// The hub named in [dashboard] listens on every interface at its url's port; any other device listens on loopback only.
export function listenPlan(policy: Policy, device: string, flags: { host?: string; port?: number }): Listen | { refused: string } {
  const hub = policy.dashboard ? { device: policy.dashboard.hub, url: policy.dashboard.url } : null;
  const isHub = hub?.device === device;
  const port = flags.port ?? (isHub ? Number(new URL(hub!.url).port) : DEFAULT_PORT);
  const host = flags.host ?? (isHub ? undefined : "127.0.0.1");
  if (!isHub && (host === undefined || !isLoopback(host))) {
    return {
      refused: hub
        ? `[dashboard] in ${POLICY_FILE} names ${hub.device} as the hub, so ${device} serves on loopback only. Open ${hub.url} instead`
        : `No device is the dashboard hub, so ${device} serves on loopback only. Add [dashboard] with hub = "${device}" and url to ${POLICY_FILE} to serve on the network`,
    };
  }
  return { host, port, hub };
}

export const localUrl = (port: number, token: string) => `http://127.0.0.1:${port}/#token=${token}`;

// True when an enplace dashboard answers at origin.
export async function answers(origin: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const r = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok && ((await r.json()) as { app?: string }).app === NAME;
  } catch {
    return false;
  }
}

export async function openBrowser(url: string, run: Runner, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const [cmd, args] = platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  const r = await run(cmd as string, args as string[]).catch(() => null);
  return r?.status === 0;
}
