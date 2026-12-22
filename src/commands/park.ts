import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { runGit } from "../git.js";
import { NAME } from "../name.js";
import type { Change, Result } from "../output.js";
import { overlayFiles, parkOverlays, readOverlay, type ParkResult } from "../overlay.js";
import { withCommandLock } from "../repo.js";
import { loadState, saveState } from "../state.js";
import { busy } from "./change.js";
import { needs, note, result, usage, type Invocation } from "./common.js";

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

export const parkChanges = (res: ParkResult): Change[] => [
  ...res.parked.map((f) => ({ operation: "park", item: f, summary: `Parked ${f}: ${NAME} took its edits out, and git sees the repo's version until HEAD moves` })),
  ...res.released.map((x) => ({
    operation: "release", item: x.file,
    summary: `Let go of ${x.file} and kept its content, which has edits besides ${NAME}'s; git sees it as changed${x.items.length ? `. ${NAME}'s entries in it were for ${x.items.join(", ")}` : ""}`,
  })),
  ...res.undone.map((f) => ({ operation: "unpark", item: f, summary: `${f} gets ${NAME}'s edits back at the next sync` })),
];

export async function parkCommand(inv: Invocation, files: string[], opts: { all: boolean; undo: boolean }): Promise<Result> {
  const cwd = inv.deps.cwd ?? process.cwd();
  const named = files.map((f) => real(resolve(cwd, f)));
  let here: string | null = null;
  if (!opts.all && !named.length) {
    const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]).catch(() => null);
    if (top?.status !== 0) return usage(`${cwd} is not inside a git worktree; name the files or pass --all`);
    here = real(top.stdout);
  }
  const pick = (file: string, wt: string) => opts.all || (named.length ? named.includes(real(file)) : real(wt) === here);

  const r = await withCommandLock(async () => {
    const state = loadState();
    if (inv.flags.dryRun) {
      const hits = overlayFiles(state).filter((f) => {
        const rec = readOverlay(state, f);
        return rec && pick(f, rec.worktree) && !!rec.parked === opts.undo;
      });
      return result(hits.length ? "planned" : "no_change", {
        changedText: hits.length ? "Nothing. This is a plan." : "Nothing.",
        unchanged: [note(hits.length ? "park_plan" : "no_overlay", hits.length ? `${opts.undo ? "Would unpark" : "Would park"} ${hits.join(", ")}` : "No overlay matched")],
      });
    }
    const res = await parkOverlays(state, (f, rec) => pick(f, rec.worktree), opts.undo);
    const blocked = saveState(state);
    const changed = parkChanges(res);
    const needsYou = res.stuck.map((f) => needs("overlay_failed", `git did not clear skip-worktree on ${f}, so ${NAME}'s edit is still hidden from git. Stop any git process using that checkout and remove its .git/index.lock if one is left, then run ${NAME} park ${f} again`));
    if (blocked) needsYou.push(blocked);
    if (!changed.length) return result("no_change", { changedText: "Nothing.", unchanged: res.stuck.length ? [] : [note("no_overlay", "No overlay matched")], needsYou });
    return result("applied", {
      changed, needsYou,
      next: res.undone.length ? [`${NAME} sync --here`] : res.released.length ? ["Commit or discard the kept changes."] : [],
    });
  }, inv.deps.lockWaitMs);
  return r === "busy" ? busy() : r;
}
