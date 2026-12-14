import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli.js";
import { pinTree } from "../../src/sources/cache.js";
import { BASE_POLICY, setupCli, writeRemote, type Fixture } from "../helpers/cli-fixture.js";
import { git, tempDir } from "../helpers/git.js";
import { makeUpstream, type Upstream } from "../helpers/upstream.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;

afterEach(() => fx?.restore());

const FILES = { "skills/cat/grilling/SKILL.md": "---\nname: grilling\n---\nask\n", "README.md": "readme\n" };
const pinOf = (sha: string) => new RegExp(`pin\\s*=\\s*"${sha}"`);
const OFF = /\[sources\.matt\]\n(?:[^\n]*\n)*?agents\s*= \[\]$/m;
const link = () => join(fx.home, ".claude", "skills", "grilling");
const sh = (...argv: string[]) => run(argv, fx.deps);
const json = async (...argv: string[]) => {
  const r = await sh(...argv, "--json");
  return { code: r.code, out: JSON.parse(r.stdout) as Record<string, any> };
};

async function added(): Promise<Upstream> {
  const up = makeUpstream(FILES);
  fx = setupCli(BASE_POLICY);
  expect((await sh("source", "add", "matt", up.url, "--yes")).code).toBe(0);
  return up;
}

describe("source commands", { timeout: 30_000 }, () => {
  it("add plans, then applies with --yes", async () => {
    const up = makeUpstream(FILES);
    fx = setupCli(BASE_POLICY);
    const before = fx.policy();
    const planned = await sh("source", "add", "matt", up.url);
    expect(planned.code).toBe(2);
    expect(fx.policy()).toBe(before);
    expect(existsSync(link())).toBe(false);

    expect((await sh("source", "add", "matt", up.url, "--yes")).code).toBe(0);
    const remote = fx.remotePolicy();
    expect(remote).toContain("[sources.matt]");
    expect(remote).toMatch(pinOf(up.head()));
    expect(existsSync(link())).toBe(true);
  });

  it("add refuses a credential URL", async () => {
    fx = setupCli(BASE_POLICY);
    const r = await sh("source", "add", "matt", "https://tok@github.com/o/r", "--json", "--yes");
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("url_has_credentials");
    expect(r.stdout).not.toContain("tok@");
    expect(fx.policy()).toBe(BASE_POLICY);
  });

  it.each([
    ["a bare query", "https://h.example/x.git?glpat-abcdefghij1234567890", "glpat-abcdefghij1234567890"],
    ["a query parameter", "https://h.example/x.git?code=abc123", "abc123"],
    ["a fragment", "https://h.example/x.git#abc123", "abc123"],
  ])("add refusal does not print the credential in %s", async (_label, url, secret) => {
    fx = setupCli(BASE_POLICY);
    const r = await sh("source", "add", "matt", url, "--json", "--yes");
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("url_has_credentials");
    expect(r.stdout + r.stderr).not.toContain(secret);
    expect(fx.policy()).toBe(BASE_POLICY);
  });

  it("off and on", async () => {
    await added();
    expect((await sh("source", "off", "matt", "--yes")).code).toBe(0);
    expect(existsSync(link())).toBe(false);
    expect(fx.policy()).toMatch(OFF);
    const log = await json("log");
    expect(log.out.events.some((e: { subject?: string }) => e.subject?.includes("source:matt"))).toBe(true);

    expect((await sh("source", "on", "matt", "--yes")).code).toBe(0);
    expect(existsSync(link())).toBe(true);
    expect(fx.policy()).not.toMatch(OFF);

    const again = await json("source", "on", "matt");
    expect(again.code).toBe(0);
    expect(again.out.status).toBe("no_change");
  });

  it("on clears an agent exclusion captured from an in-agent switch-off", async () => {
    await added();
    writeRemote(fx, "enplace.toml", fx.policy().replace("[sources.matt]\n", '[sources.matt]\nagents = { except = ["claude"] }\n'));
    expect((await sh("sync", "--yes")).code).toBe(0);
    expect(existsSync(link())).toBe(false);

    const on = await json("source", "on", "matt", "--yes");
    expect(on.code).toBe(0);
    expect(on.out.status).not.toBe("no_change");
    expect(fx.policy()).not.toContain("except");
    expect(existsSync(link())).toBe(true);
  });

  it("mode switches one agent to native and leaves the others", async () => {
    const up = makeUpstream({ ...FILES, ".claude-plugin/plugin.json": JSON.stringify({ name: "matt" }) });
    fx = setupCli(BASE_POLICY);
    expect((await sh("source", "add", "matt", up.url, "--yes")).code).toBe(0);
    const args = ["source", "mode", "matt", "--mode", "codex=native", "--native", "codex=matt@upstream", "--adopt", "--yes"];
    const r = await json(...args);
    expect(r.code).toBe(0);
    expect(r.out.effect).toContainEqual(expect.objectContaining({ item: "source:matt", agent: "codex", layer: "source", before: "flat", after: "native" }));
    const remote = fx.remotePolicy();
    expect(remote).toMatch(/modes\s*=\s*\{ claude = "flat", codex = "native", pi = "flat" \}/);
    expect(remote).toMatch(/native\s*=\s*\{ codex = "matt@upstream" \}/);
    expect(remote).toMatch(/adopt\s*=\s*true/);
    expect((await json(...args)).out.status).toBe("no_change");
  });

  it("mode refuses native for a tree with no plugin manifest", async () => {
    await added();
    const before = fx.policy();
    const r = await json("source", "mode", "matt", "--mode", "codex=native", "--yes");
    expect(r.code).toBe(2);
    expect(r.out.reason_code ?? JSON.stringify(r.out)).toContain("native_unsupported");
    expect(fx.policy()).toBe(before);
  });

  it("update moves the pin and prunes the old tree", async () => {
    const up = await added();
    const old = up.head();
    const next = up.commit({ "skills/cat/grilling/SKILL.md": "---\nname: grilling\n---\nnew\n" });
    expect((await sh("source", "update", "matt", "--yes")).code).toBe(0);
    expect(fx.policy()).toMatch(pinOf(next));
    expect(realpathSync(link())).toContain(join("pins", next));
    expect(existsSync(pinTree("matt", old))).toBe(false);

    expect((await sh("source", "update", "matt", "--to", old, "--yes")).code).toBe(0);
    expect(fx.policy()).toMatch(pinOf(old));
    expect(realpathSync(link())).toContain(join("pins", old));
  });

  it.each<[string, string[], (h: { old: string; next: string }) => string[], "old" | "next", boolean]>([
    ["add --follow, then a plain update, keeps following", ["--follow"], () => [], "next", true],
    ["update --follow moves to the head and follows", [], () => ["--follow"], "next", true],
    ["update --no-follow stops following and keeps the pin", ["--follow"], () => ["--no-follow"], "old", false],
    ["update --to pins a commit and stops following", ["--follow"], (h) => ["--to", h.old], "old", false],
  ])("%s", async (_n, addFlags, updateFlags, want, follows) => {
    const up = makeUpstream(FILES);
    fx = setupCli(BASE_POLICY);
    expect((await sh("source", "add", "matt", up.url, ...addFlags, "--yes")).code).toBe(0);
    const h = { old: up.head(), next: up.commit({ "skills/cat/grilling/SKILL.md": "---\nname: grilling\n---\nnew\n" }) };
    expect((await sh("source", "update", "matt", ...updateFlags(h), "--yes")).code).toBe(0);
    const remote = fx.remotePolicy();
    expect(remote).toMatch(pinOf(h[want]));
    expect(/follow\s*=\s*true/.test(remote)).toBe(follows);
    expect(realpathSync(link())).toContain(join("pins", h[want]));
  });

  it("update refuses --to with --follow before it pulls", async () => {
    const up = await added();
    const other = join(tempDir(), "other");
    git(fx.home, "clone", "-q", fx.bare, other);
    writeFileSync(join(other, "note.md"), "x\n");
    git(other, "add", "-A");
    git(other, "-c", "user.name=o", "-c", "user.email=o@example.com", "commit", "-qm", "remote edit");
    git(other, "push", "-q");
    const head = git(fx.clone, "rev-parse", "HEAD");
    const r = await json("source", "update", "matt", "--to", up.head(), "--follow", "--yes");
    expect(r.code).toBe(2);
    expect(r.out.needs_you.map((n: { reason_code: string }) => n.reason_code)).toEqual(["usage"]);
    expect(git(fx.clone, "rev-parse", "HEAD")).toBe(head);
  });

  it("diff --json lists commits, per-skill patches and changes outside skills", async () => {
    const up = await added();
    up.commit({ "skills/cat/grilling/SKILL.md": "---\nname: grilling\n---\nnew line\n", "README.md": "changed\n" }, "tweak");
    const d = await json("source", "diff", "matt");
    expect(d.code).toBe(0);
    expect(d.out.behind).toBe(1);
    expect(d.out.commits).toHaveLength(1);
    expect(d.out.commits[0].subject).toBe("tweak");
    expect(d.out.skills).toEqual([expect.objectContaining({ name: "grilling", status: "modified", patch: expect.stringContaining("+new line") })]);
    expect(d.out.outside).toEqual([{ path: "README.md", status: "modified" }]);
  });

  it("remove drops the entry and the link", async () => {
    await added();
    expect((await sh("source", "remove", "matt", "--yes")).code).toBe(0);
    expect(fx.policy()).not.toContain("[sources.matt]");
    expect(fx.policy()).not.toContain("source:matt");
    expect(existsSync(link())).toBe(false);
  });

  it("--dry-run writes nothing", async () => {
    const up = makeUpstream(FILES);
    fx = setupCli(BASE_POLICY);
    const dry = await sh("source", "add", "matt", up.url, "--dry-run");
    expect(dry.code).toBe(2);
    expect(fx.policy()).toBe(BASE_POLICY);
    expect(existsSync(link())).toBe(false);

    expect((await sh("source", "add", "matt", up.url, "--yes")).code).toBe(0);
    const policy = fx.policy();
    expect((await sh("source", "off", "matt", "--dry-run")).code).toBe(2);
    expect(fx.policy()).toBe(policy);
    expect(existsSync(link())).toBe(true);
    const old = up.head();
    up.commit({ "skills/cat/grilling/SKILL.md": "---\nname: grilling\n---\nnew\n" });
    expect((await sh("source", "update", "matt", "--dry-run")).code).toBe(2);
    expect(fx.policy()).toBe(policy);
    expect(realpathSync(link())).toContain(join("pins", old));
  });

  it("matrix and explain know the source", async () => {
    await added();
    const m = await json("matrix");
    expect(m.out.effect.some((e: { item: string }) => e.item === "source:matt")).toBe(true);
    const e = await sh("explain", "skill:grilling");
    expect(e.stdout).toContain("source:matt");
  });

  it("add refuses an existing alias and a missing pick", async () => {
    const up = await added();
    const dup = await json("source", "add", "matt", up.url, "--yes");
    expect(dup.code).toBe(2);
    expect(dup.out.status).toBe("refused");
    expect(JSON.stringify(dup.out)).toContain("source_exists");
    const pick = await json("source", "add", "other", up.url, "--pick", "nope", "--yes");
    expect(pick.code).toBe(2);
    expect(JSON.stringify(pick.out)).toContain("source_pick_missing");
    expect(readFileSync(join(fx.clone, "enplace.toml"), "utf8")).not.toContain("[sources.other]");
  });
});

