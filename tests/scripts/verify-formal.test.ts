import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { git, initRepo, tempDir } from "../helpers/git.js";

const posix = (p: string) => p.replaceAll("\\", "/");
const script = pathToFileURL(resolve("scripts/verify-formal.mjs")).href;
const vf = await import(script);

const tla = (src: string) => `---- MODULE M ----\n(* Sources followed:\n     ${src}\n*)\nVARIABLES x\n(* src/unrelated.ts *)\n`;
const lean = (src: string) => `/-!\nSources: ${src}\n-/\nnamespace M\nend M\n`;

function fixture(): string {
  const root = tempDir();
  mkdirSync(join(root, "tla"));
  mkdirSync(join(root, "lean/Model"), { recursive: true });
  writeFileSync(join(root, "tla/Alpha.tla"), tla("src/sync.ts:10-20 src/repo.ts:3"));
  writeFileSync(join(root, "tla/Alpha.matrix"), "spec Alpha.tla\n");
  writeFileSync(join(root, "tla/Alpha.mutations"), "");
  writeFileSync(join(root, "tla/Orphan.tla"), tla("src/sync.ts"));
  writeFileSync(join(root, "lean/Model/Beta.lean"), lean("`src/output.ts:1`"));
  writeFileSync(join(root, "lean/Model/Beta.statements"), "");
  return root;
}

describe("model discovery", () => {
  test("reads the source files a header names and stops at the end of the header", () => {
    const root = fixture();
    const models = vf.discoverModels(root);
    expect(models.map((m: { name: string }) => m.name)).toEqual(["Alpha", "Beta"]);
    expect(models[0].sources).toEqual(["src/sync.ts", "src/repo.ts"]);
    expect(models[1].sources).toEqual(["src/output.ts"]);
  });
});

describe("--changed selection", () => {
  test("picks a model whose header names a changed file", () => {
    const models = vf.discoverModels(fixture());
    expect(vf.selectChanged(models, ["src/output.ts"]).map((m: { name: string }) => m.name)).toEqual(["Beta"]);
  });

  test("picks a model when its own matrix changes", () => {
    const models = vf.discoverModels(fixture());
    expect(vf.selectChanged(models, ["tla/Alpha.matrix"]).map((m: { name: string }) => m.name)).toEqual(["Alpha"]);
  });

  test("picks nothing when no listed file changed", () => {
    const models = vf.discoverModels(fixture());
    expect(vf.selectChanged(models, ["src/cli.ts", "README.md"])).toEqual([]);
  });
});

describe("matrix tiers", () => {
  const text = "spec A.tla\nrun big | N=3\n#@ smoke\nspec A.tla\nrun small | N=1\n";

  test("the full tier is the part above the marker and smoke is the part below", () => {
    expect(vf.matrixTier(text, "full")).toBe("spec A.tla\nrun big | N=3\n");
    expect(vf.matrixTier(text, "smoke")).toBe("\nspec A.tla\nrun small | N=1\n");
  });

  test("a matrix with no smoke section fails the smoke tier", () => {
    expect(() => vf.matrixTier("spec A.tla\n", "smoke")).toThrow("smoke");
  });
});

