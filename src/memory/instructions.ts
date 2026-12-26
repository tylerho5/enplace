import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builtinAgents, type Env } from "../agents/registry.js";
import { needs, note, refused, result } from "../commands/common.js";
import { replaceFileSync } from "../fsedit.js";
import { runGit } from "../git.js";
import { NAME } from "../name.js";
import { skippedResult, type Change, type Effect, type Result } from "../output.js";
import { lockHolderPid, withLock } from "../repo.js";
import type { SyncDeps } from "../sync.js";
import { parseMemoryConfig } from "./config.js";
import { instructionConflicts, registeredInstructions } from "./files.js";
import { isReady, memoryReady } from "./ready.js";
import { parseInstructionSpec, type InstructionSpec } from "./spec.js";
import { identify, memorySync, type MemorySyncDeps } from "./sync.js";
import { credentialReason } from "./guard.js";

export interface InstructionListRow {
  id: string;
  source: "built-in" | "policy" | "memory.toml";
  enabled: boolean;
  user?: { dir: string; files: string[] };
  project: string[];
}

export interface InstructionAddOptions {
  userDir?: string;
  userFiles?: string[];
  projectFiles?: string[];
  disabled?: boolean;
  dryRun?: boolean;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const tomlKey = (name: string) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name));
const unquote = (s: string) => (s.startsWith('"') && s.endsWith('"') ? JSON.parse(s) as string : s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1) : s);

function parseHeaderPath(line: string): string[] | null {
  const m = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
  if (!m || m[1]!.startsWith("[")) return null;
  const parts: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < m[1]!.length; i++) {
    const ch = m[1]![i]!;
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"') cur += m[1]![++i] ?? "";
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ".") {
      parts.push(unquote(cur.trim()));
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(unquote(cur.trim()));
  return parts;
}

function formatBlock(id: string, spec: InstructionSpec): string {
  const lines = [`[instructions.${tomlKey(id)}]`];
  if (!spec.enabled) lines.push("enabled = false");
  if (spec.user) lines.push(`user = { dir = ${JSON.stringify(spec.user.dir)}, files = ${JSON.stringify(spec.user.files)} }`);
  if (spec.project) lines.push(`project = ${JSON.stringify(spec.project)}`);
  return lines.join("\n") + "\n";
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, "utf8");
    replaceFileSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export const editMemoryInstructions = (text: string, id: string, spec: InstructionSpec | null): { text: string; existed: boolean } =>
  editMemoryTable(text, "instructions", id, spec === null ? null : formatBlock(id, spec));

// Replace or remove `[<table>.<id>]` (including subtables or keys under `[<table>]`), or with no id the whole `[<table>]`
// and its subtables, while keeping comments and other tables.
export function editMemoryTable(text: string, table: string, id: string | null, block: string | null): { text: string; existed: boolean } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  const out: string[] = [];
  let existed = false;
  let insertedAt = -1;
  let inTargetSection = false;
  let inInstructionsTable = false;
  const keyForms = new Set([id, JSON.stringify(id), `'${id}'`]);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const header = parseHeaderPath(line);
    if (header !== null) {
      inTargetSection = header[0] === table && (id === null || (header.length >= 2 && header[1] === id));
      inInstructionsTable = id !== null && header.length === 1 && header[0] === table;
      if (inTargetSection) {
        existed = true;
        if (insertedAt < 0) insertedAt = out.length;
        continue;
      }
      out.push(line);
      continue;
    }
    if (inTargetSection) continue;
    if (inInstructionsTable) {
      const assign = /^\s*([^\s=]+)\s*=/.exec(line);
      if (assign && keyForms.has(assign[1]!)) {
        existed = true;
        continue;
      }
    }
    out.push(line);
  }

  // Collapse double blank lines left behind by a removed section.
  const cleaned: string[] = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i] === "" && (cleaned.length === 0 || cleaned[cleaned.length - 1] === "")) {
      if (i < insertedAt) insertedAt--;
      continue;
    }
    cleaned.push(out[i]!);
  }
  while (cleaned.length && cleaned[cleaned.length - 1] === "") cleaned.pop();

  if (block !== null) {
    const blockLines = block.trimEnd().split("\n");
    if (insertedAt >= 0 && insertedAt <= cleaned.length) {
      const before = cleaned.slice(0, insertedAt);
      const after = cleaned.slice(insertedAt);
      while (before.length && before[before.length - 1] === "") before.pop();
      while (after.length && after[0] === "") after.shift();
      const parts: string[] = [];
      if (before.length) parts.push(...before, "");
      parts.push(...blockLines);
      if (after.length) parts.push("", ...after);
      return { text: parts.join(eol) + eol, existed };
    }
    const next = cleaned.length ? [...cleaned, "", ...blockLines] : blockLines;
    return { text: next.join(eol) + eol, existed };
  }

  return { text: cleaned.length ? cleaned.join(eol) + eol : "", existed };
}

