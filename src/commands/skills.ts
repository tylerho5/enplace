import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { expandHome, listLibrary } from "../device.js";
import { adopt, frontmatterAuthor, isSkillDir, userScopeTracked } from "../intake.js";
import { NAME, POLICY_FILE } from "../name.js";
import { agentLabel, type Effect, type Result } from "../output.js";
import { defineItem, setReach } from "../policy/edit.js";
import { everywhere, give } from "../policy/reach.js";
import { appendJournal, utc } from "../journal.js";
import { realOr } from "../sync.js";
import { commitAndRender, mutate, propose, refineConfig } from "./change.js";
import { EVERYWHERE, closest, commandLine, externalOf, listText, note, needs, policyUnchanged, refused, result, unknown, type Invocation } from "./common.js";
import { isResolved, resolveTarget, type TargetFlags } from "./items.js";

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function newSkill(inv: Invocation, name: string, f: TargetFlags): Promise<Result> {
  return propose(inv, async (ws) => {
    if (!SAFE_NAME.test(name)) {
      return refused("unsafe_skill_name", {
        effectNote: "None. Nothing was created.", unchanged: `"${name}" cannot be used as a library folder name`,
        needs: "Choose a name of letters, digits, dots, dashes and underscores", next: "Retry with that name",
      });
    }
    const dir = join(ws.repo, name);
    const existing = ws.library.get(name) ?? (existsSync(dir) ? dir : null);
    if (existing) {
      return refused("skill_exists", {
        effectNote: "None. Nothing was created.", unchanged: `${existing} already exists. ${NAME} created nothing`,
        needs: "Choose another name, or edit the existing skill", next: `Edit ${join(existing, "SKILL.md")}`,
      });
    }
    const t = await resolveTarget(ws, f);
    if (!isResolved(t)) return t;
    const item = `skill:${name}`;
    let created = false;
    return {
      op: "new", summary: `Created ${item} in the library. Gave ${item} to ${t.label}`, items: [item], targets: [t.target],
      targetAgents: t.target.agents ?? undefined, ask: { verb: "give", items: [item] }, libraryExtra: [name], skipPlan: true, paths: [name],
      entry: item,
      edit: (text) => setReach(text, item, give(undefined, t.target)),
      beforeWrite: () => {
        mkdirSync(dir);
        created = true;
        writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Describe what this skill does and when an agent should use it.\n---\n`);
      },
      undo: () => {
        if (created) rmSync(dir, { recursive: true, force: true });
      },
      decorate: (r) => ({
        ...r,
        changed: [
          { operation: "new", item, summary: `Created ${item} in the library` },
          { ...r.changed[0]!, operation: "give", item, summary: `Gave ${item} to ${t.label}` },
        ],
        next: [`Write the description and body in ${join(dir, "SKILL.md")}.`],
      }),
    };
  });
}

export function retire(inv: Invocation, input: string): Promise<Result> {
  return propose(inv, (ws) => {
    const name = input.replace(/^skill:/, "");
    const item = `skill:${name}`;
    if (!ws.library.has(name) && !(name in ws.policy.skills)) {
      return unknown("item", item, closest(item, [...ws.library.keys()].map((s) => `skill:${s}`)));
    }
    const current = ws.policy.skills[name] ?? {};
    const all = EVERYWHERE;
    if (current.lifecycle === "retired") {
      return {
        op: "retire", summary: "", items: [item], targets: [all], edit: (text) => text,
        alreadyText: () => `${item} is already retired${current.since ? ` since ${current.since}` : ""}. Nothing was written`,
      };
    }
    const since = (inv.deps.clock ?? (() => new Date()))().toISOString().slice(0, 10);
    const copies = [
      ...Object.entries(ws.policy.exports).filter(([, skills]) => name in skills).map(([repo]) => repo),
      ...Object.entries(externalOf(ws)).filter(([k, e]) => k.startsWith("repo-skills:") && e.provides.includes(item)).map(([k]) => k.slice("repo-skills:".length)),
    ];
    const servers = Object.entries(ws.policy.mcp).filter(([, d]) => d.skills?.includes(name)).map(([m]) => `mcp:${m}`);
    return {
      op: "retire", summary: `Retired ${item} and removed its managed links`, items: [item], targets: [all],
      // A retired skill takes no reach keys.
      edit: (text) => setReach(defineItem(text, item, { ...current, lifecycle: "retired", since }), item, everywhere()),
      decorate: (r) => copies.length
        ? {
          ...r,
          unchanged: [note("tracked_copy_remains", `${listText(copies)}’s tracked copy. ${NAME} does not edit team-committed skills`)],
          needsYou: [needs("tracked_copy_remains", "Remove the tracked copy through repo review"), ...r.needsYou],
          next: [`Open the removal change in ${listText(copies)}.`],
        }
        : {
          ...r,
          unchanged: [servers.length
            ? note("retire_skill_only", `${listText(servers)}. This change retires only the skill`, servers)
            : note("retire_keeps_source", `The library folder of ${item}. Retiring keeps the source`)],
        },
    };
  });
}

export function adoptPath(inv: Invocation, input: string): Promise<Result> {
  return mutate(inv, async (ws) => {
    const path = resolve(inv.deps.cwd ?? process.cwd(), input);
    const none = "None. Nothing was adopted.";
    if (!(await isSkillDir(path))) {
      return refused("not_a_skill", {
        effectNote: none, unchanged: `${path} is not a skill folder with a SKILL.md`,
        needs: "Point adopt at the folder that holds SKILL.md", next: `Run ${NAME} adopt with that folder`,
      });
    }
    const tracked = await userScopeTracked(path, ws.repo);
    if (tracked !== "untracked") {
      return refused(tracked === "tracked" ? "tracked_folder" : "tracked_check_failed", {
        effectNote: none,
        unchanged: tracked === "tracked" ? `${path} is tracked by git. ${NAME} does not adopt team-committed skills` : `Could not check whether ${path} is tracked by git`,
        needs: tracked === "tracked" ? "Leave it in its repo, or move it out through repo review" : "Fix the checkout that holds it",
        next: "Retry after that",
      });
    }
    const name = basename(path);
    const item = `skill:${name}`;
    if (ws.library.has(name)) {
      return refused("intake_collision", {
        effectNote: none, unchanged: `${path} has the same name as ${ws.library.get(name)} in the library`,
        needs: "Rename or remove one of them", next: `Retry ${NAME} adopt after that`,
      });
    }
    const parent = realOr(dirname(path));
    const agents = ws.agents.filter((a) => ws.registry[a]!.skillRoots.user.some((r) => realOr(expandHome(r.path)) === parent));
    const labels = agents.length ? listText(agents.map(agentLabel)) : "this device";
    const effect = (state: Effect["state"]): Effect[] => (agents.length ? agents : ["all"]).map((agent) => ({
      item, agent, scope: "user", layer: "source", before: "harness folder", after: "library link", state,
    }));
    if (inv.flags.dryRun) {
      return result("planned", {
        changedText: "Nothing. This is a dry run.", effect: effect("planned"),
        unchanged: [note("dry_run", `The skill folder and ${POLICY_FILE}. --dry-run writes nothing`)],
        next: [commandLine(inv.argv.filter((a) => a !== "--dry-run"))],
      });
    }
    const r = await adopt(
      { kind: "adopt", name, path, agents, ...(frontmatterAuthor(path) ? { author: frontmatterAuthor(path)! } : {}) },
      ws.repo, ws.text, { settle: false, link: { prefer: ws.device.linkKind }, beforeWrite: () => !policyUnchanged(ws) },
    );
    if (!r.changed.some((c) => c.operation === "adopt")) {
      const why = r.needsYou[0] ?? needs("adopt_failed", `${path} was not adopted`);
      return refused(why.reason_code, { effectNote: none, unchanged: why.action, needs: "Fix the cause", next: `Retry ${NAME} adopt` });
    }
    const dest = listLibrary(ws.repo).get(name) ?? join(ws.repo, name);
    const rows = effect("applied");
    const blocked = (() => {
      try {
        const ts = utc((inv.deps.clock ?? (() => new Date()))());
        return appendJournal(rows.map((e) => ({ timestamp: ts, event: "applied" as const, item: e.item, agent: e.agent, scope: e.scope, layer: e.layer, before: e.before, after: e.after, reason_code: null })));
      } catch {
        return null;
      }
    })();
    const base = result("applied", {
      changed: [{ operation: "adopt", item, summary: `Adopted ${item} from ${labels} into the library` }],
      effect: rows,
      unchanged: [note("adoption_keeps_both", `The skill content and ${labels} selection. Adoption keeps both`)],
      needsYou: blocked ? [...r.needsYou, blocked] : r.needsYou,
      next: ["Edit the library copy to update this skill."],
    });
    return refineConfig(await commitAndRender(inv, ws, `${NAME}: adopt ${item}`, [relative(ws.repo, dest).split(sep).join("/")], base));
  });
}
