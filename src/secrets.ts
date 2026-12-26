import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { configDir } from "./device.js";
import { commandMissing, runCommand, type RunOptions, type Runner } from "./exec.js";
import { assertWritableStore, replaceFile } from "./fsedit.js";
import { NAME } from "./name.js";

export interface SecretOptions {
  platform?: NodeJS.Platform;
  run?: Runner;
  file?: string;
}

type Call = [string, string[], RunOptions?];

const ENV_PREFIX = NAME.toUpperCase().replace(/[^A-Z0-9]/g, "_");
const ENV_NAME = `${ENV_PREFIX}_SECRET_NAME`;
const ENV_SERVICE = `${ENV_PREFIX}_SECRET_SERVICE`;
const VAULT =
  "$ErrorActionPreference='Stop';" +
  "$u=New-Object System.Text.UTF8Encoding $false;[Console]::InputEncoding=$u;[Console]::OutputEncoding=$u;" +
  "[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime];" +
  "$v=New-Object Windows.Security.Credentials.PasswordVault;";
const ps = (script: string, name: string, input?: string): Call => [
  "powershell",
  ["-NoProfile", "-NonInteractive", "-Command", VAULT + script],
  { env: { ...process.env, [ENV_NAME]: name, [ENV_SERVICE]: NAME }, input },
];

export const UNLOCK_ADVICE = "Sync from a desktop session, or run security unlock-keychain first.";

// The store holds the name, but this session cannot read the value: the macOS keychain is locked, as over SSH.
export class SecretLocked extends Error {
  constructor(readonly secret: string, readonly store: string) {
    super(`${store} holds ${secret}, but this session cannot read it`);
  }
}

interface Tool {
  store: string;
  get: (n: string) => Call;
  set: (n: string, v: string) => Call;
  // Exits 0 when the store holds the name, without reading its value, even while the store is locked.
  has?: (n: string) => Call;
  // the exit status of a read that found the name in a store this session cannot unlock
  locked?: number;
}

const TOOLS: Partial<Record<NodeJS.Platform, Tool>> = {
  darwin: {
    store: "the macOS keychain",
    // errSecInteractionNotAllowed; a name that is absent exits 44 instead
    locked: 36,
    get: (n) => ["security", ["find-generic-password", "-s", NAME, "-a", n, "-w"]],
    has: (n) => ["security", ["find-generic-password", "-s", NAME, "-a", n]],
    set: (n, v) => {
      if (/[\r\n]/.test(v)) throw new Error(`${n} contains a line break; the macOS keychain tool cannot take it`);
      return ["security", ["-i"], { input: `add-generic-password -U -s ${NAME} -a ${n} -w ${securityQuote(v)}\n` }];
    },
  },
  linux: {
    store: "the Secret Service",
    get: (n) => ["secret-tool", ["lookup", "service", NAME, "account", n]],
    set: (n, v) => ["secret-tool", ["store", `--label=${NAME} ${n}`, "service", NAME, "account", n], { input: v }],
  },
  win32: {
    store: "Windows Credential Manager",
    get: (n) => ps(`try{$c=$v.Retrieve($env:${ENV_SERVICE},$env:${ENV_NAME})}catch{exit 44};$c.RetrievePassword();[Console]::Out.Write($c.Password)`, n),
    // FindAllByResource returns credentials with their passwords left empty.
    has: (n) => ps(`try{$c=@($v.FindAllByResource($env:${ENV_SERVICE})|Where-Object{$_.UserName -eq $env:${ENV_NAME}})}catch{exit 44};if($c.Count){exit 0};exit 44`, n),
    set: (n, v) => ps(`$v.Add((New-Object Windows.Security.Credentials.PasswordCredential($env:${ENV_SERVICE},$env:${ENV_NAME},[Console]::In.ReadToEnd())))`, n, v),
  },
};

