#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { failed } from "./commands/change.js";
import type { Approval } from "./commands/approval.js";
import type { Invocation } from "./commands/common.js";
import { importCommand } from "./commands/import.js";
import { ignoreCommand } from "./commands/ignore.js";
import { fmtCommand } from "./commands/fmt.js";
import { groupCommand, reachCommand, revoke } from "./commands/items.js";
import { mcpSet } from "./commands/mcp.js";
import { explainCommand, exportPatchCommand, formatEvents, logCommand, matrixCommand, statusCommand, syncCommand } from "./commands/query.js";
import { loginCommand, restoreCommand } from "./commands/login.js";
import { takeOverCommand } from "./commands/takeover.js";
import { parkCommand } from "./commands/park.js";
import { secretSet } from "./commands/secret.js";
import { adoptPath, newSkill, retire } from "./commands/skills.js";
import { sourceAdd, sourceDiff, sourceRemove, sourceSetMode, sourceSwitch, sourceUpdate } from "./commands/sources.js";
import { gitHook, gitHookBounded } from "./hooks/git.js";
import { CHECKOUT_FLAG, installedLaunch } from "./hooks/launch.js";
import { watchMain } from "./hooks/watch.js";
import { installDevice } from "./install.js";
import { uninstallDevice } from "./uninstall.js";
import { checkStore } from "./memory/check.js";
import { memoryConflictsList, memoryConflictsResolve, memoryConflictsShow, memoryRm } from "./memory/conflicts.js";
import { memoryInstall } from "./memory/install.js";
import { memoryInstructionsAdd, memoryInstructionsList, memoryInstructionsRemove } from "./memory/instructions.js";
import { filesAdd, filesList, filesRemove } from "./memory/files-cli.js";
import { isReady, memoryReady } from "./memory/ready.js";
import { memoryDeleted, memoryRestore } from "./memory/deleted-cli.js";
import { memoryStatus, type MemoryStatus } from "./memory/status.js";
import { memorySync } from "./memory/sync.js";
import { NAME } from "./name.js";
import { exitCode, renderJson, renderText, type Result } from "./output.js";
import { pinDeviceHomes } from "./device.js";
import { sync, type SyncDeps } from "./sync.js";
import { packageVersion } from "./version.js";

export interface RunOutput {
  code: number;
  stdout: string;
  stderr: string;
  page?: boolean;
}

interface Printed {
  result: Result;
  lines?: string[];
  json?: Record<string, unknown>;
  page?: boolean;
}

type Opts = Record<string, unknown>;
type Handler = (inv: Invocation, args: string[], opts: Opts) => Promise<Result | Printed>;

interface CommandSpec {
  name: string;
  description: string;
  args?: string;
  options?: [string, string, "list"?][];
  subcommands?: CommandSpec[];
  handler?: Handler;
  raw?: (args: string[], deps: SyncDeps, opts: Opts) => Promise<void>;
  hidden?: boolean;
}

const TARGET: CommandSpec["options"] = [
  ["--agent <id>", "An agent; repeat for more", "list"],
  ["--repo <repo>", "A repo by folder name, URL or checkout path, a [groups] name, or user; repeat for more", "list"],
];

const targets = (o: Opts) => ({ agent: o.agent as string[], repo: o.repo as string[] });

const verb = (v: "give" | "only" | "deny"): Handler => (inv, [item], o) => reachCommand(inv, v, item!, { ...targets(o), repoCopy: !!o.repoCopy });

// Each background trigger is off until its flag is given; --no-<flag> turns it back off.
const TRIGGER_FLAGS: CommandSpec["options"] = [
  ["--timer", "Sync every 20 minutes in the background"],
  ["--no-timer", "Remove the 20-minute background sync"],
  ["--watch", "Run the watcher: sync on config and skill edits and soon after a remote push"],
  ["--no-watch", "Stop and remove the watcher"],
  ["--git-hooks", "Add post-checkout and post-merge hooks to checkouts under search_roots"],
  ["--no-git-hooks", "Remove enplace's post-checkout and post-merge hooks"],
  ["--serve", "Keep the dashboard server running in the background"],
  ["--no-serve", "Stop and remove the background dashboard server"],
];