describe("a source with a narrow reach and its skills", { timeout: 120_000 }, () => {
  // Exit code 1 only reports items that need the user, such as a folder pi has not trusted yet.
  const applied = async (...argv: string[]) => expect((await sh(...argv, "--yes")).code).toBeLessThan(2);
  const withSource = async (keys: string) => {
    fx = setupCli(BASE_POLICY);
    await applied("source", "add", "matt", makeUpstream(FILES).url);
    if (keys) writeRemote(fx, "enplace.toml", fx.policy().replace("[sources.matt]\n", `[sources.matt]\n${keys}`));
  };

  it("give writes the skill's own entry where the source does not reach", async () => {
    await withSource('agents = ["claude"]\n');
    await applied("give", "skill:grilling", "--agent", "codex");
    expect(fx.remotePolicy()).toMatch(/^grilling\s*= \{ agents = \["codex"\] \}$/m);
    await applied("give", "skill:grilling");
    expect(fx.remotePolicy()).toMatch(/^grilling\s*= \{\}$/m);
  });

  it("give everywhere takes the skill off the exclude list and covers the cells the source misses", async () => {
    await withSource('agents = ["claude"]\nexclude = ["grilling"]\n');
    await applied("give", "skill:grilling");
    const remote = fx.remotePolicy();
    expect(remote).not.toContain("exclude");
    expect(remote).toMatch(/^grilling\s*= \{\}$/m);
  });

  it("give everywhere takes the skill off the exclude list of a source that is on", async () => {
    await withSource('exclude = ["grilling"]\n');
    await applied("give", "skill:grilling");
    expect(fx.remotePolicy()).not.toContain("exclude");
  });

  it("a narrower give leaves the exclude list of a source that is on alone", async () => {
    await withSource('exclude = ["grilling"]\n');
    await applied("give", "skill:grilling", "--agent", "claude");
    const remote = fx.remotePolicy();
    expect(remote).toContain('exclude = ["grilling"]');
    expect(remote).toMatch(/^grilling\s*= \{ agents = \["claude"\] \}$/m);
  });

  it("a narrower give leaves a switched-off source's exclude list alone", async () => {
    await withSource('agents = ["codex"]\n');
    const up = makeUpstream(FILES);
    await applied("source", "add", "team", up.url);
    writeRemote(fx, "enplace.toml", fx.policy().replace("[sources.team]\n", '[sources.team]\nagents = []\nexclude = ["grilling"]\n'));
    await applied("give", "skill:grilling", "--agent", "claude");
    const remote = fx.remotePolicy();
    expect(remote).toMatch(/\[sources\.team\]\r?\nagents = \[\]\r?\nexclude = \["grilling"\]/);
    expect(remote).toMatch(/^grilling\s*= \{ agents = \["claude"\] \}$/m);
  });

  it("source off on a narrow source points to deny, and source on says it reaches everywhere", async () => {
    await withSource('agents = ["claude"]\n');
    const deny = "enplace deny source:matt --agent <id> --repo <repo>";
    expect((await json("source", "off", "matt")).out.next.join(" ")).toContain(deny);
    expect((await json("source", "off", "matt", "--yes")).out.next.join(" ")).toContain(deny);
    const plan = await json("source", "on", "matt");
    expect(plan.out.next.join(" ")).toContain("source on gives source:matt every agent in every repo");
    const on = await json("source", "on", "matt", "--yes");
    expect(on.out.changed[0].summary).toBe("Turned source:matt on for every agent in every repo");
    expect((await json("source", "off", "matt")).out.next.join(" ")).not.toContain(deny);
  });

  it("explain prints the source repo URL and any matching local checkout", async () => {
    const up = await added();
    const withoutClone = (await sh("explain", "skill:grilling", "--agent", "claude")).stdout;
    expect(withoutClone).toContain(`source:matt (${up.url}) at ${up.head().slice(0, 7)}`);
    expect(withoutClone).not.toContain("local checkout");
    expect(withoutClone).toContain(join("pins", up.head(), "skills", "cat", "grilling"));

    const localClone = join(fx.home, "code", "matt");
    git(fx.home, "clone", "-q", up.url, localClone);
    const withClone = (await sh("explain", "skill:grilling", "--agent", "claude")).stdout;
    expect(withClone).toContain(`source:matt (${up.url}, local checkout ${realpathSync(localClone)}) at ${up.head().slice(0, 7)}`);
  });

  it("refuses a deny narrower than everywhere", async () => {
    await withSource("");
    const r = await json("deny", "skill:grilling", "--agent", "claude", "--yes");
    expect(r.code).toBe(2);
    expect(JSON.stringify(r.out)).toContain("source_skill");
  });
});
