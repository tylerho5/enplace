// Opt-in runner for the TLA+ and Lean checks. `npm test` never starts java or lake; this does.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const TIER_PREFIX = ".verify-";
const SMOKE_MARKER = /^#@\s*smoke\s*$/m;
const SOURCE_REF = /\b(?:src|scripts)\/[\w./-]+\.(?:tsx?|mjs)/g;
const HEAP_MB = 4096;
const WORKERS = Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2)));
// The agent-formal-verify scripts this repo's models run under. They are GPL-3.0, so they are fetched, not vendored.
export const TOOLKIT = {
  repo: "michael-denyer/agent-formal-verify",
  pin: "441779befaf519dacbab33b97c76aa82d63218fd",
  dir: "skills/formal-verify",
};

const USAGE = `usage: npm run verify:formal -- <model>... | --changed | --all  [--full] [--mutations]
  --changed    models whose header names a file changed since the merge-base with origin/main, uncommitted changes included
  --all        every model
  --full       the whole TLC matrix instead of its smoke section
  --mutations  also run the mutation checks (needs a model name or --all)`;

const files = (root, dir, ext) => {
  try {
    return readdirSync(join(root, dir)).filter((f) => f.endsWith(ext)).sort();
  } catch {
    return [];
  }
};

// The header is the first block comment, where each model names the source files it follows.
export function headerSources(text, kind) {
  const end = kind === "tla" ? text.indexOf("*)") : text.indexOf("-/");
  const header = end < 0 ? text : text.slice(0, end);
  return [...new Set(header.match(SOURCE_REF) ?? [])];
}

export function discoverModels(root) {
  const models = [];
  for (const f of files(root, "tla", ".tla")) {
    const name = f.slice(0, -4);
    if (!existsSync(join(root, "tla", `${name}.matrix`))) continue;
    models.push({
      name,
      kind: "tla",
      dir: "tla",
      sources: headerSources(readFileSync(join(root, "tla", f), "utf8"), "tla"),
      own: ["tla", "matrix", "mutations"].map((e) => `tla/${name}.${e}`),
      mutations: existsSync(join(root, "tla", `${name}.mutations`)),
    });
  }
  for (const f of files(root, "lean/Model", ".lean")) {
    const name = f.slice(0, -5);
    models.push({
      name,
      kind: "lean",
      dir: "lean/Model",
      sources: headerSources(readFileSync(join(root, "lean/Model", f), "utf8"), "lean"),
      own: ["lean", "mutations", "statements"].map((e) => `lean/Model/${name}.${e}`),
      mutations: existsSync(join(root, "lean/Model", `${name}.mutations`)),
    });
  }
  return models;
}

export function selectChanged(models, changedFiles) {
  const changed = new Set(changedFiles);
  return models.filter((m) => [...m.sources, ...m.own].some((f) => changed.has(f)));
}

// Everything before the `#@ smoke` line is the full matrix, everything after it is the smoke tier.
export function matrixTier(text, tier) {
  const m = SMOKE_MARKER.exec(text);
  if (!m) {
    if (tier === "smoke") throw new Error("matrix has no `#@ smoke` section");
    return text;
  }
  return tier === "smoke" ? text.slice(m.index + m[0].length) : text.slice(0, m.index);
}

export function formatListing(models, toolkit) {
  const width = Math.max(...models.map((m) => m.name.length));
  const rows = models.map((m) => `  ${m.name.padEnd(width)}  ${m.kind.padEnd(4)}  ${m.mutations ? "mutations" : ""}`.trimEnd());
  return ["Models:", ...rows, "", `Toolkit: ${toolkit}`, "", USAGE].join("\n");
}

// SKILL_DIR overrides the pinned toolkit, for trying a newer agent-formal-verify before moving the pin.
export function toolkitDir(env) {
  if (env.SKILL_DIR) return env.SKILL_DIR;
  const cache = env.XDG_CACHE_HOME || join(os.homedir(), ".cache");
  return join(cache, "enplace-verify-formal", TOOLKIT.pin, TOOLKIT.dir);
}

