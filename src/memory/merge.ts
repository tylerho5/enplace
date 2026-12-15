import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { failure, gitEnv, runGit } from "../git.js";
import { conflictPath } from "./copy.js";
import { splitClonePath } from "./layout.js";

// Compare two edit times at one-second resolution (matching git commit timestamps).
// Equal timestamps break ties deterministically by device name so both sides agree.
export function preferOurs(oursMs: number, theirsMs: number, oursDevice: string, theirsDevice: string): boolean {
  const a = Number.isFinite(oursMs) ? Math.floor(oursMs / 1000) : -Infinity;
  const b = Number.isFinite(theirsMs) ? Math.floor(theirsMs / 1000) : -Infinity;
  if (a !== b) return a > b;
  return oursDevice >= theirsDevice;
}

// Three-way line merge via git merge-file; returns ok: false on overlapping hunks or git errors.
export async function merge3(base: string, ours: string, theirs: string): Promise<{ ok: true; text: string } | { ok: false }> {
  const dir = mkdtempSync(join(tmpdir(), "enplace-merge3-"));
  const [fOurs, fBase, fTheirs] = [join(dir, "ours"), join(dir, "base"), join(dir, "theirs")];
  try {
    writeFileSync(fOurs, ours, "utf8");
    writeFileSync(fBase, base, "utf8");
    writeFileSync(fTheirs, theirs, "utf8");
    return await new Promise((resolve) => {
      execFile(
        "git",
        ["merge-file", "-p", "--quiet", fOurs, fBase, fTheirs],
        { cwd: dir, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: gitEnv() },
        (err, stdout) => resolve(err ? { ok: false } : { ok: true, text: stdout }),
      );
    });
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // temp cleanup failure is harmless
    }
  }
}

export interface ConflictInput {
  store: string;
  key: string;
  file: string;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  oursDevice: string;
  theirsDevice: string;
  oursTime: string;
  theirsTime: string;
}

export type Resolution = { kind: "merged"; text: string } | { kind: "fallback"; reason: string };

export interface FallbackDecision {
  kept: string | null;
  displaced: { content: string; device: string } | null;
}

// The one conflict policy: a side that deleted never saw the other side's edit, so a live edit always survives a delete.
export function decideFallback(input: ConflictInput): FallbackDecision {
  if (input.ours === null) return { kept: input.theirs, displaced: null };
  if (input.theirs === null) return { kept: input.ours, displaced: null };
  return preferOurs(Date.parse(input.oursTime), Date.parse(input.theirsTime), input.oursDevice, input.theirsDevice)
    ? { kept: input.ours, displaced: { content: input.theirs, device: input.theirsDevice } }
    : { kept: input.theirs, displaced: { content: input.ours, device: input.oursDevice } };
}

const DEFAULT_INDEX = "MEMORY.md";
const LIST_LINE = /^\s*[-*]\s/;
const LINK_TARGET = /\]\(([^)\s]*\.md)\)/;

const targetOf = (line: string): string | null => {
  const m = line.match(LINK_TARGET);
  return m ? basename(m[1]!) : null;
};

export function mergeIndex(ours: string, theirs: string, existing: Set<string>): string {
  const lines = (s: string) => s.replace(/\n+$/, "").split("\n");
  const seen = new Set(lines(ours));
  const seenTargets = new Set<string>();
  for (const line of lines(ours)) {
    const target = LIST_LINE.test(line) ? targetOf(line) : null;
    if (target) seenTargets.add(target);
  }
  const out: string[] = [];
  const add = (line: string) => {
    if (LIST_LINE.test(line)) {
      const target = targetOf(line);
      if (target && !existing.has(target)) return;
    }
    if (line.trim() === "" && (out.length === 0 || out[out.length - 1]!.trim() === "")) return;
    out.push(line);
  };
  for (const line of lines(ours)) add(line);
  for (const line of lines(theirs)) {
    if (line.trim() === "" || seen.has(line)) continue;
    seen.add(line);
    if (LIST_LINE.test(line)) {
      const target = targetOf(line);
      if (target && seenTargets.has(target)) continue;
    }
    add(line);
  }
  while (out.length && out[out.length - 1]!.trim() === "") out.pop();
  return out.length ? out.join("\n") + "\n" : "";
}

const at = (clone: string, rel: string) => join(clone, ...rel.split("/"));

async function git(clone: string, args: string[], configIdentity = false) {
  const r = await runGit(clone, args, { configIdentity });
  if (r.status !== 0) throw failure(args, r);
  return r;
}

