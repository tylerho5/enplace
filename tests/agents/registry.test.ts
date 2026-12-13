import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { builtinAgents, loadRegistry } from "../../src/agents/registry.js";
import { parsePolicy } from "../../src/policy/parse.js";

const userPaths = (env: NodeJS.ProcessEnv, agent: string) =>
  builtinAgents(env)[agent]!.skillRoots.user.map((r) => `${r.kind}:${r.path}`);

describe("agent registry", () => {
  it.each([
    ["claude", "CLAUDE_CONFIG_DIR", ["family:~/.claude/skills"], ["family:/env/dir/skills"]],
    ["pi", "PI_CODING_AGENT_DIR", ["family:~/.agents/skills", "specific:~/.pi/agent/skills"], ["family:~/.agents/skills", "specific:/env/dir/skills"]],
    ["codex", "CODEX_HOME", ["family:~/.agents/skills", "specific:~/.codex/skills"], ["family:~/.agents/skills", "specific:/env/dir/skills"]],
  ])("%s user roots honor %s", (agent, name, defaults, withEnv) => {
    expect(userPaths({}, agent)).toEqual(defaults);
    expect(userPaths({ [name]: "/env/dir" }, agent)).toEqual(withEnv);
  });

  it("antigravity reads its own user skill folder and the shared project one", () => {
    const def = builtinAgents({}).antigravity!;
    expect(def.skillRoots.user).toEqual([{ path: "~/.config/enplace/antigravity/skills", kind: "family", manifest: "~/.gemini/config/skills.json" }]);
    expect(def.retiredUserRoots).toEqual(["~/.gemini/config/skills"]);
    expect(def.skillRoots.project).toEqual([{ path: ".agents/skills", kind: "family" }]);
    expect(def.mcp).toEqual({ user: "~/.gemini/config/mcp_config.json", format: "antigravity-json" });
    expect(def.hook).toEqual({ kind: "antigravity-hook", file: "~/.gemini/config/hooks.json" });
  });

  it("extends copies a built-in, then applies the user entry", () => {
    const text = readFileSync(new URL("../fixtures/enplace.toml", import.meta.url), "utf8");
    const { policy } = parsePolicy(text, []);
    const reg = loadRegistry(policy, {});
    const generic = builtinAgents({}).generic!;
    expect(reg.opencode).toEqual({
      ...generic,
      id: "opencode",
      mcp: { ...generic.mcp, project: "opencode.json", format: "opencode" },
    });
    expect(reg.claude!.connectors).toBe("off");
    expect(reg.claude!.skillRoots).toEqual(builtinAgents({}).claude!.skillRoots);
  });

  it("loads user-registered instructions from [agents.<id>.instructions]", () => {
    const text = `
[agents.cursor]
extends = "generic"
instructions = { user = { dir = "{home}/.cursor", files = ["rules.md"] }, project = [".cursorrules", ".cursor/rules/local.mdc"] }
`;
    const { policy, errors } = parsePolicy(text, []);
    expect(errors).toEqual([]);
    const reg = loadRegistry(policy, {});
    expect(reg.cursor!.instructions).toEqual({
      user: { dir: "{home}/.cursor", files: ["rules.md"] },
      project: [".cursorrules", ".cursor/rules/local.mdc"],
    });
  });
});