const installHandler: Handler = (inv, [url], o) => installDevice({
  repoUrl: url!, dryRun: inv.flags.dryRun,
  triggers: {
    timer: o.timer as boolean | undefined, watch: o.watch as boolean | undefined, gitHooks: o.gitHooks as boolean | undefined, serve: o.serve as boolean | undefined,
  },
}, inv.deps);

// Install, sync, status and conflicts run every store, memory and files alike, so both commands carry them.
const SYNC_COMMANDS: CommandSpec[] = [
  { name: "install", args: "<repo-url>", description: "Clone the sync repo, join this device to it and start syncing", handler: (inv, [url]) => memoryInstall({ repoUrl: url!, dryRun: inv.flags.dryRun }, inv.deps) },
  { name: "sync", description: "Run one sync pass over every store", handler: (inv) => memorySync(inv.deps) },
  {
    name: "status", description: "Show stores, held memory, unresolved folders and conflict copies",
    handler: async (inv) => {
      const { lastSync, stores, pending, held, conflicts, deleted, ...result } = (await memoryStatus(inv.deps)) as Result & Partial<MemoryStatus>;
      return { result, json: stores ? { lastSync, stores, pending, held, conflicts, deleted } : {} };
    },
  },
  {
    name: "check-store", args: "<id>", options: [["--config <path>", "Check a memory.toml before installing, instead of the installed repo's"]],
    description: "Show how a store's spec resolves its folders and files, and write nothing",
    handler: async (inv, [id], o) => {
      const { folders, ...result } = await checkStore(id!, inv.deps, o.config as string | undefined);
      return { result, json: folders ? { folders } : {} };
    },
  },
  {
    name: "conflicts",
    description: "Inspect and settle conflict copies",
    subcommands: [
      {
        name: "list", description: "List conflict copies and the live file each one was displaced from",
        handler: async (inv) => {
          const { conflicts, ...result } = await memoryConflictsList(inv.deps);
          return { result, json: conflicts ? { conflicts } : {} };
        },
      },
      {
        name: "show", args: "<conflict>", description: "Show a conflict copy against its live file",
        handler: async (inv, [conflict]) => {
          const value = await memoryConflictsShow(conflict!, inv.deps);
          return "result" in value ? { result: value.result, lines: value.lines, json: value.json } : value;
        },
      },
      {
        name: "resolve", args: "<conflict>", description: "Settle a conflict copy: keep the live file or the copy, or write merged content, then sync",
        options: [["--keep <side>", "Keep live or copy"], ["--from <file>", "Write merged content from a file, or - for stdin"]],
        handler: (inv, [conflict], o) => memoryConflictsResolve(conflict!, { keep: o.keep as string | undefined, from: o.from as string | undefined, dryRun: inv.flags.dryRun }, inv.deps),
      },
    ],
  },
  {
    name: "deleted", options: [["--all", "List every recorded deletion, not only the last 30 days"]],
    description: "List files deleted on every device, newest first",
    handler: async (inv, _args, o) => {
      const { deleted, ...result } = await memoryDeleted({ all: !!o.all }, inv.deps);
      return { result, json: deleted ? { deleted } : {} };
    },
  },
  {
    name: "restore", args: "<path>", description: "Bring a deleted file, or every deleted file in a folder, back on every device",
    handler: (inv, [path]) => memoryRestore(path!, { dryRun: inv.flags.dryRun }, inv.deps),
  },
  {
    name: "rm", args: "<path>", description: "Remove a synced file or project folder from the sync repo and sync the deletion everywhere",
    handler: (inv, [path]) => memoryRm(path!, { dryRun: inv.flags.dryRun, yes: inv.flags.yes }, inv.deps),
  },
];

