import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../../src/exec.js";
import { readJournal } from "../../src/journal.js";
import { NAME } from "../../src/name.js";
import { exitCode } from "../../src/output.js";
import { bareDir, ensurePinTree, fetchSource, pinTree } from "../../src/sources/cache.js";
import { status } from "../../src/status.js";
import { sync, type SyncResult } from "../../src/sync.js";
import { BASE_POLICY, setupCli, type Fixture } from "../helpers/cli-fixture.js";
import { git, tempDir } from "../helpers/git.js";
import { makeUpstream, type Upstream } from "../helpers/upstream.js";

let fx: Fixture;
let ssh: string | undefined;

beforeEach(() => {
  ssh = process.env.GIT_SSH_COMMAND;
});

afterEach(() => {
  if (ssh === undefined) delete process.env.GIT_SSH_COMMAND;
  else process.env.GIT_SSH_COMMAND = ssh;
  fx?.restore();
});

const grilling = (body = "a") => ({ "skills/cat/grilling/SKILL.md": `---\nname: grilling\n---\n${body}\n`, "skills/cat/other/SKILL.md": "---\nname: other\n---\n" });

function flatPolicy(repo: string, pin: string, follow = false) {
  return `${BASE_POLICY}\n[sources.matt]\nrepo = ${JSON.stringify(repo)}\n${follow ? "follow = true\n" : ""}pin = "${pin}"\npick = ["grilling"]\nmodes = { claude = "flat", codex = "flat", pi = "flat" }\n`;
}

const sync_ = (): Promise<SyncResult> => sync({ scope: "all", quiet: false }, fx.deps);
const needs = (r: { needsYou: { reason_code: string }[] }) => r.needsYou.map((n) => n.reason_code);
const sourceNeeds = (r: { needsYou: { reason_code: string }[] }) => needs(r).filter((c) => c.startsWith("source_"));
const pinOf = (sha: string) => new RegExp(`pin\\s*=\\s*"${sha}"`);

function failingSsh(message: string) {
  const script = join(fx.home, "ssh.sh");
  writeFileSync(script, `#!/bin/sh\necho "${message}" >&2\nexit 255\n`);
  chmodSync(script, 0o755);
  process.env.GIT_SSH_COMMAND = `sh ${script}`;
}

