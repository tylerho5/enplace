import type { FolderStoreSpec } from "./spec.js";

export const CLAUDE_SPEC: FolderStoreSpec = {
  kind: "folders",
  id: "claude",
  root: "{env:CLAUDE_CONFIG_DIR|~/.claude}/projects",
  folders: "*/memory",
  project: { strategy: "jsonl-field", files: "{root}/*/*.jsonl", field: "cwd", line: "any", match: "folder" },
  folderFor: { template: "{root}/{slug}/memory", slug: { replace: [["[^A-Za-z0-9]", "-"]] } },
  index: "MEMORY.md",
  exclude: [".consolidate-lock"],
  enabled: true,
  conflicts: "resolver",
  guard: false,
};
