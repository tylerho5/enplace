import { homedir } from "node:os";
import type { Env } from "../agents/registry.js";
import { credentialDir } from "./guard.js";

export type ProjectStrategy =
  | { strategy: "jsonl-field"; files: string; field: string; line: "first" | "any"; match?: "folder" }
  | { strategy: "file"; path: string }
  | { strategy: "command"; run: string[] };

export interface SlugRule {
  replace: [pattern: string, replacement: string][];
  prefix?: string;
  suffix?: string;
}

export type FolderFor = { template: string; slug: SlugRule } | { strategy: "command"; run: string[] };

// How one store differs from another, as data the one store engine reads. Memory, instruction and user-chosen file stores are rows of it.
interface StorePolicy {
  id: string;
  enabled: boolean;
  // resolver: an edit made on two devices goes to the [resolver] command; newer: the newer edit stays and the other is saved as a conflict copy.
  conflicts: "resolver" | "newer";
  // Merges line by line after every other file of its folder.
  index?: string;
}

// A store of whole folders: every file under a per-project folder that a strategy maps to a project. Nested layout in the clone.
export interface FolderStoreSpec extends StorePolicy {
  kind: "folders";
  root: string;
  folders: string;
  project: ProjectStrategy;
  folderFor: FolderFor;
  index: string;
  exclude: string[];
  adapter?: string;
}

// Where a file store's folders are. Each file is one flat name in the clone (`.claude%2FCLAUDE.md`).
// agent-dirs: one folder per agent's instruction dir, keyed by agent, holding the registry's instruction files;
// checkouts: every checkout, keyed by project, holding the registry's project instruction files; with worktrees, a file gone
// from some of a project's folders on this device comes back there, since cleaning one worktree is not deleting it everywhere;
// paths: the listed files and folders, under home (key "~") or a listed project's main checkout.
export type FilePlacement =
  | { from: "agent-dirs" }
  | { from: "checkouts"; worktrees: boolean }
  | { from: "paths"; paths: Record<string, string[]> };

export interface FileStoreSpec extends StorePolicy {
  kind: "files";
  placement: FilePlacement;
}

// The key of paths under the home folder.
export const HOME_KEY = "~";

export interface InstructionSpec {
  user?: { dir: string; files: string[] };
  project?: string[];
  enabled: boolean;
}

export type StoreSpec = FolderStoreSpec | FileStoreSpec;

type Table = Record<string, unknown>;

const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

export function expandPath(template: string, vars: Record<string, string>, env: Env): string {
  const home = (env.HOME || env.USERPROFILE || homedir()).replace(/[\\/]+$/, "");
  let out = template.replace(/\{env:([^|}]+)(?:\|([^}]*))?\}/g, (_, name: string, fallback?: string) =>
    env[name] || fallback || "");
  out = out.replace(/^~(?=$|[\\/])/, () => home).replace(/\{home\}/g, () => home);
  return out.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}

function str(t: Table, key: string): string {
  if (typeof t[key] !== "string" || t[key] === "") throw new Error(`${key} must be a non-empty string`);
  return t[key] as string;
}

function strings(t: Table, key: string): string[] {
  if (!isStrings(t[key])) throw new Error(`${key} must be an array of strings`);
  return t[key] as string[];
}

function parseProject(v: unknown): ProjectStrategy {
  if (!isTable(v)) throw new Error("project must be a table");
  if (v.strategy === "jsonl-field") {
    const line = v.line ?? "any";
    if (line !== "first" && line !== "any") throw new Error('project.line must be "first" or "any"');
    if (v.match !== undefined && v.match !== "folder") throw new Error('project.match must be "folder"');
    return {
      strategy: "jsonl-field", files: str(v, "files"), field: str(v, "field"), line,
      ...(v.match === "folder" ? { match: "folder" as const } : {}),
    };
  }
  if (v.strategy === "file") return { strategy: "file", path: str(v, "path") };
  if (v.strategy === "command") return { strategy: "command", run: strings(v, "run") };
  throw new Error("project.strategy must be jsonl-field, file or command");
}

function parseSlug(v: unknown): SlugRule {
  if (!isTable(v) || !Array.isArray(v.replace)) throw new Error("folder_for.slug.replace must be an array");
  const replace = v.replace.map((p): [string, string] => {
    if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== "string" || typeof p[1] !== "string") {
      throw new Error("folder_for.slug.replace entries must be [pattern, replacement]");
    }
    try {
      new RegExp(p[0]);
    } catch {
      throw new Error(`folder_for.slug.replace has an invalid pattern: ${p[0]}`);
    }
    return [p[0], p[1]];
  });
  for (const k of ["prefix", "suffix"]) if (v[k] !== undefined && typeof v[k] !== "string") throw new Error(`folder_for.slug.${k} must be a string`);
  return { replace, ...(v.prefix !== undefined ? { prefix: v.prefix as string } : {}), ...(v.suffix !== undefined ? { suffix: v.suffix as string } : {}) };
}

function parseFolderFor(v: unknown): FolderFor {
  if (!isTable(v)) throw new Error("folder_for must be a table");
  if (v.strategy === "command") return { strategy: "command", run: strings(v, "run") };
  return { template: str(v, "template"), slug: parseSlug(v.slug) };
}

const MISSING = Symbol("missing");