function blob(clone: string, stage: number, path: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["cat-file", "blob", `:${stage}:${path}`],
      { cwd: clone, encoding: "buffer", windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: gitEnv() },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

export const isText = (b: Buffer | null) => b === null || (!b.includes(0) && Buffer.from(b.toString("utf8"), "utf8").equals(b));
const text = (b: Buffer | null) => (b === null ? null : b.toString("utf8"));

async function lastCommit(clone: string, side: string, path: string): Promise<{ device: string; time: string }> {
  const r = await git(clone, ["log", "-1", "--format=%an|%aI", side, "--", path]);
  const cut = r.stdout.lastIndexOf("|");
  return { device: r.stdout.slice(0, cut), time: r.stdout.slice(cut + 1) };
}

function split(path: string) {
  const { store, key, rel } = splitClonePath(path) ?? { store: path, key: "", rel: path };
  return { store, key, file: rel };
}

async function resolveIndex(clone: string, path: string): Promise<void> {
  const ours = text(await blob(clone, 2, path));
  const theirs = text(await blob(clone, 3, path));
  const dir = dirname(path);
  const listed = await git(clone, ["ls-files", "--", dir]);
  const existing = new Set(listed.stdout.split("\n").filter((p) => p && dirname(p) === dir).map((p) => basename(p)));
  mkdirSync(dirname(at(clone, path)), { recursive: true });
  writeFileSync(at(clone, path), mergeIndex(ours ?? "", theirs ?? "", existing));
  await git(clone, ["add", "--", path]);
}

const isFact = (path: string) => path.split("/").length >= 3 && !path.startsWith(".");

async function keepOurs(clone: string, path: string, ours: Buffer | null, theirs: Buffer | null, theirsSha: string): Promise<string> {
  if (ours === null) await git(clone, ["rm", "-q", "--force", "--", path]);
  else {
    writeFileSync(at(clone, path), ours);
    await git(clone, ["add", "--", path]);
  }
  let copy = `${path}.${theirsSha.slice(0, 12)}.theirs`;
  if (theirs !== null && isFact(path)) {
    const { device, time } = await lastCommit(clone, theirsSha, path);
    const { store, key, file } = split(path);
    copy = conflictPath(clone, store, key, file, device, new Date(time));
    mkdirSync(dirname(at(clone, copy)), { recursive: true });
  }
  if (theirs !== null) {
    writeFileSync(at(clone, copy), theirs);
    await git(clone, ["add", "--", copy]);
  }
  return copy;
}

export async function mergeFetched(
  clone: string,
  ref: string,
  resolve: (c: ConflictInput) => Promise<Resolution>,
  fallback: (c: ConflictInput) => string,
  indexes: Record<string, string | null> = {},
): Promise<{ commit: string; resolved: string[]; fellBack: string[] }> {
  const indexOf = (store: string) => (store in indexes ? indexes[store] : DEFAULT_INDEX);
  const isIndex = (p: string) => splitClonePath(p)?.rel === indexOf(p.split("/")[0]!);
  const head = async () => (await git(clone, ["rev-parse", "HEAD"])).stdout;
  const theirsSha = (await git(clone, ["rev-parse", `${ref}^{commit}`])).stdout;
  const empty = async () => ({ commit: await head(), resolved: [], fellBack: [] });

  if ((await runGit(clone, ["merge-base", "--is-ancestor", theirsSha, "HEAD"])).status === 0) return empty();
  if ((await runGit(clone, ["merge-base", "--is-ancestor", "HEAD", theirsSha])).status === 0) {
    await git(clone, ["merge", "--ff-only", "-q", theirsSha]);
    return empty();
  }

  const resolved: string[] = [];
  const fellBack: string[] = [];
  const merge = await runGit(clone, ["merge", "--no-ff", "--no-commit", "-q", "-X", "no-renames", theirsSha]);
  try {
    const unmerged = (await git(clone, ["diff", "--name-only", "--diff-filter=U", "-z"])).stdout
      .split("\0")
      .filter(Boolean);
    if (merge.status !== 0 && unmerged.length === 0) throw failure(["merge"], merge);

    const facts: { path: string; sides: [Buffer | null, Buffer | null, Buffer | null] }[] = [];
    for (const path of unmerged.filter((p) => !(isIndex(p) && isFact(p)))) {
      const [base = null, ours = null, theirs = null] = await Promise.all([1, 2, 3].map((stage) => blob(clone, stage, path)));
      if (isFact(path) && [base, ours, theirs].every(isText)) facts.push({ path, sides: [base, ours, theirs] });
      else fellBack.push(await keepOurs(clone, path, ours, theirs, theirsSha));
    }
    for (const { path, sides } of facts) {
      // A modify/delete conflict means the deleting side never saw the edit, so the edit stays and no resolver runs.
      if (sides[1] === null || sides[2] === null) {
        const live = sides[1] ?? sides[2];
        if (live === null) await git(clone, ["rm", "-q", "--force", "--", path]);
        else {
          mkdirSync(dirname(at(clone, path)), { recursive: true });
          writeFileSync(at(clone, path), live);
          await git(clone, ["add", "--", path]);
        }
        resolved.push(path);
        continue;
      }
      const [ours, theirs] = await Promise.all([lastCommit(clone, "HEAD", path), lastCommit(clone, theirsSha, path)]);
      const input: ConflictInput = {
        ...split(path),
        base: text(sides[0]),
        ours: text(sides[1]),
        theirs: text(sides[2]),
        oursDevice: ours.device,
        theirsDevice: theirs.device,
        oursTime: ours.time,
        theirsTime: theirs.time,
      };
      const res = await resolve(input);
      if (res.kind === "merged") {
        writeFileSync(at(clone, path), res.text);
        await git(clone, ["add", "--", path]);
      } else {
        const copy = fallback(input);
        if (copy) fellBack.push(copy);
        await git(clone, ["add", "-A"]);
        continue;
      }
      resolved.push(path);
    }
    for (const path of unmerged.filter((p) => isIndex(p) && isFact(p))) {
      await resolveIndex(clone, path);
      resolved.push(path);
    }

    await git(clone, ["add", "-A"]);
    await git(clone, ["commit", "-q", "--no-verify", "-m", `enplace: memory merge from ${ref}`], true);
    return { commit: await head(), resolved, fellBack };
  } catch (err) {
    await runGit(clone, ["merge", "--abort"]).catch(() => undefined);
    throw err;
  }
}
