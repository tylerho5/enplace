import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fromTemplate, git, tempDir } from "./git.js";

export interface Upstream {
  bare: string;
  url: string;
  head: () => string;
  commit: (files: Record<string, string | null>, message?: string) => string;
}

function writeFiles(work: string, changes: Record<string, string | null>): void {
  for (const [rel, text] of Object.entries(changes)) {
    const path = join(work, rel);
    if (text === null) rmSync(path, { force: true });
    else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  }
}

export function makeUpstream(files: Record<string, string>): Upstream {
  const root = tempDir();
  const work = join(root, "work");
  const bare = join(root, "upstream.git");
  fromTemplate(JSON.stringify(["upstream", files]), root, (dir) => {
    const w = join(dir, "work");
    mkdirSync(w);
    git(w, "init", "-q", "-b", "main");
    writeFiles(w, files);
    git(w, "add", "-A");
    git(w, "commit", "-q", "-m", "initial");
    git(dir, "clone", "--bare", "-q", w, join(dir, "upstream.git"));
    git(w, "remote", "add", "origin", join(dir, "upstream.git"));
  });
  const write = (changes: Record<string, string | null>) => writeFiles(work, changes);
  const head = () => {
    const ref = join(bare, "refs/heads/main");
    return existsSync(ref) ? readFileSync(ref, "utf8").trim() : git(bare, "rev-parse", "refs/heads/main");
  };
  return {
    bare,
    url: pathToFileURL(bare).href,
    head,
    commit(changes, message = "update") {
      write(changes);
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", message);
      git(work, "push", "-q", "origin", "main");
      return head();
    },
  };
}
