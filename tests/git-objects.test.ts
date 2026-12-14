import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitObjects } from "../src/git.js";
import { droppedFollows } from "../src/sources/catalog.js";
import { git, initRepo, tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_TRACE2_EVENT"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  delete process.env.GIT_TRACE2_EVENT;
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// The git commands a traced run started, by subcommand.
function started(trace: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!existsSync(trace)) return out;
  for (const line of readFileSync(trace, "utf8").split("\n")) {
    if (!line.includes('"event":"start"')) continue;
    const argv = (JSON.parse(line) as { argv: string[] }).argv.slice(1).filter((a) => !a.startsWith("-"));
    out.set(argv[0] ?? "", (out.get(argv[0] ?? "") ?? 0) + 1);
  }
  return out;
}

const settle = () => new Promise((r) => setTimeout(r, 100));

function commitFiles(repo: string, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, dirnameOf(path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

const dirnameOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

it("reads N files at a ref with one git process, and a missing path as null", async () => {
  const repo = initRepo();
  const files = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`dir/f${n}.txt`, `body ${n}\n`]));
  commitFiles(repo, files, "files");

  const objects = gitObjects(repo);
  const trace = join(tempDir(), "trace.json");
  process.env.GIT_TRACE2_EVENT = trace;
  const texts = await Promise.all(Object.keys(files).map((p) => objects.read(`HEAD:${p}`)));
  const missing = await objects.read("HEAD:dir/nope.txt");
  const past = await objects.read(`HEAD~1:dir/f1.txt`);
  const tree = await objects.read("HEAD:dir");
  objects.close();
  await settle();
  delete process.env.GIT_TRACE2_EVENT;

  expect(texts).toEqual(Object.values(files).map((t) => t.trim()));
  expect(missing).toBeNull();
  expect(past).toBeNull();
  expect(tree).toBeNull();
  const counts = started(trace);
  console.log(`git processes: ${JSON.stringify(Object.fromEntries(counts))}`);
  expect(counts.get("cat-file")).toBe(1);
});

it("starts no process when nothing is read", async () => {
  const repo = initRepo();
  const trace = join(tempDir(), "trace.json");
  process.env.GIT_TRACE2_EVENT = trace;
  gitObjects(repo).close();
  await settle();
  delete process.env.GIT_TRACE2_EVENT;
  expect([...started(trace).keys()]).toEqual([]);
});

const source = (extra: string) => `[sources.matt]\nrepo = "https://example.com/m.git"\npin = "${"a".repeat(40)}"\n${extra}`;

it("reads every commit's policy in droppedFollows with one git process", async () => {
  const repo = initRepo();
  const since = commitFiles(repo, { "enplace.toml": source("follow = true\n") }, "add source");
  for (const n of [1, 2, 3]) commitFiles(repo, { "enplace.toml": source(`exclude = ["x${n}"]\n`) }, `drop follow ${n}`);

  const trace = join(tempDir(), "trace.json");
  process.env.GIT_TRACE2_EVENT = trace;
  const needs = await droppedFollows(repo, since);
  await settle();
  delete process.env.GIT_TRACE2_EVENT;

  // Only the first commit in the range moves the source from following to not following.
  expect(needs.map((n) => n.reason_code)).toEqual(["source_follow_dropped"]);
  const counts = started(trace);
  console.log(`git processes: ${JSON.stringify(Object.fromEntries(counts))}`);
  expect(counts.get("show") ?? 0).toBe(0);
  expect(counts.get("cat-file")).toBe(1);
});
