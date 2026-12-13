import { OUTSIDE_SCOPE, UNDISCOVERED_SCOPE, type NeedsYou, type Unchanged } from "../../src/output.js";

// The notes that tell the user an item may not reach an agent the way its entry says: a Needs-you naming a missing
// lever, or an Unchanged note about a path enplace is not allowed to touch.
export const REPORTED = new Set([
  "tracked_path", "tracked_config", "tracked_check_failed", "tracked_settings", "cannot_enforce", "reach_gap", "no_local_lever",
  "pi_untrusted", "codex_untrusted", "skill_missing", "no_agent_root",
  "personal_copy_unreachable", "policy_invalid",
]);

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whether a note's text names the item: the bare name as a whole word or path segment, as in skill:<name> or mcp:<name>.
export const names = (text: string, name: string) => new RegExp(`(^|[^\\w-])${escape(name)}($|[^\\w-])`).test(text);

// Notes about a folder the agent will not read, which name the agent and scope but no item, and the kinds of item
// they explain: Pi ignores every project resource of an untrusted folder, Codex only its .codex/config.toml.
const FOLDER_WIDE: Record<string, string[]> = { pi_untrusted: ["skills", "mcp"], codex_untrusted: ["mcp"] };

export interface Notes {
  needsYou: Pick<NeedsYou, "reason_code" | "action" | "agent" | "scope">[];
  unchanged: Pick<Unchanged, "reason_code" | "items" | "agent" | "scope">[];
}

// The cell a note may also cover without naming the item: the agent, the repo it runs in (null outside a repo),
// whether sync renders that place (a checkout it discovers) and the item's kind.
export interface Cell {
  agent: string;
  repo: string | null;
  discovered: boolean;
  kind: "skills" | "mcp";
}

// Whether a note's scope takes in the cell: a repo scope only that repo, the scopes of places sync does not render
// only such places, and user scope or none every place.
function inScope(scope: string | undefined, cell: Cell): boolean {
  if (scope?.startsWith("repo:")) return scope === `repo:${cell.repo}`;
  if (scope === OUTSIDE_SCOPE) return !cell.discovered;
  if (scope === UNDISCOVERED_SCOPE) return !cell.discovered && cell.repo !== null;
  return true;
}

// The reason codes of the notes about the item; `all` keeps codes outside REPORTED too.
export function reportsOf(run: Notes, name: string, all = false, cell?: Cell): string[] {
  const keep = (code: string) => all || REPORTED.has(code);
  // A note that names an agent or a scope speaks only to that agent and scope; one that names neither speaks to all.
  const reaches = (n: { agent?: string; scope?: string }) =>
    !cell || ((!n.agent || n.agent === cell.agent) && inScope(n.scope, cell));
  const about = (n: Notes["needsYou"][number]) =>
    reaches(n) && (names(n.action, name) || (!!cell && !!FOLDER_WIDE[n.reason_code]?.includes(cell.kind) && n.agent === cell.agent && cell.repo !== null && n.scope === `repo:${cell.repo}`));
  const codes = [
    ...run.needsYou.filter((n) => keep(n.reason_code) && about(n)).map((n) => n.reason_code),
    ...run.unchanged.filter((u) => keep(u.reason_code) && reaches(u) && u.items.some((i) => names(i, name))).map((u) => u.reason_code),
  ];
  return [...new Set(codes)].sort();
}