const hasToolkit = (dir) => existsSync(join(dir, "scripts", "tlc-matrix.sh"));

function fetchToolkit(dir) {
  const root = resolve(dir, ...TOOLKIT.dir.split("/").map(() => ".."));
  const partial = `${root}.partial-${process.pid}`;
  mkdirSync(partial, { recursive: true });
  const url = `https://codeload.github.com/${TOOLKIT.repo}/tar.gz/${TOOLKIT.pin}`;
  process.stdout.write(`Fetching ${TOOLKIT.repo} at ${TOOLKIT.pin.slice(0, 12)}\n`);
  const r = spawnSync("bash", ["-c", 'curl -fsSL "$1" | tar -xz -C "$2" --strip-components=1', "_", url, posix(partial)], { stdio: "inherit" });
  if (r.status === 0 && hasToolkit(join(partial, TOOLKIT.dir))) {
    rmSync(root, { recursive: true, force: true });
    renameSync(partial, root);
    return true;
  }
  rmSync(partial, { recursive: true, force: true });
  return false;
}

// A Ctrl-C skips the `finally` that removes a tier copy, so each run clears what an earlier one left.
export function removeTierFiles(root) {
  for (const f of files(root, "tla", ".matrix")) if (f.startsWith(TIER_PREFIX)) rmSync(join(root, "tla", f), { force: true });
}

const posix = (p) => p.replaceAll("\\", "/");

function run(label, cmd, args, env) {
  const start = Date.now();
  process.stdout.write(`\n==> ${label}\n`);
  const r = spawnSync(cmd, args, { stdio: "inherit", env });
  const secs = ((Date.now() - start) / 1000).toFixed(1);
  const ok = r.status === 0;
  process.stdout.write(`<== ${label}: ${ok ? "ok" : `FAILED (${r.error?.message ?? `exit ${r.status}`})`} in ${secs}s\n`);
  return { label, ok, secs: Number(secs) };
}

function lowerPriority() {
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch (e) {
    process.stderr.write(`warning: could not lower priority: ${e.message}\n`);
  }
}