const COMMANDS: CommandSpec[] = [
  {
    name: "give", args: "<item>", description: "Widen an item's entry to agents in a scope", handler: verb("give"),
    options: [...TARGET!, ["--repo-copy", "Use the repo's own copy where a repo ships the item, instead of yours"]],
  },
  { name: "only", args: "<item>", options: TARGET, description: "Narrow an item's entry to the named agents and scopes", handler: verb("only") },
  { name: "deny", args: "<item>", options: TARGET, description: "Take agents in a scope out of an item's entry", handler: verb("deny") },
  { name: "revoke", args: "<item>", description: "Remove an item's entry, which leaves the item unmanaged", handler: (inv, [item]) => revoke(inv, item!) },
  { name: "fmt", description: "Sort the policy's tables and entries and drop empty rectangles", handler: (inv) => fmtCommand(inv) },
  ...(["ignore", "unignore"] as const).map((mode): CommandSpec => ({
    name: mode, args: "<item>", options: [["--agent <id>", "An agent; repeat for more", "list"]],
    description: mode === "ignore" ? "Leave an MCP server to the agent: capture skips it and render stops owning it" : "Take an MCP server off an agent's ignore list",
    handler: (inv, [item], o) => ignoreCommand(inv, mode, item!, o.agent as string[]),
  })),
  {
    name: "mcp",
    description: "Define MCP servers",
    subcommands: [
      {
        name: "set", args: "<name> [command...]",
        description: "Create or update an MCP server: a command after --, or --url for a remote server",
        options: [
          ...TARGET!,
          ["--env <name>", "A credential name the server reads; repeat for more", "list"],
          ["--sensitive", "Mark the server sensitive, so it needs named repos"],
          ["--no-sensitive", "Take the sensitive mark off"],
          ["--url <url>", "The server's URL, for a remote server"],
          ["--oauth", "Sign the remote server in with OAuth"],
          ["--client-id <id>", "The OAuth client id"],
          ["--callback-port <n>", "The OAuth callback port"],
          ["--scope <scope>", "An OAuth scope; repeat for more", "list"],
          ["--client-secret <name>", "The credential name that holds the OAuth client secret"],
        ],
        handler: (inv, [name, ...command], o) => mcpSet(inv, name!, {
          command, url: o.url as string | undefined, oauth: !!o.oauth, clientId: o.clientId as string | undefined,
          callbackPort: o.callbackPort as string | undefined, scope: o.scope as string[], clientSecret: o.clientSecret as string | undefined,
          env: o.env as string[], sensitive: o.sensitive as boolean | undefined, agent: o.agent as string[], repo: o.repo as string[],
        }),
      },
    ],
  },
  { name: "new", args: "<skill>", options: TARGET, description: "Create a skill in the library", handler: (inv, [name], o) => newSkill(inv, name!, targets(o)) },
  { name: "adopt", args: "<path>", description: "Adopt a skill folder into the library", handler: (inv, [path]) => adoptPath(inv, path!) },
  { name: "retire", args: "<skill>", description: "Retire a skill and remove its managed links", handler: (inv, [name]) => retire(inv, name!) },
  { name: "install", args: "<repo-url>", description: "Set up this device from your skills repo", options: TRIGGER_FLAGS, handler: installHandler },
  {
    name: "group",
    description: "Manage named repo groups that entries can name in repos",
    subcommands: [
      ...(["add", "edit"] as const).map((mode): CommandSpec => ({
        name: mode, args: "<name>", description: `${mode === "add" ? "Add" : "Edit"} a group`,
        options: [["--repos <list>", "Comma-separated repos", "list"]],
        handler: (inv, [name], o) => groupCommand(inv, mode, name!, o.repos as string[]),
      })),
      { name: "remove", args: "<name>", description: "Remove a group no entry names", handler: (inv, [name]) => groupCommand(inv, "remove", name!) },
    ],
  },
  { name: "sync", description: "Pull, adopt, capture, render and push", options: [["--here", "Sync only the current repo"]], handler: (inv, _a, o) => syncCommand(inv, !!o.here) },
  {
    name: "export-patch", args: "<skill>", options: [["--repo <name>", "The repo holding the exported copy"]],
    description: "Print the patch that brings an exported copy up to the library master",
    handler: async (inv, [skill], o) => {
      const value = await exportPatchCommand(inv, skill!, { repo: o.repo as string | undefined });
      return "result" in value ? { result: value.result, lines: [value.patch], json: { patch: value.patch } } : value;
    },
  },
  { name: "status", description: "Check rendered config against the policy", handler: (inv) => statusCommand(inv) },
  {
    name: "park", args: "[files...]", options: [["--all", "Every overlay on this device"], ["--undo", "Let parked overlays return at the next sync"]],
    description: "Take enplace's edits out of tracked files so git sees them again. A file you took over keeps your local edit and flag, so parking it does not unblock a pull; sync --here does",
    handler: (inv, files, o) => parkCommand(inv, files, { all: !!o.all, undo: !!o.undo }),
  },
  {
    name: "take-over", args: "<files...>", options: [["--undo", "Hand the files back, keeping your local edit"]],
    description: "Let enplace edit tracked files you marked skip-worktree, keeping your local edit",
    handler: (inv, files, o) => takeOverCommand(inv, files, { undo: !!o.undo }),
  },
  {
    name: "login", args: "<server>", options: [["--agent <id>", "An agent; repeat for more", "list"], ["--no-browser", "Print the sign-in URL instead of opening a browser"]],
    description: "Sign an MCP server in for each agent it is given to", handler: (inv, [server], o) => loginCommand(inv, server!, { agent: o.agent as string[], noBrowser: o.browser === false }),
  },
  {
    name: "restore", args: "<server>", options: [["--agent <id>", "An agent; repeat for more", "list"]],
    description: "Bring back an MCP server an agent removed on this device", handler: (inv, [server], o) => restoreCommand(inv, server!, { agent: o.agent as string[] }),
  },
  {
    name: "explain", args: "<item>", options: [["--repo <name>", "The repo to explain"], ["--agent <id>", "An agent; repeat for more", "list"]],
    description: "Explain why an item resolves the way it does", handler: (inv, [item], o) => explainCommand(inv, item!, { agent: o.agent as string[], repo: o.repo as string | undefined }),
  },
  {
    name: "matrix", options: [["--repo <name>", "Show every agent in one repo"], ["--agent <id>", "Show one agent in every repo"]],
    description: "Show every item by agent and scope", handler: (inv, _a, o) => matrixCommand(inv, { agent: o.agent as string | undefined, repo: o.repo as string | undefined }),
  },
  {
    name: "log", options: [["--since <date>", "Only events at or after this time"]], description: "Show recent events",
    handler: async (_inv, _a, o) => {
      const { result, events } = await logCommand(o.since as string | undefined);
      return { result, lines: formatEvents(events), json: { events } };
    },
  },
  {
    name: "import", options: [["--force", "Replace an existing policy file"]],
    description: "Write a first policy from this machine's current state", handler: (inv, _a, o) => importCommand(inv, !!o.force),
  },
  {
    name: "uninstall", options: [["--purge", "Also remove the skill links, MCP entries and plugins enplace owns in agent configs"]],
    description: "Remove everything enplace set up on this device",
    handler: (inv, _a, o) => uninstallDevice({ purge: !!o.purge, dryRun: inv.flags.dryRun, yes: inv.flags.yes }, inv.deps),
  },
  { name: "install-device", args: "<repo-url>", description: "Set up this device from your skills repo", options: TRIGGER_FLAGS, handler: installHandler },
  {
    name: "source",
    description: "Manage upstream skill sources",
    subcommands: [
      {
        name: "add", args: "<alias> <repo>", description: "Pin an upstream repo as a source and give it to every agent",
        options: [
          ["--ref <branch>", "The branch to follow (default main)"],
          ["--path <subpath>", "The folder that holds skills (default skills)"],
          ["--mode <agent=mode>", "flat or native for one agent; repeat for more", "list"],
          ["--native <agent=id>", "The agent's own id for the source, to recognize an existing install; repeat for more", "list"],
          ["--pick <skill>", "Take only this skill; repeat for more", "list"],
          ["--adopt", "Take over an existing native install of the source"],
          ["--follow", "Move the pin to the branch head on every sync"],
        ],
        handler: (inv, [alias, repo], o) => sourceAdd(inv, alias!, repo!, {
          ref: o.ref as string | undefined, path: o.path as string | undefined, mode: o.mode as string[], native: o.native as string[],
          pick: o.pick as string[], adopt: !!o.adopt, follow: !!o.follow,
        }),
      },
      { name: "remove", args: "<alias>", description: "Drop a source and its entry", handler: (inv, [alias]) => sourceRemove(inv, alias!) },
      { name: "on", args: "<alias>", description: "Turn a source on for every agent", handler: (inv, [alias]) => sourceSwitch(inv, alias!, true) },
      { name: "off", args: "<alias>", description: "Turn a source off for every agent", handler: (inv, [alias]) => sourceSwitch(inv, alias!, false) },
      {
        name: "mode", args: "<alias>", description: "Change how agents take a source",
        options: [
          ["--mode <agent=mode>", "flat or native for one agent; repeat for more", "list"],
          ["--native <agent=id>", "The agent's own id for the source, to recognize an existing install; repeat for more", "list"],
          ["--adopt", "Take over an existing native install of the source"],
        ],
        handler: (inv, [alias], o) => sourceSetMode(inv, alias!, { mode: o.mode as string[], native: o.native as string[], adopt: !!o.adopt }),
      },
      {
        name: "update", args: "<alias>",
        options: [
          ["--to <sha>", "Move to this commit instead of the branch head; stops following"],
          ["--follow", "Move to the branch head now and on every sync"],
          ["--no-follow", "Stop following the branch; the pin stays unless --to moves it"],
        ],
        description: "Move a source's pin", handler: (inv, [alias], o) => sourceUpdate(inv, alias!, { to: o.to as string | undefined, follow: o.follow as boolean | undefined }),
      },
      {
        name: "diff", args: "<alias>", description: "Show what changed upstream since the pin",
        handler: async (inv, [alias]) => {
          const value = await sourceDiff(inv, alias!);
          return "result" in value ? { result: value.result, lines: value.lines, json: { ...value.json }, page: value.page } : value;
        },
      },
    ],
  },
  {
    name: "secret",
    description: "Manage credentials in this device's credential store",
    subcommands: [
      {
        name: "set", args: "<name>",
        description: "Store a credential the policy names, reading the value from stdin or a hidden prompt",
        handler: (inv, [name]) => secretSet(inv, name!, { dryRun: inv.flags.dryRun, yes: inv.flags.yes }),
      },
    ],
  },
  {
    name: "files",
    description: "Sync files and folders you choose between devices; the sync commands are the same as under memory",
    subcommands: [
      ...SYNC_COMMANDS,
      {
        name: "list", description: "List the paths that sync, under home (~) and per project",
        handler: async () => {
          const { files, ...result } = await filesList();
          return { result, json: files ? { files } : {} };
        },
      },
      {
        name: "add", args: "<paths...>",
        description: "Sync a file, or every file under a folder: inside a git checkout for that project only, elsewhere under home on every device",
        handler: (inv, paths) => filesAdd(paths, { dryRun: inv.flags.dryRun }, inv.deps),
      },
      {
        name: "remove", args: "<paths...>",
        description: "Stop syncing these paths; files already synced stay where they are",
        handler: (inv, paths) => filesRemove(paths, { dryRun: inv.flags.dryRun }, inv.deps),
      },
    ],
  },
  {
    name: "memory",
    description: "Sync agent memory between devices; the sync commands are the same as under files",
    subcommands: [
      ...SYNC_COMMANDS,
      {
        name: "instructions",
        description: "Manage registered instruction files synced across devices",
        subcommands: [
          {
            name: "list",
            description: "List built-in and user-registered instruction file definitions",
            handler: async (inv) => {
              const { instructions, ...result } = await memoryInstructionsList(inv.deps);
              return { result, json: instructions ? { instructions } : {} };
            },
          },
          {
            name: "add",
            args: "<id>",
            description: "Register or update an agent's proprietary instruction files in memory.toml",
            options: [
              ["--user-dir <dir>", "User-scope folder template (~, {home}, or {env:NAME|fallback})"],
              ["--user-file <file>", "User-scope relative file inside --user-dir; repeat for more", "list"],
              ["--project-file <file>", "Project-scope relative file inside each checkout; repeat for more", "list"],
              ["--disabled", "Disable instruction syncing for this agent id"],
            ],
            handler: (inv, [id], o) => memoryInstructionsAdd(id!, {
              userDir: o.userDir as string | undefined,
              userFiles: o.userFile as string[],
              projectFiles: o.projectFile as string[],
              disabled: !!o.disabled,
              dryRun: inv.flags.dryRun,
            }, inv.deps),
          },
          {
            name: "remove",
            args: "<id>",
            description: "Remove a [instructions.<id>] entry from memory.toml",
            handler: (inv, [id]) => memoryInstructionsRemove(id!, { dryRun: inv.flags.dryRun }, inv.deps),
          },
        ],
      },
    ],
  },
  {
    name: "serve", description: "Serve the dashboard: loopback here, every interface on the [dashboard] hub",
    options: [["--host <addr>", "The address to listen on"], ["--port <n>", "The port to listen on"]],
    raw: async (_a, deps, o) => (await import("./dashboard/cli.js")).serveCommand(deps, runResult, o),
  },
  {
    name: "ui", description: "Open the dashboard: the hub's, or this device's, which it starts when none answers",
    options: [["--print", "Print the dashboard URL instead of opening it"], ["--port <n>", "The port of this device's dashboard"]],
    raw: async (_a, deps, o) => (await import("./dashboard/cli.js")).uiCommand(deps, runResult, o),
  },
  { name: "watch", description: "Watch agent config and skill folders and sync on change", raw: (_a, deps) => watchMain(deps) },
  { name: "hook", args: "[args...]", description: "Entry point for agent and git hooks", hidden: true, raw: hook },
];

