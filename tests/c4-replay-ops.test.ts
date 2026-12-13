import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NAME } from "../src/name.js";
import { defineItem, removeMcp, writeSource } from "../src/policy/edit.js";
import { parsePolicy } from "../src/policy/parse.js";
import { commitAndPush, pull } from "../src/repo.js";
import { git, tempDir } from "./helpers/git.js";
import { device, remote } from "./helpers/two-clone.js";

const slow = (name: string, fn: () => unknown) => it(name, fn, 180_000);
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

const POLICY = `[mcp.ctx]\ncommand = "ctx"\n`;

// No sync runs: the edits are committed the way a command commits them. b edits offline with a command-shaped commit, a pushes a conflicting text edit, then b pulls.
async function race(mine: (text: string) => string, theirs: (text: string) => string, seed = POLICY) {
  const bare = remote(root, seed);
  const a = device(root, "a", bare);
  const b = device(root, "b", bare);
  b.use();
  git(b.clone, "remote", "set-url", "origin", join(root, "offline.git"));
  const file = join(b.clone, "enplace.toml");
  writeFileSync(file, mine(readFileSync(file, "utf8")));
  expect((await commitAndPush(b.clone, `${NAME}: edit`, ["enplace.toml"])).pushed).toBe(false);

  a.use();
  const theirsFile = join(a.clone, "enplace.toml");
  writeFileSync(theirsFile, theirs(readFileSync(theirsFile, "utf8")));
  git(a.clone, "commit", "-qam", `${NAME}: remote edit`);
  git(a.clone, "push", "-q");

  b.use();
  git(b.clone, "remote", "set-url", "origin", bare);
  const state = await pull(b.clone);
  return { state: state.state, policy: parsePolicy(readFileSync(file, "utf8"), []).policy, text: readFileSync(file, "utf8") };
}

describe("replay of a conflicting local definition edit", () => {
  slow("keeps a local mcp removal", async () => {
    const r = await race((t) => removeMcp(t, "ctx"), (t) => `${t}\n[mcp.dtx]\ncommand = "dtx"\n`);
    expect(r.state).not.toBe("diverged");
    expect(r.policy.mcp.dtx).toBeDefined();
    expect(r.policy.mcp.ctx).toBeUndefined();
  });

  slow("refuses instead of overwriting a remote change to the same definition", async () => {
    const r = await race(
      (t) => defineItem(t, "mcp:ctx", { command: "ctx", args: ["--mine"] }),
      (t) => defineItem(t, "mcp:ctx", { command: "ctx", args: ["--theirs"] }),
    );
    expect(r.state).toBe("diverged");
    expect(r.policy.mcp.ctx).toEqual({ command: "ctx", args: ["--mine"] });
  });

  slow("refuses a local removal when the remote changed the definition", async () => {
    const r = await race(
      (t) => removeMcp(t, "ctx"),
      (t) => defineItem(t, "mcp:ctx", { command: "ctx", args: ["--theirs"] }),
    );
    expect(r.state).toBe("diverged");
    expect(r.policy.mcp.ctx).toBeUndefined();
  });

  const PIN_A = "a".repeat(40);
  const PIN_B = "b".repeat(40);
  const src = (repo: string, extra: Record<string, unknown> = {}) => ({ repo, ref: "main", follow: false, pin: PIN_A, skillsPath: "skills", modes: {}, native: {}, adopt: false, exclude: [], ...extra }) as Parameters<typeof writeSource>[2];
  const SOURCE_POLICY = `${POLICY}\n[sources.lib]\nrepo = "https://example.com/o/lib"\npin = "${PIN_A}"\n`;

  slow("refuses a local source edit when the remote removed the source", async () => {
    const r = await race(
      (t) => writeSource(t, "lib", src("https://example.com/o/lib-mine")),
      (t) => writeSource(t, "lib", null),
      SOURCE_POLICY,
    );
    expect(r.state).toBe("diverged");
    expect(r.policy.sources.lib?.repo).toBe("https://example.com/o/lib-mine");
  });

  slow("refuses a local source removal when the remote changed the source", async () => {
    const r = await race(
      (t) => writeSource(t, "lib", null),
      (t) => writeSource(t, "lib", src("https://example.com/o/lib-theirs")),
      SOURCE_POLICY,
    );
    expect(r.state).toBe("diverged");
    expect(r.policy.sources.lib).toBeUndefined();
  });

  slow("refuses a source both sides added with different definitions", async () => {
    const r = await race(
      (t) => writeSource(t, "extra", src("https://example.com/o/mine")),
      (t) => writeSource(t, "extra", src("https://example.com/o/theirs")),
    );
    expect(r.state).toBe("diverged");
    expect(r.policy.sources.extra?.repo).toBe("https://example.com/o/mine");
  });

  slow("keeps a local source removal when the remote only moved the pin of a followed source", async () => {
    const followed = `${POLICY}\n[sources.lib]\nrepo = "https://example.com/o/lib"\nfollow = true\npin = "${PIN_A}"\n`;
    const r = await race(
      (t) => writeSource(t, "lib", null),
      (t) => writeSource(t, "lib", src("https://example.com/o/lib", { follow: true, pin: PIN_B })),
      followed,
    );
    expect(r.state).not.toBe("diverged");
    expect(r.policy.sources.lib).toBeUndefined();
  });
});
