import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import type { Env } from "../agents/registry.js";
import { runCommand, type Runner } from "../exec.js";
import { globPaths } from "./glob.js";
import { projectRoot, samePath } from "./keys.js";
import { expandPath, type FolderStoreSpec, type SlugRule } from "./spec.js";

interface Adapter {
  projectOf?: (folder: string) => string | null | Promise<string | null>;
  folderFor?: (projectRoot: string) => string | Promise<string>;
}

const identity = async (p: string) => p;
const rootDir = (spec: FolderStoreSpec, env: Env) => expandPath(spec.root, {}, env);

const valueCache = new Map<string, string>();
const rootCache = new Map<string, Promise<string>>();
export const resetProjectCache = () => {
  valueCache.clear();
  rootCache.clear();
};

export interface DiscoverPass {
  globs: Map<string, string[]>;
  fields: Map<string, string | null>;
  folders: Map<string, Promise<string>>;
  keys: Map<string, Promise<string | null>>;
  // store id -> each known checkout's folder name in that store
  checkoutFolders: Map<string, Promise<{ folder: string; root: string }[]>>;
}

export const newPass = (): DiscoverPass => ({ globs: new Map(), fields: new Map(), folders: new Map(), keys: new Map(), checkoutFolders: new Map() });

export function cachedRoot(path: string): Promise<string> {
  let r = rootCache.get(path);
  if (!r) rootCache.set(path, (r = projectRoot(path)));
  return r;
}

export function applySlug(rule: SlugRule, path: string): string {
  let out = path;
  for (const [pattern, replacement] of rule.replace) out = out.replace(new RegExp(pattern, "g"), replacement);
  return `${rule.prefix ?? ""}${out}${rule.suffix ?? ""}`;
}

export function listFolders(spec: FolderStoreSpec, env: Env): string[] {
  const isDir = (p: string) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  return globPaths(`${rootDir(spec, env)}/${spec.folders}`).filter(isDir);
}

function* lines(file: string): Generator<string> {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(65536);
    let carry = "";
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) {
      const parts = (carry + buf.toString("utf8", 0, n)).split("\n");
      carry = parts.pop()!;
      yield* parts;
    }
    if (carry) yield carry;
  } finally {
    closeSync(fd);
  }
}

function fieldOf(file: string, field: string, first: boolean): string | null {
  const key = `${field}\0${file}`;
  const cached = valueCache.get(key);
  if (cached !== undefined) return cached;
  try {
    for (const line of lines(file)) {
      let value: unknown;
      try {
        value = (JSON.parse(line) as Record<string, unknown> | null)?.[field];
      } catch {
        value = undefined;
      }
      if (typeof value === "string" && value !== "") {
        valueCache.set(key, value);
        return value;
      }
      if (first) return null;
    }
  } catch {
    return null;
  }
  return null;
}

async function loadAdapter(spec: FolderStoreSpec, env: Env): Promise<Adapter> {
  const repo = env.ENPLACE_MEMORY_REPO;
  if (!repo && !isAbsolute(spec.adapter!)) throw new Error("ENPLACE_MEMORY_REPO is not set");
  const file = isAbsolute(spec.adapter!) ? spec.adapter! : join(repo!, spec.adapter!);
  return (await import(`${pathToFileURL(file).href}?v=${statSync(file).mtimeMs}`)) as Adapter;
}

async function runForStdout(run: Runner, argv: string[]): Promise<string | null> {
  const [cmd, ...args] = argv;
  const r = await run(cmd!, args);
  return r.status === 0 && r.stdout.trim() !== "" ? r.stdout.trim() : null;
}

export async function projectOf(
  spec: FolderStoreSpec,
  folder: string,
  env: Env,
  run: Runner = runCommand,
  rootOf: (p: string) => Promise<string> = identity,
  pass?: DiscoverPass,
): Promise<string | null> {
  if (spec.adapter) {
    const mod = await loadAdapter(spec, env);
    if (typeof mod.projectOf !== "function") throw new Error(`adapter ${spec.adapter} does not export projectOf`);
    return (await mod.projectOf(folder)) ?? null;
  }
  const vars = { root: rootDir(spec, env), folder, name: basename(folder) };
  const p = spec.project;
  if (p.strategy === "command") return runForStdout(run, p.run.map((a) => expandPath(a, vars, env)));
  if (p.strategy === "file") {
    try {
      return readFileSync(expandPath(p.path, vars, env), "utf8").trim() || null;
    } catch {
      return null;
    }
  }
  const pattern = expandPath(p.files, vars, env);
  const files = pass?.globs.get(pattern) ?? globPaths(pattern);
  pass?.globs.set(pattern, files);
  const field = (f: string) => {
    if (!pass) return fieldOf(f, p.field, p.line === "first");
    const key = `${p.field}\0${p.line}\0${f}`;
    if (!pass.fields.has(key)) pass.fields.set(key, fieldOf(f, p.field, p.line === "first"));
    return pass.fields.get(key)!;
  };
  if (p.match !== "folder") {
    for (const f of files) {
      const v = field(f);
      if (v !== null) return v;
    }
    return null;
  }
  const folderOf = (v: string) => {
    const key = `${spec.id}\0${v}`;
    let out = pass?.folders.get(key);
    if (!out) {
      out = rootOf(v).then((r) => folderFor(spec, r, env, run));
      pass?.folders.set(key, out);
    }
    return out;
  };
  const seen = new Set<string>();
  for (const f of files) {
    const v = field(f);
    if (v === null || seen.has(v)) continue;
    seen.add(v);
    if (samePath(normalize(await folderOf(v)), normalize(folder))) return v;
  }
  return null;
}

export async function folderFor(spec: FolderStoreSpec, projectRoot: string, env: Env, run: Runner = runCommand): Promise<string> {
  if (spec.adapter) {
    const mod = await loadAdapter(spec, env);
    if (typeof mod.folderFor !== "function") throw new Error(`adapter ${spec.adapter} does not export folderFor`);
    return mod.folderFor(projectRoot);
  }
  const root = rootDir(spec, env);
  const f = spec.folderFor;
  if ("strategy" in f) {
    const out = await runForStdout(run, f.run.map((a) => expandPath(a, { root, project: projectRoot }, env)));
    if (out === null) throw new Error("folder_for command failed or printed nothing");
    return out;
  }
  return expandPath(f.template, { root, slug: applySlug(f.slug, projectRoot) }, env);
}