describe("the shipped matrices", () => {
  const blocksOf = (tier: string) =>
    tier
      .split(/^spec /m)
      .slice(1)
      .map((b) => ({
        spec: b.split("\n")[0],
        checks: [...b.matchAll(/^check .*$/gm)].map((m) => m[0]),
        runs: [...b.matchAll(/^run .*$/gm)].map((m) => m[0]),
        reaches: [...b.matchAll(/^reach \S+ \| (.+)$/gm)].map((m) => ({ line: m[0], target: m[1]! })),
      }));

  function tasks(text: string) {
    return blocksOf(text).flatMap(({ spec, checks, runs, reaches }) => {
      const witnesses = reaches.map(({ line, target }) => {
        const run = runs.find((r) => r.split("|")[0]!.slice(4).includes(target));
        expect(run, line).toBeDefined();
        return [line, run].join("\n");
      });
      return [...runs, ...witnesses].map((task) => [spec, ...checks, task].join("\n"));
    });
  }

  const names = readdirSync("tla").filter((name) => !name.startsWith(".") && name.endsWith(".matrix"));
  test.each(names)("%s keeps each run and witness with its checks", (name) => {
    const full = vf.matrixTier(readFileSync(join("tla", name), "utf8"), "full");
    const shards: string[] = vf.matrixShards(full, 4);
    expect(shards).toHaveLength(4);
    expect(shards.flatMap(tasks).sort()).toEqual(tasks(full).sort());
  });

  test("a witness follows the first matching substring in its own spec", () => {
    const text = "spec A.tla\nrun one | N=1\nspec B.tla\nreach Seen | one\nrun first-one | N=2\nrun one | N=3\n";
    const shards: string[] = vf.matrixShards(text, 3);
    const witness = shards.find((s) => s.includes("reach Seen"))!;
    expect(witness).toContain("run first-one | N=2");
    expect(witness).not.toContain("run one |");
  });

  test("unresolved witnesses and invalid directives reach the toolkit unchanged", () => {
    for (const line of ["reach Seen | missing", "bogus"]) {
      const text = `spec A.tla\n${line}\nrun one | N=1\nrun two | N=2\n`;
      expect(vf.matrixShards(text, 2)).toEqual([text]);
    }
  });

  test("each smoke block repeats the spec and checks of its full block and runs one of that block's runs", () => {
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const text = readFileSync(join("tla", name), "utf8");
      expect(vf.matrixTier(text, "full")).not.toContain("#@");
      const full = blocksOf(vf.matrixTier(text, "full"));
      const smoke = blocksOf(vf.matrixTier(text, "smoke"));
      expect(smoke.length, name).toBe(full.length);
      smoke.forEach((block, k) => {
        const label = `${name} block ${k + 1}`;
        const fullBlock = full[k]!;
        expect(block.spec, label).toBe(fullBlock.spec);
        expect(block.checks, label).toEqual(fullBlock.checks);
        expect(block.runs.length, label).toBe(1);
        const smokeRun = block.runs[0]!;
        expect(fullBlock.runs, label).toContain(smokeRun);
        const smokeRunName = /^run (\S+) \|/.exec(smokeRun)?.[1];
        for (const { target } of block.reaches) expect(target, label).toBe(smokeRunName);
      });
    }
  });
});

describe("verification budget", () => {
  test.each([
    [10, 8, 2],
    [10, 16, 4],
    [2, 64, 2],
    [1, 2, 1],
  ])("%i cores and %i GiB allow %i concurrent jobs", (cores, gib, jobs) => {
    const budget = vf.budget(cores, gib * 1024 ** 3);
    expect(budget.jobs).toBe(jobs);
    expect(budget.processors).toBeGreaterThan(0);
    expect(budget.jobs * budget.processors).toBeLessThanOrEqual(cores);
  });
});