// Never fails and prints nothing: agents and git wait on this.
async function hook([kind, ...rest]: string[], deps: SyncDeps): Promise<void> {
  if ((deps.env ?? process.env).ENPLACE_NO_SYNC === "1") return;
  const cwd = deps.cwd ?? process.cwd();
  try {
    if (kind === "git") {
      // Bounded: a slow render must not hold `git worktree add` past the hook budget.
      await gitHookBounded(rest, cwd, deps.env, { launch: deps.launch ?? installedLaunch() });
    } else if (kind === "git-render") {
      await gitHook(rest, cwd, deps.env);
    } else if (kind === "sync") {
      const at = rest[0] === CHECKOUT_FLAG ? rest[1] : undefined;
      const jobs: Promise<unknown>[] = [sync({ scope: "all", quiet: true, withCwd: !!at }, at ? { ...deps, cwd: at } : deps)];
      if (isReady(memoryReady())) jobs.push(memorySync(deps));
      await Promise.allSettled(jobs);
    }
    // A session hook an earlier build wrote still calls `hook <agent>` until a sync removes it, so it does nothing.
    // agy reads a JSON object from every hook's stdout.
    else if (kind === "antigravity") process.stdout.write("{}");
  } catch {
    // a hook never reports failure; status shows what the last sync did
  }
}