export function main(argv, env = process.env, root = resolve(fileURLToPath(import.meta.url), "../.."), platform = process.platform) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      changed: { type: "boolean" },
      all: { type: "boolean" },
      full: { type: "boolean" },
      mutations: { type: "boolean" },
    },
  });
  const models = discoverModels(root);
  const named = [...new Set(positionals)];
  const unknown = named.filter((n) => !models.some((m) => m.name === n));
  if (unknown.length) {
    process.stderr.write(`unknown model: ${unknown.join(", ")}\n\n${formatListing(models, toolkitDir(env))}\n`);
    return 2;
  }
  if (values.mutations && !named.length && !values.all) {
    process.stderr.write("--mutations needs a model name or --all\n");
    return 2;
  }
  if (!named.length && !values.all && !values.changed) {
    process.stdout.write(`${formatListing(models, toolkitDir(env))}\n`);
    return 0;
  }

  let selected;
  if (values.all) {
    selected = models;
  } else {
    const picked = new Set(named);
    if (values.changed) {
      // Diffing against the merge-base leaves out files that changed on main after this branch left it.
      const base = spawnSync("git", ["merge-base", "origin/main", "HEAD"], { cwd: root, encoding: "utf8" });
      if (base.status !== 0) {
        process.stderr.write(`git merge-base origin/main HEAD failed: ${base.stderr.trim()}\n`);
        return 2;
      }
      const diff = spawnSync("git", ["diff", base.stdout.trim(), "--name-only", "--no-renames"], { cwd: root, encoding: "utf8" });
      if (diff.status !== 0) {
        process.stderr.write(`git diff against the merge-base failed: ${diff.stderr.trim()}\n`);
        return 2;
      }
      for (const m of selectChanged(models, diff.stdout.split("\n").map((l) => l.trim()).filter(Boolean))) picked.add(m.name);
    }
    selected = models.filter((m) => picked.has(m.name));
  }
  if (!selected.length) {
    process.stdout.write("No model's source files changed against origin/main. Nothing to verify.\n");
    return 0;
  }

  const tier = values.full ? "full" : "smoke";
  process.stdout.write(`Verifying ${selected.map((m) => m.name).join(", ")} (${tier})
`);
  if (platform === "win32") {
    process.stderr.write(
      "verify:formal does not run on Windows yet: bash resolves to WSL here and in the toolkit's tlc.py. Run it on macOS, Linux or WSL.\n",
    );
    return 2;
  }
  const skillDir = toolkitDir(env);
  if (!hasToolkit(skillDir) && (env.SKILL_DIR || !fetchToolkit(skillDir))) {
    process.stderr.write(
      env.SKILL_DIR
        ? `SKILL_DIR=${skillDir} has no scripts/tlc-matrix.sh. Point it at an agent-formal-verify formal-verify folder, or unset it to use the pinned toolkit.\n`
        : `Could not fetch ${TOOLKIT.repo} at ${TOOLKIT.pin} into ${skillDir}. It needs bash, curl, tar and network access.\n`,
    );
    return 2;
  }

  removeTierFiles(root);
  lowerPriority();
  const scripts = posix(join(skillDir, "scripts"));
  const elan = join(os.homedir(), ".elan", "bin");
  const runEnv = {
    ...env,
    PATH: existsSync(elan) ? `${elan}${process.platform === "win32" ? ";" : ":"}${env.PATH ?? env.Path ?? ""}` : (env.PATH ?? env.Path),
    // ActiveProcessorCount caps TLC's `-workers auto`, and -Xmx caps its heap.
    JAVA_TOOL_OPTIONS: `-Xmx${HEAP_MB}m -XX:ActiveProcessorCount=${WORKERS}`,
  };
  const tmp = mkdtemp();
  const results = [];
  const tla = selected.filter((m) => m.kind === "tla");
  const lean = selected.filter((m) => m.kind === "lean");
  try {
    runEnv.TMPDIR = posix(tmp);
    if (tla.length) results.push(run("setup tla", "bash", [`${scripts}/setup.sh`, "tla"], runEnv));
    for (const m of tla) {
      const matrixPath = join(root, "tla", `${m.name}.matrix`);
      // The runner resolves `spec` lines beside the matrix file, so the tier copy goes in the same folder.
      const tierPath = join(root, "tla", `${TIER_PREFIX}${tier}-${m.name}.matrix`);
      writeFileSync(tierPath, matrixTier(readFileSync(matrixPath, "utf8"), tier));
      try {
        results.push(run(`${m.name} matrix (${tier})`, "bash", [`${scripts}/tlc-matrix.sh`, posix(tierPath)], runEnv));
      } finally {
        rmSync(tierPath, { force: true });
      }
      if (values.mutations && m.mutations) results.push(mutate(m, root, scripts, runEnv));
    }
    if (lean.length) {
      const leanDir = posix(join(root, "lean"));
      results.push(run("setup lean", "bash", [`${scripts}/setup.sh`, "lean", leanDir], runEnv));
      results.push(run("lean check", "bash", [`${scripts}/lean-check.sh`, leanDir], runEnv));
      for (const m of lean) if (values.mutations && m.mutations) results.push(mutate(m, root, scripts, runEnv));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  const total = results.reduce((s, r) => s + r.secs, 0).toFixed(1);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} steps passed in ${total}s (${tier})\n`);
  if (failed.length) {
    process.stdout.write(
      `Failed: ${failed.map((f) => f.label).join(", ")}\n` +
        "After a fix, run `npm test`, then rerun only the failing model: npm run verify:formal -- <model>\n",
    );
    return 1;
  }
  return 0;
}

const mutate = (m, root, scripts, env) =>
  run(`${m.name} mutations`, "python3", [`${scripts}/mutate.py`, posix(join(root, m.dir, `${m.name}.mutations`))], env);

const mkdtemp = () => mkdtempSync(join(os.tmpdir(), "verify-formal-"));

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
