import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli.js";
import { writeSource } from "../../src/policy/edit.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { commitAndPush } from "../../src/repo.js";
import { sync } from "../../src/sync.js";
import { git, tempDir } from "../helpers/git.js";
import { device, remote, skillFolder, type Dev } from "../helpers/two-clone.js";
import { makeUpstream } from "../helpers/upstream.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let root: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const grilling = (body: string) => ({ "skills/cat/grilling/SKILL.md": `---\nname: grilling\n---\n${body}\n` });
const MODES = `pick = ["grilling"]\nmodes = { claude = "flat", codex = "flat", pi = "flat" }\n`;
// "apart" keeps follow and pin far enough apart that git merges edits to each line without a conflict.
const policy = (repo: string, pin: string, layout: "adjacent" | "apart" | "unfollowed" = "adjacent") =>
  "[sources.matt]\n" +
  (layout === "apart"
    ? `follow = true\nrepo = ${JSON.stringify(repo)}\nref = "main"\nskills_path = "skills"\n${MODES}pin = "${pin}"\n`
    : `repo = ${JSON.stringify(repo)}\n${layout === "adjacent" ? "follow = true\n" : ""}pin = "${pin}"\n${MODES}`);
// device() writes the clone path raw into TOML, which a Windows path's backslashes break.
const dev = (name: string, bare: string) => {
  const d = device(root, name, bare);
  writeFileSync(join(d.home, ".config/enplace/device.toml"), `device = "${name}"\nrepo = ${JSON.stringify(d.clone)}\nsearch_roots = []\n`);
  return d;
};
const syncOn = (d: Dev) => (d.use(), sync({ scope: "all", quiet: false }, d.deps()));
const sh = (d: Dev, ...argv: string[]) => (d.use(), run([...argv, "--yes"], d.deps()));
const DEAD = "http://127.0.0.1:9/x.git";
const policyOf = (d: Dev) => readFileSync(join(d.clone, "enplace.toml"), "utf8");
const sharedSource = (bare: string) => parsePolicy(git(bare, "show", "main:enplace.toml"), ["beta"]).policy.sources["matt"];
const servedPin = (d: Dev) => realpathSync(join(d.home, ".claude", "skills", "grilling"));

// Two synced devices on a source pinned one commit behind its head; b is offline when the race starts.
async function race(layout?: Parameters<typeof policy>[2]) {
  const up = makeUpstream(grilling("a"));
  const rolledBack = up.head();
  const pinned = up.commit(grilling("b"));
  const bare = remote(root, policy(up.url, pinned, layout));
  const a = dev("a", bare);
  const b = dev("b", bare);
  await syncOn(a);
  await syncOn(b);
  const head = up.commit(grilling("c"));
  git(b.clone, "remote", "set-url", "origin", DEAD);
  const reconnect = () => git(b.clone, "remote", "set-url", "origin", bare);
  return { up, rolledBack, pinned, head, bare, a, b, reconnect };
}

type Offline = "sync" | "sync with an adoption";