// `security -i` reads commands from stdin; double quotes group, backslash escapes the next character.
export const securityQuote = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;

const UNAVAILABLE = /d-?bus|secret service|org\.freedesktop|keychain.*(locked|not available)|User interaction is not allowed/i;

// Where a value goes when the platform credential store is unavailable.
export const secretsFile = () => join(configDir(), "secrets.toml");
const fallbackFile = (opts: SecretOptions) => opts.file ?? secretsFile();

async function readFallback(file: string): Promise<Record<string, string>> {
  try {
    const t = parseToml(await readFile(file, "utf8")) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(t).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file} is not readable TOML`);
  }
}

// null: the name is stored nowhere on this device. Throws SecretLocked when only a locked store holds it.
export async function getSecret(name: string, opts: SecretOptions = {}): Promise<string | null> {
  const tool = TOOLS[opts.platform ?? process.platform];
  let locked = false;
  if (tool) {
    try {
      const [cmd, args, o] = tool.get(name);
      const r = await (opts.run ?? runCommand)(cmd, args, o);
      const v = r.stdout.replace(/\r?\n$/, "");
      if (r.status === 0 && v !== "") return v;
      locked = r.status === tool.locked;
    } catch (e) {
      if (!commandMissing(e)) throw e;
    }
  }
  const v = (await readFallback(fallbackFile(opts)))[name];
  if (v !== undefined) return v;
  if (locked) throw new SecretLocked(name, tool!.store);
  return null;
}

export interface DoubleStored {
  name: string;
  store: string;
  file: string;
}

// Names held both in the fallback file and in the platform store. A session that cannot reach the platform store
// reads the file copy, so the two can hand agents different values. Never reads a value from either store; a
// platform with no existence-only lookup (the Secret Service) is not checked.
export async function secretsInBothStores(names: string[], opts: SecretOptions = {}): Promise<DoubleStored[]> {
  const tool = TOOLS[opts.platform ?? process.platform];
  if (!tool?.has) return [];
  const file = fallbackFile(opts);
  // A file that cannot be read is reported where a value is needed from it, not here.
  const inFile = await readFallback(file).then((t) => new Set(Object.keys(t)), () => new Set<string>());
  const out: DoubleStored[] = [];
  for (const name of names.filter((n) => inFile.has(n))) {
    try {
      const [cmd, args, o] = tool.has(name);
      if ((await (opts.run ?? runCommand)(cmd, args, o)).status === 0) out.push({ name, store: tool.store, file });
    } catch (e) {
      if (!commandMissing(e)) throw e;
    }
  }
  return out;
}

export interface Stored {
  store: "platform" | "file";
  file?: string;
}

export async function setSecret(name: string, value: string, opts: SecretOptions = {}): Promise<Stored> {
  const tool = TOOLS[opts.platform ?? process.platform];
  if (tool) {
    try {
      const [cmd, args, o] = tool.set(name, value);
      const r = await (opts.run ?? runCommand)(cmd, args, o);
      if (r.status === 0) {
        // A copy left in the file would shadow this value wherever the platform store cannot be reached.
        await dropFromFallback(name, fallbackFile(opts)).catch(() => undefined);
        return { store: "platform" };
      }
      if (!UNAVAILABLE.test(r.stderr)) throw new Error(`${cmd} could not store ${name} (exit ${r.status})`);
    } catch (e) {
      if (!commandMissing(e)) throw e;
    }
  }
  const file = fallbackFile(opts);
  await assertWritableStore(file);
  await writeFallback(file, { ...(await readFallback(file)), [name]: value });
  return { store: "file", file };
}

async function writeFallback(file: string, all: Record<string, string>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, `${stringifyToml(all)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await replaceFile(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

async function dropFromFallback(name: string, file: string): Promise<void> {
  const all = await readFallback(file);
  if (!(name in all)) return;
  delete all[name];
  await assertWritableStore(file);
  await writeFallback(file, all);
}