describe("sources in sync and status", { timeout: 30_000 }, () => {
  let up: Upstream;
  let head0: string;

  beforeEach(() => {
    up = makeUpstream(grilling());
    head0 = up.head();
  });

  it.each<[string, boolean, (up: Upstream, at: { pin: string; parent: string }) => string]>([
    ["a pinned source keeps its pin", false, (u, at) => (u.commit(grilling("c")), at.pin)],
    ["a followed source moves to the new head", true, (u) => u.commit(grilling("c"))],
    ["a followed source takes a rewritten ref", true, (u) => {
      const rewritten = makeUpstream(grilling("rewritten"));
      git(u.bare, "fetch", "-q", rewritten.bare, "+main:refs/heads/main");
      return rewritten.head();
    }],
    ["a followed source never moves back to an older head", true, (u, at) => (git(u.bare, "update-ref", "refs/heads/main", at.parent), at.pin)],
  ])("%s", async (_n, follow, move) => {
    const at = { parent: head0, pin: up.commit(grilling("b")) };
    fx = setupCli(flatPolicy(up.url, at.pin, follow));
    expect(sourceNeeds(await sync_())).toEqual([]);
    const link = join(fx.home, ".claude", "skills", "grilling");
    expect(realpathSync(link)).toContain(join("pins", at.pin));
    const want = move(up, at);
    const r = await sync_();
    expect(fx.remotePolicy()).toMatch(pinOf(want));
    expect(realpathSync(link)).toContain(join("pins", want));
    const moved = r.effect.filter((e) => e.item === "source:matt" && e.layer === "source" && e.state === "applied");
    expect(moved).toEqual(want === at.pin ? [] : [expect.objectContaining({ before: at.pin.slice(0, 7), after: want.slice(0, 7) })]);
  });

  it("status shows a followed source and its pending move instead of asking for an update", async () => {
    fx = setupCli(flatPolicy(up.url, head0, true));
    await sync_();
    up.commit(grilling("b"));
    expect((await fetchSource("matt", up.url)).state).toBe("ok");
    const r = await status(fx.deps);
    expect(needs(r)).not.toContain("source_behind");
    expect(r.unchanged.find((u) => u.reason_code === "source_follows")?.reason).toBe(
      `source:matt follows main at ${head0.slice(0, 7)}; the next sync moves it 1 commit forward; changed skills: grilling`,
    );
    expect(r.next).toContain(`${NAME} sync`);
  });

  it("status reports a source that is behind", async () => {
    fx = setupCli(flatPolicy(up.url, head0));
    await sync_();
    up.commit(grilling("b"));
    await sync_();
    const r = await status(fx.deps);
    expect(exitCode(r)).toBe(1);
    const behind = r.needsYou.find((n) => n.reason_code === "source_behind");
    expect(behind?.action).toContain("1 commit");
    expect(behind?.action).toContain("grilling");
    expect(r.next).toContain(`${NAME} source diff matt`);
    expect(r.effect).toContainEqual(expect.objectContaining({ item: "source:matt", agent: "all", layer: "source", before: head0.slice(0, 7), after: head0.slice(0, 7) }));
  });

  it("a pin the upstream no longer holds keeps serving and is reported", async () => {
    fx = setupCli(flatPolicy(up.url, head0));
    await sync_();
    const rewritten = makeUpstream(grilling("rewritten"));
    git(up.bare, "fetch", "-q", rewritten.bare, "+main:refs/heads/main");
    const link = join(fx.home, ".claude", "skills", "grilling");
    const r = await sync_();
    expect(needs(r)).toContain("source_pin_missing");
    expect(r.needsYou.find((n) => n.reason_code === "source_pin_missing")?.action).toContain(`${NAME} source update matt --to`);
    expect(realpathSync(link)).toContain(join("pins", head0));
  });

  it.each([
    ["an offline", false, "ssh: Could not resolve hostname offline.invalid", "source_offline"],
    ["an offline", true, "ssh: Could not resolve hostname offline.invalid", "source_offline"],
    ["a refused", true, "git@github.com: Permission denied (publickey).", "source_auth"],
  ])("%s fetch keeps the last good state (follow %s)", async (_kind, follow, message, code) => {
    fx = setupCli(flatPolicy("ssh://offline.invalid/o/matt.git", head0, follow));
    up.commit(grilling("b"));
    expect((await fetchSource("matt", up.url)).state).toBe("ok");
    await ensurePinTree("matt", head0);
    failingSsh(message);
    const r = await sync_();
    expect([...sourceNeeds(r), ...r.unchanged.map((u) => u.reason_code).filter((c) => c.startsWith("source_"))]).toEqual([code]);
    expect(realpathSync(join(fx.home, ".claude", "skills", "grilling"))).toContain(join("pins", head0));
    expect(fx.policy()).toMatch(pinOf(head0));
  });

  it("auth failure names the URL, never a token", async () => {
    fx = setupCli(flatPolicy("ssh://git@github.com/o/private.git", head0));
    failingSsh("git@github.com: Permission denied (publickey).");
    const r = await sync_();
    const auth = r.needsYou.filter((n) => n.reason_code === "source_auth");
    expect(auth).toHaveLength(1);
    expect(auth[0]!.action).toContain("github.com/o/private");
    expect(auth[0]!.action).not.toContain("git@");
    expect(existsSync(pinTree("matt", head0))).toBe(false);
  });

  it("native render runs through the runner", async () => {
    const sp = makeUpstream({ ".claude-plugin/plugin.json": '{ "name": "superpowers" }\n', "skills/brainstorming/SKILL.md": "---\nname: brainstorming\n---\n" });
    const policy = `${BASE_POLICY}\n[sources.superpowers]\nrepo = ${JSON.stringify(sp.url)}\npin = "${sp.head()}"\nmodes = { claude = "native" }\n`;
    fx = setupCli(policy);
    const calls: string[] = [];
    const run: Runner = async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = await sync({ scope: "all", quiet: false }, { ...fx.deps, run });
    expect(calls).toContain("claude plugin install superpowers@enplace-superpowers");
    expect(r.render).toContainEqual(expect.objectContaining({ destination: "native:claude:superpowers", state: "applied" }));
    const applied = readJournal().filter((e) => e.event === "applied" && e.item === "source:superpowers");
    expect(applied.length).toBeGreaterThan(0);
    expect(readFileSync(join(fx.home, ".cache", NAME, "sources", "superpowers", ".claude-plugin", "marketplace.json"), "utf8")).toContain(`./pins/${sp.head()}`);
  });
});

describe("a sync told to stop during a source fetch", () => {
  it("aborts the fetch, keeps the pin and journals watcher_stopped", async () => {
    const up = makeUpstream(grilling());
    const head0 = up.head();
    fx = setupCli(flatPolicy(up.url, head0, true));
    expect(sourceNeeds(await sync_())).toEqual([]);
    up.commit(grilling("c"));
    const dir = tempDir();
    const marker = join(dir, "started");
    const script = join(dir, "slow-upload-pack.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1"); setTimeout(() => {}, 10000);\n`);
    const fwd = (p: string) => p.replace(/\\/g, "/");
    git(bareDir("matt"), "config", "remote.origin.uploadpack", `"${fwd(process.execPath)}" "${fwd(script)}"`);
    const stop = new AbortController();
    const running = sync({ scope: "all", quiet: true }, { ...fx.deps, signal: stop.signal });
    for (let i = 0; i < 500 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(marker)).toBe(true);
    const abortedAt = Date.now();
    stop.abort();
    const r = await running;
    expect(Date.now() - abortedAt).toBeLessThan(5000);
    expect(fx.policy()).toMatch(pinOf(head0));
    expect(r.stages).toMatchObject({ intake: "not_run", capture: "not_run", commit: "not_run", render: "not_run" });
    expect(readJournal().filter((e) => e.event === "sync").map((e) => e.reason_code).at(-1)).toBe("watcher_stopped");
  });
});
