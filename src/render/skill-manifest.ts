import { readFileSync } from "node:fs";
import { dirname, sep } from "node:path";
import type { AgentDef } from "../agents/registry.js";
import { expandHome } from "../device.js";
import { editFile } from "../fsedit.js";
import { setPath } from "../jsonedit.js";
import { NAME } from "../name.js";
import type { Change, NeedsYou } from "../output.js";
import type { State } from "../state.js";
import { editErrors } from "../hooks/session.js";
import { realish } from "./links.js";

export interface ManifestResult {
  changed: Change[];
  needsYou: NeedsYou[];
}

type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// Antigravity on Windows does not expand a leading ~/ in an entry, so the entry names the folder by its absolute path.
const entryPath = (folder: string) => expandHome(folder).split(sep).join("/");

// Adds or removes the one entry whose path is the folder; every other entry and member stays as written.
export function editManifest(text: string | null, folder: string, want: boolean): string | null | undefined {
  const original = text === null || text.trim() === "" ? "{}\n" : text;
  const doc = JSON.parse(original) as unknown;
  if (!isObject(doc)) throw new SyntaxError("not a JSON object");
  const entries = Array.isArray(doc.entries) ? doc.entries : [];
  const ours = (e: unknown) => isObject(e) && typeof e.path === "string" && expandHome(e.path) === expandHome(folder);
  const at = entries.findIndex(ours);
  const next = entries.filter((e) => !ours(e));
  // an earlier build wrote the entry as ~/..., so an entry naming the folder another way is rewritten in place
  if (want) next.splice(at < 0 ? next.length : at, 0, { path: entryPath(folder) });
  if (JSON.stringify(next) === JSON.stringify(entries)) return undefined;
  const out = setPath(original, ["entries"], next.length ? next : undefined);
  // a file left with nothing in it was enplace's alone
  return Object.keys(JSON.parse(out) as Obj).length ? out : null;
}

// An agent that finds a user skill folder only through a manifest (src/agents/registry.ts SkillRoot.manifest) gets an
// entry naming the folder while enplace owns a link in it. The folder is enplace's, so that entry is too.
export async function renderSkillManifests(registry: Record<string, AgentDef>, agents: string[], state: State): Promise<ManifestResult> {
  const res: ManifestResult = { changed: [], needsYou: [] };
  const linkedIn = new Set(Object.keys(state.links).map((p) => dirname(p)));
  for (const def of Object.values(registry)) {
    for (const root of def.skillRoots.user) {
      if (!root.manifest) continue;
      const file = expandHome(root.manifest);
      const want = agents.includes(def.id) && linkedIn.has(realish(expandHome(root.path)));
      try {
        if (!(await editFile(file, (t) => editManifest(t, root.path, want)))) continue;
        res.changed.push({
          operation: want ? "manifest_add" : "manifest_remove", item: `agent:${def.id}`,
          summary: want ? `Listed ${expandHome(root.path)} in ${file} so ${def.id} loads the skills ${NAME} links there` : `Removed ${root.path} from ${file}`,
        });
      } catch (e) {
        if (!editErrors(e)) throw e;
        res.needsYou.push({
          reason_code: "skill_manifest_failed", agent: def.id,
          action: `Could not ${want ? "list" : "remove"} ${root.path} in ${file} (${(e as Error).message}), so ${def.id} ${want ? "does not load" : "still lists"} the skills ${NAME} links there. Fix the file, then sync again.`,
        });
      }
    }
  }
  return res;
}


// The manifests that still name a folder of enplace's.
export function listedManifests(registry: Record<string, AgentDef>): string[] {
  return Object.values(registry).flatMap((def) => def.skillRoots.user).filter((r) => {
    if (!r.manifest) return false;
    try {
      return editManifest(readFileSync(expandHome(r.manifest), "utf8"), r.path, false) !== undefined;
    } catch {
      return false;
    }
  }).map((r) => expandHome(r.manifest!));
}
