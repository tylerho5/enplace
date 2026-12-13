import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { NAME } from "../name.js";
import type { Change, NeedsYou, Result, Unchanged } from "../output.js";
import { takeOverOverlay, overlayFiles, readOverlay, handBack, conflictNeeds } from "../overlay.js";
import { withCommandLock } from "../repo.js";
import { loadState, saveState } from "../state.js";
import { busy } from "./change.js";
import { note, result, usage, type Invocation } from "./common.js";

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

const yoursText = (n: number) => (n === 1 ? "your 1 local edit" : `your ${n} local edits`);

export async function takeOverCommand(inv: Invocation, files: string[], opts: { undo: boolean }): Promise<Result> {
  if (!files.length) return usage("name the files to take over");
  const cwd = inv.deps.cwd ?? process.cwd();
  const named = files.map((f) => real(resolve(cwd, f)));

  const r = await withCommandLock(async () => {
    const state = loadState();
    const changed: Change[] = [];
    const needsYou: NeedsYou[] = [];
    const unchanged: Unchanged[] = [];
    for (const file of named) {
      if (opts.undo) {
        const held = overlayFiles(state).find((f) => real(f) === file && readOverlay(state, f)?.yours);
        if (!held) {
          unchanged.push(note("not_taken_over", `${NAME} has not taken over ${file}`));
          continue;
        }
        if (inv.flags.dryRun) unchanged.push(note("takeover_plan", `Would hand ${held} back`));
        else {
          const conflicts = await handBack(state, held);
          if (conflicts) {
            changed.push({ operation: "release", item: held, summary: `Handed ${held} back with your local edit, still marked skip-worktree` });
            needsYou.push(...conflictNeeds(held, conflicts));
          } else needsYou.push({ reason_code: "local_edit_unreadable", action: `${NAME} could not read ${held} as the repo commits it, so it kept the file as it is and still manages it.` });
        }
        continue;
      }
      const probe = inv.flags.dryRun ? structuredClone(state) : state;
      const res = await takeOverOverlay(probe, file, inv.flags.dryRun);
      if (res.kind === "refused") needsYou.push(res.needsYou);
      else if (res.kind === "already") unchanged.push(note("already_taken_over", `${NAME} already manages ${file} and keeps ${yoursText(res.edits)} to it`));
      else if (inv.flags.dryRun) unchanged.push(note("takeover_plan", `Would take over ${file} and keep ${yoursText(res.edits)} to it`));
      else changed.push({ operation: "take-over", item: file, summary: `Took over ${file}. ${NAME} may edit it now and keeps ${yoursText(res.edits)} to it, through its own edits and pulls` });
    }
    const blocked = inv.flags.dryRun ? null : saveState(state);
    if (blocked) needsYou.push(blocked);
    if (inv.flags.dryRun) return result(unchanged.some((u) => u.reason_code === "takeover_plan") ? "planned" : "no_change", { changedText: "Nothing. This is a plan.", unchanged, needsYou });
    if (!changed.length) return result(needsYou.length ? "refused" : "no_change", { changedText: "Nothing.", unchanged, needsYou });
    return result("applied", { changed, unchanged, needsYou, next: opts.undo ? [] : [`${NAME} sync --here`] });
  }, inv.deps.lockWaitMs);
  return r === "busy" ? busy() : r;
}