// Rewrite memory.toml under the memory lock from its current text, so an edit made by a sync in between is kept, and commit it.
export function commitMemoryToml(repo: string, device: string, edit: (current: string) => string, subject: string): Promise<void | "busy"> {
  const tomlPath = join(repo, "memory.toml");
  return withLock(async () => {
    await identify(repo, device);
    const updated = edit(readFileSync(tomlPath, "utf8"));
    parseMemoryConfig(updated);
    const held = credentialReason("memory.toml", Buffer.from(updated));
    if (held !== null) throw new Error(`memory.toml was not changed, because the new text ${held.replace(/^it /, "")}`);
    writeAtomic(tomlPath, updated);
    const add = await runGit(repo, ["add", "--", "memory.toml"]);
    if (add.status !== 0) throw new Error(add.stderr.trim() || "git add failed");
    const diff = await runGit(repo, ["diff", "--cached", "--quiet", "--", "memory.toml"]);
    if (diff.status === 1) {
      const commit = await runGit(repo, ["commit", "-q", "--no-verify", "-m", `${NAME}: ${subject}`, "--", "memory.toml"], { configIdentity: true });
      if (commit.status !== 0) throw new Error(commit.stderr.trim() || "git commit failed");
    }
  }, { name: "memory.lock" });
}

function summarize(spec: Pick<InstructionSpec, "user" | "project" | "enabled">): string {
  if (!spec.enabled) return "disabled";
  const parts: string[] = [];
  if (spec.user) parts.push(`user ${spec.user.dir} (${spec.user.files.join(", ")})`);
  if (spec.project?.length) parts.push(`project ${spec.project.join(", ")}`);
  return parts.join("; ") || "empty";
}

export async function memoryInstructionsList(deps: SyncDeps = {}): Promise<Result & { instructions?: InstructionListRow[] }> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const { cfg, device } = ready;
  const env: Env = deps.env ?? process.env;
  const fromMemory = cfg.instructions ?? {};
  const fromPolicy = registeredInstructions({}, device.repo, env);
  const builtins = builtinAgents(env);

  const ids = [...new Set([
    ...Object.values(builtins).filter((a) => a.instructions).map((a) => a.id),
    ...Object.keys(fromPolicy),
    ...Object.keys(fromMemory),
  ])].sort();

  const rows: InstructionListRow[] = [];
  for (const id of ids) {
    const b = builtins[id]?.instructions;
    const p = fromPolicy[id];
    const m = fromMemory[id];
    const source: InstructionListRow["source"] = m ? "memory.toml" : p ? "policy" : "built-in";
    const enabled = m ? m.enabled : true;
    const user = m?.user ?? p?.user ?? b?.user;
    const project = m?.project ?? p?.project ?? b?.project ?? [];
    rows.push({ id, source, enabled, ...(user ? { user } : {}), project });
  }

  const effect: Effect[] = rows.map((r) => ({
    item: `instructions:${r.id}`, agent: r.id, scope: r.source, layer: "memory",
    before: "-", after: summarize(r), state: "unchanged",
  }));
  return {
    ...result("no_change", {
      effect, changedText: "Nothing.", effectNote: "No instruction entries registered.",
      unchanged: [note("instructions_listed", `${rows.length} instruction definition${rows.length === 1 ? "" : "s"}`)],
      next: [],
    }),
    instructions: rows,
  };
}

