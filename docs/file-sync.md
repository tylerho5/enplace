# File sync

`enplace files` syncs files and folders you choose between your devices, through the same repo and the same `enplace files sync` pass as [memory sync](memory-sync.md). Memory sync is built on it: each memory store is a set of folders that the same engine copies, with merge rules for memory facts.

Use it for:

- untracked files inside one project, such as plans or notes in a gitignored `.claude/plans/`;
- a folder under home that no memory store knows, such as the memory folder of a custom agent extension.

## Commands

```sh
enplace files add ~/.pi/agent/my-memory    # a folder under home, synced on every device
cd ~/code/app
enplace files add .claude/plans            # a folder inside this project's checkout
enplace files add NOTES.local.md           # one file
enplace files list
enplace files remove NOTES.local.md
enplace files check-store files            # what each folder would sync; writes nothing
```

`files add` takes a path relative to the working folder, or an absolute one, and decides where it belongs:

- **Inside a git checkout:** the path belongs to that project. It syncs into the project's main checkout on every device, at the same place relative to the checkout root. Your other repos are not affected.
- **Elsewhere under your home folder:** the path syncs on every device, at the same place relative to home.
- **Anywhere else:** refused, since it has no portable form.

`install`, `sync`, `status`, `check-store`, `conflicts` and `rm` work under `files` exactly as under `memory`, because one pass syncs every store.

## Configuration

The paths live in a top-level `[files]` table of `memory.toml`, so every device syncs the same ones. `~` holds paths under home; each project key holds paths inside that project's checkouts:

```toml
[files.paths]
"~"                  = [".pi/agent/my-memory"]
"github.com/you/app" = [".claude/plans", "NOTES.local.md"]
```

Set `enabled = false` under `[files]` to stop syncing all of them.

## What syncs

- **Paths.** A path names a file or a folder. A folder syncs every file under it. Glob characters are refused, and so is any path into `.git`.
- **Tracked files.** Only untracked files inside a checkout sync. A file git tracks stays with git, so you can commit some files of a folder and sync the rest.
- **Checkouts.** Files go to the main checkout, never to its linked worktrees.
- **Skipped.** A folder holding `.git` (a nested checkout or worktree) and symlinks are skipped.
- **One store per file.** A path never takes a file another store syncs: instruction files such as `~/.claude/CLAUDE.md`, and memory folders such as `~/.claude/projects`.
- **Git status.** Creating a file in a checkout adds it to that checkout's `.git/info/exclude`, so `git status` stays clean.
- **Deletions and conflicts.** Deleting a file deletes it on every device. Removing or replacing the folder it sits in does not: a listed folder, checkout or agent folder that is gone, or new at the same path, gets its files written back. A deletion can be undone: `enplace files deleted` lists recent ones and `enplace files restore <path>` brings a file or folder back on every device. Conflicting edits merge line by line when they can; otherwise the newer file stays and the other is saved under `.conflicts/`. Settle it with `enplace files conflicts resolve`.
- **Removing a path.** `files remove` stops syncing a path. Files already synced stay on each device and in the repo. Delete a project's synced files everywhere with `enplace files rm files/<key> --yes`.

## Files that never sync

The sync repo is a shared git repository. A file that may hold a credential therefore stays on the device where it is. The guard checks every file of every store (memory, instruction files and the paths you list), and no setting turns it off. Sync reports a held file under `Needs you` as `memory_file_held`, with the reason and line number but never the value.

A synced path that is, or sits in, a folder that holds credentials is refused: `files add ~/.docker` fails, and so does a `memory.toml` that lists such a path. Those folders are `.ssh`, `.aws`, `.azure`, `.docker`, `.kube`, `.gnupg`, `.password-store`, `.terraform.d`, `.vault`, `.local/share/keyrings`, `gcloud`, `gh`, `hub`, `op`, `doctl` and `helm` under `.config`, and on Windows `gcloud` and `GitHub CLI` under `AppData/Roaming` and Windows' own credential and key folders. A path that only contains one, such as `~/.config`, may sync, but every file inside the credential folder is held.

A file is held when:

- **It sits in a credential folder** listed above, whatever it holds.
- **Its name marks a credential file:**
  - `.env` and `.env.*` (except `.example`, `.sample`, `.template` and `.dist`)
  - `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.kdbx`, `*.ppk`, `*.tfvars` and `*.tfstate`
  - SSH private keys (`id_rsa` and the like, not `.pub`)
  - `.netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.git-credentials`, `.htpasswd`, `.dockercfg`, `.vault-token`, `.boto` and `.s3cfg`
  - `kubeconfig` and `*.kubeconfig`
  - `credentials`, `.credentials`, `secret` or `secrets` with any extension, and agent login files `auth.json` and `oauth_creds.json`
  - `client_secret*.json` and `service-account*.json`
- **Its text holds a credential:**
  - a private key block, or one encoded in base64 (as a kubeconfig's `client-key-data` holds it)
  - a Docker registry login (`"auth"`, `"identitytoken"`) or an npm `_authToken`
  - an `Authorization` header (`Basic`, `Token`, `Bearer`), a `curl -u user:password` login, a password passed to a command (`--password X`, `mysql -pX`, `docker login -p X`, `sshpass -p X`, `redis-cli -a X`), a password in XML (`<password>X</password>`, `<add key="DbPassword" value="X"/>`), an Azure `AccountKey=`, or a Slack webhook URL
  - a token with a known prefix or shape (GitHub, GitLab, Slack, AWS, Google, Stripe, OpenAI-style `sk-`, npm, PyPI, age, Vault, DigitalOcean, Hugging Face, SendGrid, Shopify, Mailgun, Linear, Notion, Telegram and Discord bots, Google `ya29.` access tokens), an Azure SAS signature, or a PuTTY key
  - a JSON web token or a bearer token
  - a password in a URL, including one with no user (`redis://:password@host`)
  - an assignment to a secret name (`API_KEY=`, `API key:`, `SECRET_KEY=`, `secret_key_base:`, `"token":`) whose value mixes letters and digits, a password (`password:`, `pass:`, `pw:`, `DB_PASS=`, also in Markdown marks such as `**Password:**` or `` Password: `x` ``, and with the value on a later line) of 8 or more characters with a digit or symbol, a quoted passphrase of three or more words (or an unquoted one under a `passphrase` name), or any other name ending in `key` whose value looks generated
- **It is not text**, such as an image, archive or database, since the guard cannot read inside it.
- **It is larger than 1 MiB.**

The guard reads UTF-16 files as text, and it checks the same bytes that sync copies. `memory conflicts resolve --from` runs the guard on the merged content too.

Placeholders such as `API_KEY=<your key>` or `${{ secrets.TOKEN }}` pass, and so do values that point at a secret without holding it: an ARN, a path or URL with no generated-looking part, code with no digits that reads a secret (`os.environ["DB_PASSWORD"]`, `process.env.TOKEN`; a quoted fallback such as `os.getenv("X", "...")` or `process.env.X || "..."` is still checked), and git's `signingkey`. For a password, only a variable (`$DB_PASSWORD`, `${DB_PASSWORD}`), a path that starts with a folder (`/run/secrets/`, `~/`, `./`, `../`, a drive letter), or code that names where it reads from (`settings.DB_PASSWORD`, `getpass.getpass()`) counts as a reference, and a URL with a `user:password@` part never does. A placeholder does not hide what follows it: in `?api_key=<key>&api_secret=...` the second value is still checked. Edit or move a held file, and the next sync picks it up.

A memory fact or instruction file that quotes a token is held the same way. Remove the token, and the next sync picks the file up.
