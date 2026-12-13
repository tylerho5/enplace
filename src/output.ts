export type Status = "applied" | "planned" | "no_change" | "refused" | "conflict";

export interface Change {
  operation: string;
  item: string;
  summary: string;
  // the policy entry as written before and after the edit; null where there is none
  entry?: { before: string | null; after: string | null };
}

export interface Effect {
  item: string;
  agent: string;
  scope: string;
  layer: string;
  before: string;
  after: string;
  state: "applied" | "planned" | "unchanged";
  reason?: string;
}

export interface Unchanged {
  items: string[];
  reason_code: string;
  reason: string;
  text?: string;
  // The agent and scope a note speaks to, where it speaks to one; not printed.
  agent?: string;
  scope?: string;
}

// Scopes of a note about places sync does not render: a repo outside search_roots, or that and a folder outside git.
export const UNDISCOVERED_SCOPE = "undiscovered";
export const OUTSIDE_SCOPE = "outside";

export interface ConflictFields {
  item: string;
  agent: string;
  scope: string;
  field: string;
  policy_source: string;
  harness_source: string;
  policy_value: string;
  harness_value: string;
}

export interface NeedsYou {
  reason_code: string;
  action: string;
  agent?: string;
  scope?: string;
  device?: string;
  conflict?: ConflictFields;
}

export interface Rendered {
  outcomes?: { item?: string; agent: string; scope: string; state: "applied" | "unchanged" | "failed" }[];
  status: Status;
  effect: Effect[];
  needsYou: NeedsYou[];
}

export interface Result {
  status: Status;
  changed: Change[];
  effect: Effect[];
  unchanged: Unchanged[];
  needsYou: NeedsYou[];
  next: string[];
  commit?: string;
  pushed?: boolean;
  changedText?: string;
  effectNote?: string;
  effectView?: "lines" | "table";
  // Internal: the exit code a plan exits with, and what the render sync actually did.
  plannedExit?: 0 | 1 | 2;
  rendered?: Rendered;
  // Set when the command did not run its checks; renders as one line instead of the five sections.
  skipped?: { reason_code: string; reason: string; pid: number | null };
}

const AGENT_LABELS: Record<string, string> = { antigravity: "Antigravity", claude: "Claude", codex: "Codex", pi: "Pi" };
export const agentLabel = (id: string) => AGENT_LABELS[id] ?? id;
const sentence = (s: string) => (s.endsWith(".") ? s : `${s}.`);
const orNothing = (parts: string[]) => (parts.length ? parts.join(" ") : "Nothing.");

function effectLine(e: Effect): string {
  const layer = e.state === "planned" ? `${e.layer}, planned` : e.layer;
  return `Effect: ${e.item} | ${agentLabel(e.agent)} x ${e.scope} | ${layer} | ${e.before} -> ${e.after}.`;
}

function effectLines(r: Result): string[] {
  if (r.effectView === "table") {
    const rows = r.effect.map((e) =>
      [e.item, agentLabel(e.agent), e.scope, e.layer, e.before, e.after, e.reason ?? ""].join(" | "),
    );
    return ["Effect:", "Item | Agent | Scope | Layer | Before | After | Reason", ...rows];
  }
  if (r.effect.length === 0) return [`Effect: ${r.effectNote ?? "None."}`];
  return r.effect.map(effectLine);
}

const indent = (label: string, text: string | null) => {
  const [first, ...rest] = (text ?? "(no entry)").split("\n");
  return [`  ${label} ${first}`, ...rest.map((l) => `          ${l}`)];
};

const entryLines = (r: Result) =>
  r.changed.flatMap((c) => (c.entry ? [...indent("before:", c.entry.before), ...indent("after: ", c.entry.after)] : []));

export function skippedResult(reason_code: string, what: string, pid: number | null): Result {
  const reason = `Another ${what}${pid === null ? "" : ` (pid ${pid})`} holds the lock, so nothing was checked or changed`;
  return {
    status: "refused", changed: [], effect: [], unchanged: [{ items: [], reason_code, reason, text: sentence(reason) }], needsYou: [], next: [],
    changedText: "Nothing.", skipped: { reason_code, reason, pid },
  };
}

export function renderText(r: Result): string {
  if (r.skipped) return `Sync skipped. ${sentence(r.skipped.reason)}
`;
  const changed = r.changedText ?? orNothing(r.changed.map((c) => sentence(c.summary)));
  const unchanged = r.unchanged.length
    ? r.unchanged.map((u) => u.text ?? u.reason).join(" ")
    : "Nothing else was in scope.";
  return [
    `Changed: ${changed}`,
    ...(r.changedText ? [] : entryLines(r)),
    ...effectLines(r),
    `Unchanged: ${unchanged}`,
    `Needs you: ${orNothing([...new Set(r.needsYou.map((n) => n.action))])}`,
    `Next: ${orNothing(r.next)}`,
  ].join("\n") + "\n";
}

// The object --json prints for a result.
export function jsonOf(r: Result) {
  return {
    status: r.status,
    changed: r.changed,
    effect: r.effect,
    unchanged: r.unchanged.map(({ items, reason_code, reason }) => ({ items, reason_code, reason })),
    needs_you: r.needsYou,
    next: r.next,
    commit: r.commit ?? null,
    pushed: r.pushed ?? null,
    ...(r.skipped ? { skipped: r.skipped } : {}),
  };
}

export function renderJson(r: Result): string {
  return JSON.stringify(jsonOf(r), null, 2);
}

export function exitCode(r: Result): 0 | 1 | 2 | 3 {
  switch (r.status) {
    case "conflict":
      return 3;
    case "refused":
      return 2;
    case "planned":
      return r.plannedExit ?? 2;
    default:
      return r.needsYou.length ? 1 : 0;
  }
}