describe("command line", () => {
  let out: string;
  let err: string;
  beforeEach(() => {
    out = "";
    err = "";
    vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
  });
  afterEach(() => vi.restoreAllMocks());

  test("no model and no --all lists the models and the toolkit folder without fetching it", async () => {
    const cache = tempDir();
    expect(await vf.main([], { XDG_CACHE_HOME: cache }, fixture())).toBe(0);
    expect(out).toContain("Alpha");
    expect(out).toContain("Beta");
    expect(out).toContain("--changed");
    expect(out).toContain(join(cache, "enplace-verify-formal", vf.TOOLKIT.pin));
    expect(readdirSync(cache)).toEqual([]);
  });

  test("an unknown model is refused with the list", async () => {
    expect(await vf.main(["Nope"], {}, fixture())).toBe(2);
    expect(err).toContain("unknown model: Nope");
    expect(err).toContain("Alpha");
  });

  test("--mutations alone is refused", async () => {
    expect(await vf.main(["--mutations"], {}, fixture())).toBe(2);
    expect(err).toContain("--mutations needs a model name or --all");
  });

  test("a SKILL_DIR override without the toolkit scripts is refused before anything runs", async () => {
    expect(await vf.main(["Alpha"], { SKILL_DIR: tempDir() }, fixture(), "linux")).toBe(2);
    expect(out).toContain("Verifying Alpha (smoke)");
    expect(out).not.toContain("Fetching");
    expect(err).toContain("has no scripts/tlc-matrix.sh");
  });

  test("--full is reported in the tier", async () => {
    await vf.main(["Alpha", "--full"], { SKILL_DIR: tempDir() }, fixture(), "linux");
    expect(out).toContain("Verifying Alpha (full)");
  });

  test("--changed verifies only the models whose header names a file changed against origin/main", async () => {
    const root = initRepo();
    mkdirSync(join(root, "tla"));
    writeFileSync(join(root, "tla/Alpha.tla"), tla("src/sync.ts"));
    writeFileSync(join(root, "tla/Alpha.matrix"), "spec Alpha.tla\n");
    writeFileSync(join(root, "tla/Gamma.tla"), tla("src/repo.ts"));
    writeFileSync(join(root, "tla/Gamma.matrix"), "spec Gamma.tla\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "models");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/repo.ts"), "export {};\n");
    git(root, "add", ".");

    expect(await vf.main(["--changed"], { SKILL_DIR: tempDir() }, root, "linux")).toBe(2);
    expect(out).toContain("Verifying Gamma (smoke)");
    expect(out).not.toContain("Alpha");
  });

  test("--changed leaves out files that changed on main after the branch point", async () => {
    const root = initRepo();
    mkdirSync(join(root, "tla"));
    writeFileSync(join(root, "tla/Alpha.tla"), tla("src/sync.ts"));
    writeFileSync(join(root, "tla/Alpha.matrix"), "spec Alpha.tla\n");
    writeFileSync(join(root, "tla/Gamma.tla"), tla("src/repo.ts"));
    writeFileSync(join(root, "tla/Gamma.matrix"), "spec Gamma.tla\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "models");
    git(root, "checkout", "-q", "-b", "advance");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/sync.ts"), "export const sync = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "main moves on");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(root, "checkout", "-q", "main");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/repo.ts"), "export {};\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "branch work");

    expect(await vf.main(["--changed"], { SKILL_DIR: tempDir() }, root, "linux")).toBe(2);
    expect(out).toContain("Verifying Gamma (smoke)");
    expect(out).not.toContain("Alpha");
  });

  test("on Windows a run that would start TLC or Lean stops at once without spawning anything", async () => {
    const root = fixture();
    const skill = tempDir();
    mkdirSync(join(skill, "scripts"));
    for (const f of ["setup.sh", "tlc-matrix.sh"]) writeFileSync(join(skill, "scripts", f), `#!/bin/sh\ntouch "${posix(join(skill, "ran"))}"\n`);
    expect(await vf.main(["Alpha"], { SKILL_DIR: skill }, root, "win32")).toBe(2);
    expect(err).toContain("does not run on Windows");
    expect(existsSync(join(skill, "ran"))).toBe(false);
    expect(readdirSync(join(root, "tla")).filter((f) => f.startsWith("."))).toEqual([]);
  });

  test("on Windows listing the models and argument errors still work", async () => {
    const root = fixture();
    expect(await vf.main([], {}, root, "win32")).toBe(0);
    expect(out).toContain("Alpha");
    expect(await vf.main(["Nope"], {}, root, "win32")).toBe(2);
    expect(err).toContain("unknown model: Nope");
    expect(err).not.toContain("Windows");
  });

  test.skipIf(process.platform === "win32")("a failed matrix still drains the queue and removes every shard and workspace", async () => {
    const root = fixture();
    const scripts = join(root, "scripts");
    mkdirSync(scripts);
    writeFileSync(join(root, "tla/Alpha.matrix"), "spec Alpha.tla\nrun first | N=1\nrun second | N=2\n");
    writeFileSync(join(scripts, "setup.sh"), 'echo "$TMPDIR" >> "$SKILL_DIR/dirs"\n');
    writeFileSync(join(scripts, "tlc-matrix.sh"), [
      'echo "$TMPDIR" >> "$SKILL_DIR/dirs"',
      'cat "$1"',
      'if grep -q first "$1"; then echo failure >&2; exit 1; fi',
    ].join("\n"));
    expect(await vf.main(["Alpha", "--full"], { ...process.env, SKILL_DIR: root }, root)).toBe(1);
    expect(out).toContain("run first");
    expect(out).toContain("run second");
    expect(err).toContain("failure");
    const dirs = readFileSync(join(root, "dirs"), "utf8").trim().split("\n");
    expect(new Set(dirs).size).toBe(dirs.length);
    expect(dirs.every((dir) => !existsSync(dir))).toBe(true);
    expect(readdirSync(join(root, "tla")).filter((f) => f.startsWith(".verify-"))).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("Lean mutations see the completed build and cannot write to each other's projects", async () => {
    const root = fixture();
    const scripts = join(root, "scripts");
    mkdirSync(scripts);
    symlinkSync(tempDir(), join(root, "tmp"));
    vi.spyOn(os, "tmpdir").mockReturnValue(join(root, "tmp"));
    for (const file of ["setup.sh", "tlc-matrix.sh"]) writeFileSync(join(scripts, file), "");
    writeFileSync(join(scripts, "lean-check.sh"), 'mkdir "$1/.lake" && touch "$1/.lake/checked"');
    writeFileSync(join(root, "lean/Model/Gamma.lean"), lean("src/example.ts"));
    for (const name of ["Beta", "Gamma"]) writeFileSync(join(root, `lean/Model/${name}.mutations`), name);
    writeFileSync(join(scripts, "python3"), [
      "#!/bin/sh",
      'cd "$(dirname "$2")/../.lake" || exit 2',
      'test -f checked && mkdir private || exit 2',
      'echo "checked $(cat "$2")"',
      'echo "$(cd .. && pwd -P)/Model/$(cat "$2").lean"',
      'if grep -q Beta "$2"; then echo "UNCOVERED Beta.example"; exit 1; fi',
    ].join("\n"), { mode: 0o755 });
    const env = { ...process.env, SKILL_DIR: root, PATH: `${scripts}:${process.env.PATH}` };
    expect(await vf.main(["Beta", "Gamma", "--mutations"], env, root)).toBe(1);
    expect(out).toContain("checked Beta");
    expect(out).toContain("checked Gamma");
    expect(out).toContain(join(root, "lean/Model/Beta.lean"));
    expect(out).toContain("UNCOVERED Beta.example");
    expect(out).toContain("3/4 steps passed");
    expect(readdirSync(join(root, "lean/.lake"))).toEqual(["checked"]);
  });

  test("a run clears tier copies an interrupted run left in tla/", () => {
    const root = fixture();
    writeFileSync(join(root, "tla/.verify-smoke-Alpha.matrix"), "spec Alpha.tla\n");
    writeFileSync(join(root, "tla/.verify-full-Alpha.matrix"), "spec Alpha.tla\n");
    writeFileSync(join(root, "tla/.verify-full-Alpha-2.matrix"), "spec Alpha.tla\n");
    vf.removeTierFiles(root);
    expect(readdirSync(join(root, "tla")).sort()).toEqual(["Alpha.matrix", "Alpha.mutations", "Alpha.tla", "Orphan.tla"]);
  });

  test("--changed with no matching change does nothing and succeeds", async () => {
    const root = initRepo();
    mkdirSync(join(root, "tla"));
    writeFileSync(join(root, "tla/Alpha.tla"), tla("src/sync.ts"));
    writeFileSync(join(root, "tla/Alpha.matrix"), "spec Alpha.tla\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "models");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");

    expect(await vf.main(["--changed"], {}, root)).toBe(0);
    expect(out).toContain("Nothing to verify");
  });
});
