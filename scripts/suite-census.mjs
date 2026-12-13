#!/usr/bin/env node
// Measures one full test-suite run: wall time, CPU time, git process launches, and per-file
// durations. Run it before and after a change; it appends each run to census.jsonl so a series of
// runs stays comparable.
//
//   node scripts/suite-census.mjs [--count] [--label <name>] [--workers <n>] [--keep]
//
// --count puts a logging `git` shim first on PATH. One extra shell process per launch inflates
// wall time, so time your runs without it and count spawns with it.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};

const root = resolve(import.meta.dirname, "..");
const count = flag("--count");
const label = opt("--label") ?? (count ? "count" : "time");
const workers = opt("--workers");
const keep = flag("--keep");

const scratch = mkdtempSync(join(tmpdir(), "enplace-census-"));
const reportPath = join(scratch, "report.json");
const timePath = join(scratch, "time.txt");
const gitLog = join(scratch, "git.log");

let pathPrefix = "";
if (count) {
  const shimDir = join(scratch, "bin");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  spawnSync("mkdir", ["-p", shimDir]);
  // Log the subcommand and the long options before it, skipping the value that -c and -C put first.
  const lines = [
    "#!/bin/sh",
    "sub=''",
    "opts=''",
    "prev=''",
    'for a in "$@"; do',
    "  if [ \"$prev\" = '-c' ] || [ \"$prev\" = '-C' ]; then prev=''; continue; fi",
    '  case "$a" in',
    "    -*) prev=\"$a\"",
    '        case "$a" in --*) opts="$opts $a";; esac',
    "        continue;;",
    "  esac",
    '  if [ -z "$sub" ]; then sub="$a"; fi',
    "done",
    "printf '%s%s\\n' \"$sub\" \"$opts\" >> '" + gitLog + "'",
    "exec '" + realGit + "' \"$@\"",
    "",
  ];
  writeFileSync(join(shimDir, "git"), lines.join("\n"));
  chmodSync(join(shimDir, "git"), 0o755);
  writeFileSync(gitLog, "");
  pathPrefix = `${shimDir}:`;
}

const vitest = join(root, "node_modules/.bin/vitest");
const passthrough = argv.includes("--") ? argv.slice(argv.indexOf("--") + 1) : [];
const args = [vitest, "run", "--reporter=json", `--outputFile=${reportPath}`, ...passthrough];
if (workers) args.push(`--maxWorkers=${workers}`);
const shell = [`cd ${JSON.stringify(root)}`, `exec ${args.map((a) => JSON.stringify(a)).join(" ")}`].join(" && ");

const started = Date.now();
const run = spawnSync("/usr/bin/time", ["-l", "-o", timePath, "/bin/sh", "-c", shell], {
  env: { ...process.env, PATH: pathPrefix + process.env.PATH },
  encoding: "utf8",
  maxBuffer: 1 << 28,
});
const wallSeconds = (Date.now() - started) / 1000;

if (run.status === null) {
  console.error(run.error?.message ?? "run failed to start");
  process.exit(1);
}

// /usr/bin/time -l: "  <real> real  <user> user  <sys> sys"
const timeText = existsSync(timePath) ? readFileSync(timePath, "utf8") : "";
const m = /([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/.exec(timeText);
const rss = /(\d+)\s+maximum resident set size/.exec(timeText);

let report;
try {
  report = JSON.parse(readFileSync(reportPath, "utf8"));
} catch (err) {
  console.error(`no vitest report at ${reportPath}: ${err.message}`);
  console.error(run.stdout.slice(-4000));
  process.exit(1);
}

const files = (report.testResults ?? [])
  .map((f) => ({
    file: f.name.replace(root + "/", ""),
    duration: ((f.endTime ?? 0) - (f.startTime ?? 0)) / 1000,
    tests: (f.assertionResults ?? []).length,
    failed: (f.assertionResults ?? []).filter((a) => a.status === "failed").length,
  }))
  .sort((a, b) => b.duration - a.duration);

let gitLaunches = 0;
const gitByCmd = {};
if (count) {
  for (const line of readFileSync(gitLog, "utf8").split("\n")) {
    if (!line) continue;
    gitLaunches++;
    gitByCmd[line] = (gitByCmd[line] ?? 0) + 1;
  }
}

const summary = {
  label,
  at: new Date().toISOString(),
  wallSeconds: Number(wallSeconds.toFixed(1)),
  realSeconds: m ? Number(m[1]) : null,
  cpuSeconds: m ? Number((Number(m[2]) + Number(m[3])).toFixed(1)) : null,
  maxRssMb: rss ? Math.round(Number(rss[1]) / 1e6) : null,
  counted: count,
  gitLaunches: count ? gitLaunches : null,
  tests: report.numTotalTests ?? null,
  passed: report.numPassedTests ?? null,
  failed: report.numFailedTests ?? null,
  files: files.length,
};

const top = Object.entries(gitByCmd)
  .sort((a, b) => b[1] - a[1])
  .slice(0, 8)
  .map(([k, v]) => `${k}=${v}`)
  .join(" ");

console.log(
  [
    `${summary.label}: ${summary.wallSeconds}s wall, ${summary.realSeconds}s whole, ${summary.cpuSeconds}s cpu, ${summary.maxRssMb}MB rss`,
    `tests ${summary.passed}/${summary.tests} passed, ${summary.failed} failed, ${summary.files} files`,
    count ? `git launches ${summary.gitLaunches} (${top})` : "git launches not counted",
    "slowest files:",
    ...files.slice(0, 12).map((f) => `  ${String(f.duration.toFixed(1)).padStart(6)}s  ${f.tests} tests  ${f.file}`),
  ].join("\n"),
);

appendFileSync(join(root, "census.jsonl"), JSON.stringify(summary) + "\n");
writeFileSync(join(scratch, "files.json"), JSON.stringify(files, null, 2));
if (!keep) rmSync(scratch, { recursive: true, force: true });
else console.log(`kept ${scratch}`);
