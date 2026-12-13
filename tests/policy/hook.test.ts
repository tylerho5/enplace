import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli.js";
import { removeMcp, setReach } from "../../src/policy/edit.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { give } from "../../src/policy/reach.js";
import { effective, explain } from "../../src/policy/resolve.js";
import { BASE_POLICY, setupCli, type Fixture } from "../helpers/cli-fixture.js";

const HOOK = `[hook.github-outage]
event   = "after_tool"
tools   = ["shell", "mcp"]
command = "node"
args    = ["{library}/hooks/github-outage/hook.mjs"]
timeout = 20
agents  = ["claude", "codex"]
`;
const parse = (text: string) => parsePolicy(text, []);

describe("[hook.<name>] policy entries", () => {
  it("parses the definition and its reach", () => {
    const { policy, errors } = parse(HOOK);
    expect(errors).toEqual([]);
    expect(policy.hook["github-outage"]).toEqual({
      event: "after_tool", tools: ["shell", "mcp"], command: "node", args: ["{library}/hooks/github-outage/hook.mjs"], timeout: 20,
    });
    expect(policy.reach["hook:github-outage"]?.rects[0]?.agents).toEqual({ kind: "list", items: ["claude", "codex"] });
  });

  it("defaults the timeout to 10 seconds and leaves tools unset for every tool", () => {
    const { policy } = parse(`[hook.x]\nevent = "after_tool"\ncommand = "node"\n`);
    expect(policy.hook.x).toEqual({ event: "after_tool", command: "node", args: [], timeout: 10 });
  });

  it.each([
    ["repos = [\"github.com/acme/app\"]", "hook_repo_scope"],
    ["repos = { except = [\"github.com/acme/app\"] }", "hook_repo_scope"],
    ["repos = [\"user\", \"github.com/acme/app\"]", "hook_repo_scope"],
  ])("refuses a repo scope: %s", (reach, code) => {
    const { policy, errors } = parse(`${HOOK}${reach}\n`);
    expect(errors.map((e) => e.message).join("\n")).toContain(code);
    expect(policy.hook["github-outage"]).toBeUndefined();
  });

  it("accepts repos = [\"user\"] and repos = \"all\"", () => {
    expect(parse(`${HOOK}repos = ["user"]\n`).errors).toEqual([]);
    expect(parse(`${HOOK}repos = "all"\n`).errors).toEqual([]);
  });

  it.each([
    [{ event: '"before_tool"' }, 'unknown event "before_tool"'],
    [{ command: '""' }, "command must not be empty"],
    [{ timeout: "0" }, "timeout must be a whole number"],
    [{ whatever: "1" }, "unknown key whatever"],
    [{ args: '["--token=abcdef123456"]' }, "contains a credential value"],
    [{ command: '"API_KEY=sk123 srv"' }, "contains a credential value"],
    [{ command: '"srv --token abc123"' }, "contains a credential value"],
    [{ command: '"sh"', args: '["-c", "srv --token abc123"]' }, "contains a credential value"],
  ])("refuses a bad field: %j", (fields, message) => {
    const base: Record<string, string> = { event: '"after_tool"', command: '"node"' };
    const body = Object.entries({ ...base, ...fields }).map(([k, v]) => `${k} = ${v}`).join("\n");
    expect(parse(`[hook.x]\n${body}\n`).errors.map((e) => e.message).join("\n")).toContain(message);
  });

  it("is on for the agents it names at user scope and in no repo", () => {
    const { policy } = parse(HOOK);
    expect(explain(policy, "hook:github-outage", "claude", null).visible).toBe(true);
    expect(explain(policy, "hook:github-outage", "pi", null).visible).toBe(false);
    expect(explain(policy, "hook:github-outage", "claude", "github.com/acme/app").visible).toBe(false);
    expect(effective(policy, "codex", null).hooks).toEqual(["github-outage"]);
    expect(effective(policy, "codex", null).mcp).toEqual([]);
  });
});

describe("editing a hook entry", () => {
  it("give writes the reach keys and leaves the definition alone", () => {
    const { policy } = parse(HOOK);
    const next = give(policy.reach["hook:github-outage"], { agents: ["pi"], repos: null }, policy.groups);
    const text = setReach(HOOK, "hook:github-outage", next);
    expect(text).toContain('agents  = ["claude", "codex", "pi"]');
    expect(text).toContain('args    = ["{library}/hooks/github-outage/hook.mjs"]');
    expect(parse(text).errors).toEqual([]);
  });

  it("removing the reach removes the whole entry, as for an MCP server", () => {
    const text = `${BASE_POLICY}\n${HOOK}`;
    const out = setReach(text, "hook:github-outage", null);
    expect(out).not.toContain("hook.github-outage");
    expect(out).toContain("[mcp.datadog]");
    expect(removeMcp(out, "datadog")).not.toContain("[mcp.datadog]");
  });
});

describe("explain and matrix on a hook", () => {
  let fx: Fixture;
  afterEach(() => fx?.restore());

  it("say it is on at user scope for the agents it names and has no repo scope", async () => {
    fx = setupCli(`${BASE_POLICY}
${HOOK}`);
    const user = (await run(["explain", "hook:github-outage", "--agent", "claude"], fx.deps)).stdout;
    expect(user).toContain("hook.github-outage reaches claude and codex at user scope");
    expect(user).toContain("hook:github-outage is on for Claude in user");
    const repo = (await run(["explain", "hook:github-outage", "--agent", "claude", "--repo", "billing-worker"], fx.deps)).stdout;
    expect(repo).toContain("is off for Claude");
    expect(repo).toContain("user-level hooks");
    const grid = JSON.parse((await run(["matrix", "--json"], fx.deps)).stdout) as { rows?: { item: string }[] };
    expect(JSON.stringify(grid)).toContain("hook:github-outage");
  }, 120_000);
});

describe("give, deny and revoke on a hook", () => {
  let fx: Fixture;
  afterEach(() => fx?.restore());
  const cmd = (...argv: string[]) => run(argv, fx.deps);

  it("edit the entry in the policy and refuse a repo scope", async () => {
    fx = setupCli(`${BASE_POLICY}\n${HOOK}`);
    const denied = await cmd("deny", "hook:github-outage", "--agent", "codex", "--yes");
    expect(denied.code).toBeLessThan(2);
    expect(fx.remotePolicy()).toContain('agents  = ["claude"]');

    const repo = await cmd("give", "hook:github-outage", "--agent", "pi", "--repo", "billing-worker", "--yes", "--json");
    expect(repo.code).toBe(2);
    expect(JSON.parse(repo.stdout).needs_you[0].reason_code).toBe("hook_repo_scope");

    const revoked = await cmd("revoke", "hook:github-outage", "--yes");
    expect(revoked.code).toBeLessThan(2);
    expect(fx.remotePolicy()).not.toContain("hook.github-outage");
  }, 120_000);
});