export function parseStore(id: string, table: unknown, base?: FolderStoreSpec): FolderStoreSpec {
  if (!isTable(table)) throw new Error("store must be a table");
  const field = <T>(key: string, parse: (v: unknown) => T, fallback: T | typeof MISSING): T => {
    if (table[key] !== undefined) return parse(table[key]);
    if (fallback === MISSING) throw new Error(`${key} is required`);
    return fallback;
  };
  const text = (key: string) => (v: unknown) => str({ [key]: v }, key);
  if (table.enabled !== undefined && typeof table.enabled !== "boolean") throw new Error("enabled must be a boolean");
  if (table.guard !== undefined) throw new Error("guard is not a setting: the credential guard runs for every store and cannot be turned off");
  const adapter = field<string | undefined>("adapter", text("adapter"), base?.adapter);
  const spec: FolderStoreSpec = {
    kind: "folders",
    id,
    root: field("root", text("root"), base?.root ?? MISSING),
    folders: field("folders", text("folders"), base?.folders ?? MISSING),
    project: field("project", parseProject, base?.project ?? MISSING),
    folderFor: field("folder_for", parseFolderFor, base?.folderFor ?? MISSING),
    index: field("index", text("index"), base?.index ?? "MEMORY.md"),
    exclude: field("exclude", (v) => strings({ exclude: v }, "exclude"), base?.exclude ?? []),
    enabled: (table.enabled as boolean | undefined) ?? base?.enabled ?? false,
    conflicts: "resolver",
  };
  if (adapter !== undefined) spec.adapter = adapter;
  return spec;
}

// A built-in file store's table switches it on or off; a store placed by paths also lists them.
export function parseFileStore(base: FileStoreSpec, table: unknown): FileStoreSpec {
  if (!isTable(table)) throw new Error("store must be a table");
  const keys = base.placement.from === "paths" ? ["enabled", "paths"] : ["enabled"];
  const extra = Object.keys(table).filter((k) => !keys.includes(k));
  if (extra.length) throw new Error(`${base.id} is built in and takes only ${keys.join(" and ")}, not ${extra.join(", ")}`);
  if (table.enabled !== undefined && typeof table.enabled !== "boolean") throw new Error("enabled must be a boolean");
  const enabled = (table.enabled as boolean | undefined) ?? base.enabled;
  if (base.placement.from !== "paths" || table.paths === undefined) return { ...base, enabled };
  if (!isTable(table.paths)) throw new Error('paths must be a table of "~" or a project key = ["path", ...]');
  const paths: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(table.paths)) {
    if (key !== HOME_KEY && (!key || key.split("/").some((p) => p === "" || p === "." || p === ".." || p === HOME_KEY))) {
      throw new Error(`paths has an invalid key "${key}"; use "~" or a project key`);
    }
    try {
      paths[key] = parseFilePaths(list);
    } catch (e) {
      throw new Error(`paths."${key}": ${(e as Error).message}`);
    }
  }
  return { ...base, enabled, placement: { from: "paths", paths } };
}

// A listed path names a file or a folder under its root (home or a checkout); it never reaches git's own folder or uses glob characters.
export function parseFilePaths(v: unknown): string[] {
  const paths = parseRelFiles(v, "paths");
  const glob = paths.find((p) => /[*?[\]{}]/.test(p));
  if (glob) throw new Error(`paths entry "${glob}" uses a glob character; list the file or folder itself`);
  for (const p of paths) {
    const dir = credentialDir(p);
    if (dir !== null) throw new Error(`paths entry "${p}" is in ${dir}, a folder that holds credentials, and never syncs`);
  }
  return [...new Set(paths)];
}

// The listed path a name falls under, so `.claude/plans` covers `.claude/plans/roadmap.md` and nothing beside it.
export const coveringPath = (paths: readonly string[], rel: string): string | undefined =>
  paths.find((p) => rel === p || rel.startsWith(`${p}/`));

const INSTRUCTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseRelFiles(v: unknown, label: string): string[] {
  if (!isStrings(v) || v.length === 0) throw new Error(`${label} must be a non-empty array of relative file paths`);
  const out: string[] = [];
  for (const raw of v) {
    const rel = raw.replace(/\\/g, "/").replace(/(.)\/+$/, "$1");
    if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.startsWith("~") || rel.startsWith("{home}")) {
      throw new Error(`${label} entry "${raw}" must be a relative path`);
    }
    const parts = rel.split("/");
    if (parts.some((p) => p === "" || p === "." || p === "..") || parts[0] === ".git") {
      throw new Error(`${label} entry "${raw}" is not a valid relative file path`);
    }
    if (!out.includes(rel)) out.push(rel);
  }
  return out;
}

export function parseInstructionSpec(id: string, table: unknown, allowEnabled = true): InstructionSpec {
  if (!INSTRUCTION_ID.test(id)) throw new Error(`instructions.${id}: id must start with a letter or digit and use only letters, digits, ., _ or -`);
  if (!isTable(table)) throw new Error("instruction entry must be a table");
  const allowed = allowEnabled ? ["user", "project", "enabled"] : ["user", "project"];
  const extra = Object.keys(table).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`unknown key ${extra.join(", ")}; use ${allowed.join(", ")}`);
  if (allowEnabled && table.enabled !== undefined && typeof table.enabled !== "boolean") throw new Error("enabled must be a boolean");
  const enabled = allowEnabled ? ((table.enabled as boolean | undefined) ?? true) : true;

  let user: { dir: string; files: string[] } | undefined;
  if (table.user !== undefined) {
    if (!isTable(table.user)) throw new Error("user must be a table with dir and files");
    const extraUser = Object.keys(table.user).filter((k) => k !== "dir" && k !== "files");
    if (extraUser.length) throw new Error(`user has unknown key ${extraUser.join(", ")}; use dir and files`);
    const dir = str(table.user, "dir");
    const files = parseRelFiles(table.user.files, "user.files");
    user = { dir, files };
  }

  let project: string[] | undefined;
  if (table.project !== undefined) project = parseRelFiles(table.project, "project");
  if (enabled && user === undefined && project === undefined) {
    throw new Error("expected user, project, or both");
  }
  return { ...(user ? { user } : {}), ...(project ? { project } : {}), enabled };
}