const collect = (v: string, prev: string[] = []) => [...prev, v];

// What a command returned, for a caller that wants the result itself rather than its printed text.
export interface RunResult {
  code: number;
  // null for a usage error or a raw command, which print without a Result
  result: Result | null;
  // fields a command adds to its --json output beside the result's own
  extra: Record<string, unknown>;
  // a plan that exits 2 until it is run again with --yes
  needsYes: boolean;
  stderr: string;
  // the digest of the plan the command computed, which a later run's expect must match for it to write
  planDigest?: string;
}

export async function run(argv: string[], deps: SyncDeps = {}): Promise<RunOutput> {
  return (await execute(argv, deps)).out;
}

// expect makes a write that can need --yes run only if its plan, computed after the pull, digests to expect.
export async function runResult(argv: string[], deps: SyncDeps = {}, o: { expect?: string } = {}): Promise<RunResult> {
  let planDigest: string | undefined;
  const approval: Approval = { ...(o.expect !== undefined ? { expect: o.expect } : {}), seen: (d) => void (planDigest = d) };
  const { out, printed } = await execute(argv, deps, approval);
  const result = printed?.result ?? null;
  return {
    code: out.code, result, extra: printed?.json ?? {}, needsYes: result?.status === "planned" && out.code === 2, stderr: out.stderr,
    ...(planDigest ? { planDigest } : {}),
  };
}

