import { existsSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import type { State } from "./state.js";

const idKey = (worktree: string) => `worktree:${worktree}`;

function birth(worktree: string): string | null {
  try {
    const s = statSync(join(worktree, ".git"), { bigint: true });
    return `${s.ino}:${s.birthtimeNs}`;
  } catch {
    return null;
  }
}

// Records are kept by path, so a worktree created where another was removed would inherit them, and the files it never had
// would read as ones you deleted. Drops the records of missing files in each worktree that is not the one last seen there.
// With none seen there, a server you removed stays removed.
export function dropReplaced(state: State, worktrees: string[]): boolean {
  let changed = false;
  for (const wt of worktrees) {
    const now = birth(wt);
    const seen = state.keys[idKey(wt)];
    if (now === null || now === seen) continue;
    const at = `:${wt}${sep}`;
    for (const records of [state.keys, state.hashes]) {
      for (const k of Object.keys(records)) {
        const i = k.indexOf(at);
        if (i < 0 || (seen === undefined && k.startsWith("mcpremoved:"))) continue;
        const file = wt + sep + k.slice(i + at.length).split(/[:#]/)[0]!;
        if (state.keys[`overlay:${file}`] === undefined && !existsSync(file)) delete records[k];
      }
    }
    state.keys[idKey(wt)] = now;
    changed = true;
  }
  return changed;
}