describe("a followed source when two devices race", { timeout: 60_000 }, () => {
  it.each<[string, Offline, boolean]>([
    ["an automatic follow move yields to a rollback", "sync", false],
    ["a sync commit drops its follow move and keeps its adoption", "sync with an adoption", true],
  ])("%s", async (_n, offline, beta) => {
    const { rolledBack, head, bare, a, b, reconnect } = await race();
    b.use();
    if (offline === "sync with an adoption") skillFolder(join(b.home, ".claude/skills"), "beta");
    expect((await syncOn(b)).pushed).toBe(false);
    expect(policyOf(b)).toContain(head);

    expect((await sh(a, "source", "update", "matt", "--to", rolledBack)).code).toBe(0);

    reconnect();
    const r = await syncOn(b);
    expect(r.needsYou.map((n) => n.reason_code)).not.toContain("diverged_clone");
    expect(sharedSource(bare)).toMatchObject({ pin: rolledBack, follow: false });
    const shared = parsePolicy(git(bare, "show", "main:enplace.toml"), ["beta"]).policy;
    expect("skill:beta" in shared.reach).toBe(beta);
    expect(servedPin(b)).toContain(join("pins", rolledBack));
  });

  it("a deliberate source update parks the device when the remote rolled the source back", async () => {
    const { rolledBack, head, bare, a, b, reconnect } = await race();
    expect((await sh(b, "source", "update", "matt")).code).toBe(0);
    const local = git(b.clone, "rev-parse", "HEAD");
    expect((await sh(a, "source", "update", "matt", "--to", rolledBack)).code).toBe(0);

    reconnect();
    const r = await syncOn(b);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("diverged_clone");
    expect(sharedSource(bare)).toMatchObject({ pin: rolledBack, follow: false });
    expect(git(b.clone, "rev-parse", "HEAD")).toBe(local);
    expect(policyOf(b)).toContain(head);
  });

  it.each<[string, string[], "rolledBack" | "pinned" | "latest", boolean]>([
    ["--to", ["--to"], "rolledBack", false],
    ["--no-follow", ["--no-follow"], "pinned", false],
    ["a plain update, then follows on", [], "latest", true],
  ])("a deliberate source update (%s) lands over the remote's automatic follow moves", async (_n, flags, pin, follow) => {
    const fixture = await race();
    const { up, bare, a, b, reconnect } = fixture;
    const argv = flags[0] === "--to" ? ["--to", fixture.rolledBack] : flags;
    expect((await sh(b, "source", "update", "matt", ...argv)).code).toBe(0);
    for (const body of ["d", "e"]) {
      const next = up.commit(grilling(body));
      await syncOn(a);
      expect(sharedSource(bare)).toMatchObject({ pin: next, follow: true });
    }

    reconnect();
    const r = await syncOn(b);
    expect(r.needsYou.map((n) => n.reason_code)).not.toContain("diverged_clone");
    expect(sharedSource(bare)).toMatchObject({ pin: pin === "latest" ? up.head() : fixture[pin], follow });
  });

  it.each([
    ["one move past", ["d"]],
    ["the same move, then another", [null, "d"]],
  ])("a deliberate source update after an unpushed follow move lands over the remote's automatic follow moves (%s)", async (_n, bodies) => {
    const { up, rolledBack, head, bare, a, b, reconnect } = await race();
    expect((await syncOn(b)).pushed).toBe(false);
    expect(policyOf(b)).toContain(head);
    expect((await sh(b, "source", "update", "matt", "--to", rolledBack)).code).toBe(0);
    for (const body of bodies) {
      const next = body ? up.commit(grilling(body)) : head;
      await syncOn(a);
      expect(sharedSource(bare)).toMatchObject({ pin: next, follow: true });
    }

    reconnect();
    const r = await syncOn(b);
    expect(r.needsYou.map((n) => n.reason_code)).not.toContain("diverged_clone");
    expect(sharedSource(bare)).toMatchObject({ pin: rolledBack, follow: false });
  });

  it("a deliberate source update parks when the remote moved the pin on purpose after an automatic follow move", async () => {
    const { up, bare, a, b, reconnect } = await race();
    expect((await sh(b, "source", "update", "matt", "--no-follow")).code).toBe(0);
    await syncOn(a);
    const chosen = up.commit(grilling("d"));
    expect((await sh(a, "source", "update", "matt", "--to", chosen)).code).toBe(0);

    reconnect();
    const r = await syncOn(b);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("diverged_clone");
    expect(sharedSource(bare)).toMatchObject({ pin: chosen, follow: false });
  });

  it("a source the remote stopped following keeps its pin when another device's follow move would rebase cleanly", async () => {
    const { pinned, head, bare, a, b, reconnect } = await race("apart");
    expect((await syncOn(b)).pushed).toBe(false);
    expect(policyOf(b)).toContain(head);

    expect((await sh(a, "source", "update", "matt", "--no-follow")).code).toBe(0);

    reconnect();
    const r = await syncOn(b);
    expect(r.needsYou.map((n) => n.reason_code)).not.toContain("source_follow_dropped");
    expect(sharedSource(bare)).toMatchObject({ pin: pinned, follow: false });
    expect(servedPin(b)).toContain(join("pins", pinned));
  });

  it("a rejected push replays a follow move instead of rebasing it onto a source the remote stopped following", async () => {
    const [p1, p2] = ["1".repeat(40), "2".repeat(40)];
    const followed = policy("https://example.com/matt.git", p1, "apart");
    const bare = remote(root, followed);
    const a = dev("a", bare);
    const b = dev("b", bare);
    b.use();
    writeFileSync(join(a.clone, "enplace.toml"), followed.replace("follow = true\n", ""));
    git(a.clone, "commit", "-qam", "enplace: source:matt stopped following main");
    git(a.clone, "push", "-q");

    writeFileSync(join(b.clone, "enplace.toml"), followed.replace(p1, p2));
    const res = await commitAndPush(b.clone, `enplace: sync from b: source_follow source:matt\n\nEnplace-Follow: matt ${p1} ${p2}`, ["enplace.toml"]);
    expect(res.pushed).toBe(true);
    expect(sharedSource(bare)).toMatchObject({ pin: p1, follow: false });
  });

  it.each(["a sync commit that also sets its native id", "a later offline source mode"])(
    "a rollback survives %s on the same source, and that edit lands",
    async (edit) => {
      const { rolledBack, pinned, head, bare, a, b, reconnect } = await race();
      b.use();
      if (edit === "a later offline source mode") {
        expect((await syncOn(b)).pushed).toBe(false);
        await sh(b, "source", "mode", "matt", "--native", "codex=matt@x");
      } else {
        const text = policyOf(b);
        const { skills: _s, ...fields } = parsePolicy(text, []).policy.sources["matt"]!;
        writeFileSync(join(b.clone, "enplace.toml"), writeSource(text, "matt", { ...fields, pin: head, native: { codex: "matt@x" } }));
        git(b.clone, "commit", "-qam", `enplace: sync from b: source_follow source:matt\n\nEnplace-Follow: matt ${pinned} ${head}`);
      }
      expect(policyOf(b)).toContain("matt@x");

      expect((await sh(a, "source", "update", "matt", "--to", rolledBack)).code).toBe(0);

      reconnect();
      await syncOn(b);
      expect(sharedSource(bare)).toMatchObject({ pin: rolledBack, follow: false, native: { codex: "matt@x" } });
    },
  );

  it.each([["followed", "adjacent"], ["pinned", "unfollowed"]] as const)(
    "a %s source's pin-only update that is committed by recovery parks instead of replaying over a rollback",
    async (_n, layout) => {
      const { rolledBack, head, bare, a, b, reconnect } = await race(layout);
      expect((await sh(a, "source", "update", "matt", "--to", rolledBack)).code).toBe(0);

      git(b.clone, "config", "--unset", "user.name");
      git(b.clone, "config", "--unset", "user.email");
      await sh(b, "source", "update", "matt");
      expect(git(b.clone, "status", "--porcelain")).toContain("enplace.toml");
      expect(policyOf(b)).toContain(head);

      git(b.clone, "config", "user.name", "b");
      git(b.clone, "config", "user.email", "b@example.com");
      reconnect();
      await syncOn(b);
      expect(sharedSource(bare)).toMatchObject({ pin: rolledBack, follow: false });
      expect((await syncOn(b)).needsYou.map((n) => n.reason_code)).toContain("diverged_clone");
      expect(policyOf(b)).toContain(head);
    },
  );

  it("reports a followed source whose follow key another device dropped while rewriting the source", async () => {
    const { bare, a, b, reconnect } = await race();
    reconnect();
    const text = policyOf(a);
    const { skills: _s, ...fields } = parsePolicy(text, []).policy.sources["matt"]!;
    writeFileSync(join(a.clone, "enplace.toml"), writeSource(text, "matt", { ...fields, follow: false, native: { codex: "matt@x" } }));
    git(a.clone, "commit", "-qam", "enplace: Updated source:matt's native settings");
    git(a.clone, "push", "-q");

    const r = await syncOn(b);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("source_follow_dropped");
    expect(sharedSource(bare)).toMatchObject({ follow: false });
  });
});