async function execute(argv: string[], deps: SyncDeps, approval?: Approval): Promise<{ out: RunOutput; printed: Printed | null }> {
  // A run started from another account's session must see the device's agent homes, as the watcher does.
  pinDeviceHomes(process.env, deps.env);
  let printed: Printed | null = null;
  let stdout = "";
  let stderr = "";
  let code = 0;
  let page = false;
  const program = new Command(NAME)
    .description("Declarative skills and MCP configuration for coding agents")
    .version(packageVersion())
    .exitOverride()
    .configureOutput({ writeOut: (s) => { stdout += s; }, writeErr: (s) => { stderr += s; } });

  const declare = (parent: Command, spec: CommandSpec) => {
    const cmd = parent.command(spec.name, { hidden: !!spec.hidden }).description(spec.description);
    if (spec.subcommands) {
      for (const sub of spec.subcommands) declare(cmd, sub);
      return;
    }
    if (spec.args) cmd.arguments(spec.args);
    for (const [flags, desc, kind] of spec.options ?? []) {
      if (kind === "list") cmd.option(flags, desc, collect, []);
      else cmd.option(flags, desc);
    }
    if (spec.raw) {
      const raw = spec.raw;
      cmd.allowUnknownOption().action(async (...params: unknown[]) => {
        const args = params.slice(0, cmd.registeredArguments.length).flat().filter((a): a is string => typeof a === "string");
        try {
          await raw(args, deps, cmd.opts());
        } catch (e) {
          stderr += `${NAME} ${spec.name}: ${e instanceof Error ? e.message : String(e)}\n`;
          code = 2;
        }
      });
      return;
    }
    cmd.option("--json", "Print the result as JSON").option("--dry-run", "Show the planned effects and write nothing").option("--yes", "Confirm a plan");
    cmd.action(async (...params: unknown[]) => {
      const opts = cmd.opts();
      const args = params.slice(0, cmd.registeredArguments.length).flat().filter((a): a is string => typeof a === "string");
      if (!spec.handler) {
        stderr += `${NAME} ${spec.name}: not implemented yet\n`;
        code = 2;
        return;
      }
      const inv: Invocation = { argv, flags: { json: !!opts.json, dryRun: !!opts.dryRun, yes: !!opts.yes }, deps, ...(approval ? { approval } : {}) };
      let out: Result | Printed;
      try {
        out = await spec.handler(inv, args, opts);
      } catch (e) {
        out = failed(e);
      }
      const p: Printed = "result" in out ? out : { result: out };
      printed = p;
      stdout += inv.flags.json
        ? `${JSON.stringify({ ...JSON.parse(renderJson(p.result)), ...(p.json ?? {}) }, null, 2)}\n`
        : renderText(p.result) + (p.lines?.length ? `${p.lines.join("\n")}\n` : "");
      code = exitCode(p.result);
      page = !!p.page && !inv.flags.json;
    });
  };
  for (const spec of COMMANDS) declare(program, spec);

  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (e) {
    if (e instanceof CommanderError) return { out: { code: e.exitCode === 0 ? 0 : 2, stdout, stderr }, printed };
    throw e;
  }
  return { out: { code, stdout, stderr, page }, printed };
}

function pageOut(text: string): boolean {
  const pager = process.env.PAGER || (process.platform === "win32" ? "more" : "less -FRX");
  const r = spawnSync(pager, { input: text, stdio: ["pipe", "inherit", "inherit"], shell: true });
  return !r.error && r.status === 0;
}

function isMain(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  run(process.argv.slice(2)).then(
    (r) => {
      if (!(r.page && process.stdout.isTTY && pageOut(r.stdout))) process.stdout.write(r.stdout);
      process.stderr.write(r.stderr);
      process.exitCode = r.code;
      if (process.argv[2] === "hook") process.exit(0);
    },
    (e: unknown) => {
      process.stderr.write(`${NAME}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}\n`);
      process.exitCode = 2;
    },
  );
}