export async function memoryInstructionsAdd(
  id: string, opts: InstructionAddOptions, deps: MemorySyncDeps = {},
): Promise<Result> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const { repo, device } = ready;
  const env: Env = deps.env ?? process.env;

  const userDir = opts.userDir;
  const userFiles = opts.userFiles ?? [];
  const projectFiles = opts.projectFiles ?? [];
  if (userDir && userFiles.length === 0) {
    return refused("usage", {
      unchanged: "memory.toml was not changed. --user-dir requires at least one --user-file",
      needs: "Pass --user-file <file> along with --user-dir",
      next: `Run ${NAME} memory instructions add ${id} --user-dir ${JSON.stringify(userDir)} --user-file <file>`,
    });
  }
  if (!userDir && userFiles.length > 0) {
    return refused("usage", {
      unchanged: "memory.toml was not changed. --user-file requires --user-dir",
      needs: "Pass --user-dir <dir> along with --user-file",
      next: `Run ${NAME} memory instructions add ${id} --user-dir <dir> --user-file ${userFiles[0]}`,
    });
  }

  const raw: Record<string, unknown> = {};
  if (opts.disabled) raw.enabled = false;
  if (userDir) raw.user = { dir: userDir, files: userFiles };
  if (projectFiles.length) raw.project = projectFiles;

  let spec: InstructionSpec;
  try {
    spec = parseInstructionSpec(id, raw);
  } catch (e) {
    return refused("invalid_instruction_spec", {
      unchanged: `memory.toml was not changed. ${message(e)}`,
      needs: `Fix the instruction options for ${id}`,
      next: `Run ${NAME} memory instructions add --help`,
    });
  }

  const tomlPath = join(repo, "memory.toml");
  const beforeText = readFileSync(tomlPath, "utf8");
  const beforeCfg = parseMemoryConfig(beforeText);
  const prior = beforeCfg.instructions?.[id];
  const { text: nextText } = editMemoryInstructions(beforeText, id, spec);
  const nextCfg = parseMemoryConfig(nextText);
  const err = nextCfg.storeErrors.find((e) => e.id === `instructions.${id}`);
  if (err) {
    return refused("invalid_instruction_spec", {
      unchanged: `memory.toml was not changed. ${err.error}`,
      needs: `Fix the instruction options for ${id}`,
      next: `Run ${NAME} memory instructions add --help`,
    });
  }

  const clash = instructionConflicts(env, registeredInstructions({ ...(beforeCfg.instructions ?? {}), [id]: spec }, device.repo, env))
    .find((c) => c.id === `instructions.${id}`);
  if (clash) {
    return refused("invalid_instruction_spec", {
      unchanged: `memory.toml was not changed. ${clash.error}`,
      needs: `Extend the existing entry instead of adding ${id} on the same directory`,
      next: `Run ${NAME} memory instructions list`,
    });
  }

  const eff: Effect = {
    item: `instructions:${id}`, agent: id, scope: "memory.toml", layer: "memory",
    before: prior ? summarize(prior) : "absent", after: summarize(spec),
    state: opts.dryRun ? "planned" : "applied",
  };
  if (nextText === beforeText) {
    return result("no_change", {
      changedText: "Nothing.", effect: [{ ...eff, state: "unchanged" }],
      unchanged: [note("in_sync", `memory.toml already has [instructions.${id}] with those settings`)],
    });
  }
  if (opts.dryRun) {
    return result("planned", {
      plannedExit: 0, changedText: "Nothing. This is a dry run.", effect: [eff],
      unchanged: [note("dry_run", `${tomlPath}. --dry-run writes nothing`)],
      next: ["Run the same command without --dry-run."],
    });
  }

  const locked = await commitMemoryToml(repo, device.device, (current) => editMemoryInstructions(current, id, spec).text, `set instructions.${id} in memory.toml`);
  if (locked === "busy") return skippedResult("memory_sync_busy", "memory instructions add", lockHolderPid({ name: "memory.lock" }));

  const synced = await memorySync(deps);
  const changed: Change[] = [
    { operation: "write", item: `instructions:${id}`, summary: `Set [instructions.${id}] in memory.toml (${summarize(spec)})` },
    ...synced.changed,
  ];
  return result("applied", {
    changed, effect: [eff, ...synced.effect], unchanged: synced.unchanged, needsYou: synced.needsYou,
    next: synced.next,
  });
}

export async function memoryInstructionsRemove(
  id: string, opts: { dryRun?: boolean } = {}, deps: MemorySyncDeps = {},
): Promise<Result> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const { repo, device } = ready;

  const tomlPath = join(repo, "memory.toml");
  const beforeText = readFileSync(tomlPath, "utf8");
  const beforeCfg = parseMemoryConfig(beforeText);
  const prior = beforeCfg.instructions?.[id];
  const { text: nextText, existed } = editMemoryInstructions(beforeText, id, null);

  if (!existed) {
    const isBuiltin = id in builtinAgents(deps.env ?? process.env);
    return refused("unknown_instruction", {
      unchanged: `memory.toml has no [instructions.${id}] entry${isBuiltin ? ` (${id} is built in)` : ""}`,
      needs: isBuiltin ? `Use --disabled to turn off built-in ${id}` : `Check registered entries with ${NAME} memory instructions list`,
      next: isBuiltin ? `Run ${NAME} memory instructions add ${id} --disabled` : `Run ${NAME} memory instructions list`,
    });
  }

  parseMemoryConfig(nextText);
  const eff: Effect = {
    item: `instructions:${id}`, agent: id, scope: "memory.toml", layer: "memory",
    before: prior ? summarize(prior) : "present", after: "absent",
    state: opts.dryRun ? "planned" : "applied",
  };
  if (opts.dryRun) {
    return result("planned", {
      plannedExit: 0, changedText: "Nothing. This is a dry run.", effect: [eff],
      unchanged: [note("dry_run", `${tomlPath}. --dry-run writes nothing`)],
      next: ["Run the same command without --dry-run."],
    });
  }

  const locked = await commitMemoryToml(repo, device.device, (current) => editMemoryInstructions(current, id, null).text, `remove instructions.${id} from memory.toml`);
  if (locked === "busy") return skippedResult("memory_sync_busy", "memory instructions remove", lockHolderPid({ name: "memory.lock" }));

  const synced = await memorySync(deps);
  const changed: Change[] = [
    { operation: "remove", item: `instructions:${id}`, summary: `Removed [instructions.${id}] from memory.toml` },
    ...synced.changed,
  ];
  return result("applied", {
    changed, effect: [eff, ...synced.effect], unchanged: synced.unchanged, needsYou: synced.needsYou,
    next: synced.next,
  });
}
