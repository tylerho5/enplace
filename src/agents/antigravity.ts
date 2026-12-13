import { CONFIG_DIR_NAME } from "../name.js";
import type { AgentDef } from "./registry.js";

// Antigravity CLI (agy). It has no config-dir override and does not read ~/.agents/skills, so user skills go in its own folder.
// Its file tools refuse paths under ~/.gemini/config other than its own config files, so a skill linked there lists but
// cannot be read; the folder sits outside it and the global skills.json names it.
const DIR = "~/.gemini/config";

export const antigravity = (): AgentDef => ({
  id: "antigravity",
  skillRoots: {
    user: [{ path: `~/.config/${CONFIG_DIR_NAME}/antigravity/skills`, kind: "family", manifest: `${DIR}/skills.json` }],
    project: [{ path: ".agents/skills", kind: "family" }],
  },
  retiredUserRoots: [`${DIR}/skills`],
  mcp: { user: `${DIR}/mcp_config.json`, format: "antigravity-json" },
  reload: "session",
  loadsSkillsBeforeSessionHook: true,
  requiresProjectTrust: false,
  managedHooks: { dialect: "antigravity", path: `${DIR}/hooks.json` },
  hook: { kind: "antigravity-hook", file: `${DIR}/hooks.json` },
  instructions: {
    user: { dir: "~/.gemini", files: ["GEMINI.md", "AGENTS.md"] },
    project: ["GEMINI.md", "AGENTS.md"],
  },
});
