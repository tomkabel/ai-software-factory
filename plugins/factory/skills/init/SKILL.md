---
description: Sets up the factory in the current repository. Finds the project's setup, check, e2e and screenshot commands, writes factory/config.json, permissions, .gitignore entries and starter tickets, then runs preflight.
allowed-tools: Bash(factory *)
disable-model-invocation: true
---

# Set up the factory in this repository

Initialization is read-only unless `$ARGUMENTS` contains
`--supervised-canary` (ADR 006, `docs/decisions/006-supervised-canary.md`).
Without it, report the registered coordinator or its expected location with
`factory coordinator-status --json`. If the CLI cannot read a pre-install
repository, report that no coordinator could be resolved. Do not run setup,
checks, `factory add`, or any writes or registration. The steps below are
reference only.

With `--supervised-canary`, run steps 1-6 below for one repository the operator
has chosen to opt in, with these changes:

- Keep `supervisedCanary: null` in `factory/config.json`. Tell the operator to
  set `{"enabled": true, "maxBudgetUsd": <n>, "stopAt": "approved"}` by hand and
  commit it. Never set it yourself.
- Disposable clones only: before removing `origin` (`git remote remove origin`)
  and registering, ask the operator to confirm explicitly that this clone is
  disposable and that its `origin` will be removed. Stop if they do not confirm.
  A coordinator cannot remove it later, and with no origin the clone skips
  cross-clone authority.
- `factory/` must be committed before registration. After the setup commit
  (step 6), run `factory coordinator-register --json` once, then `factory add`
  for the starters (step 5), then `factory preflight --json`. Registration
  comes first because `add` needs a registered coordinator.
- Never run `coordinator-release`, `coordinator-accept`, `--re-register`, or
  any `operation-*` command.

With `--dry-run` (alone or with `--supervised-canary`), do steps 1-3 and then
print the full planned diff: the exact `factory/config.json`, every file created
or changed in step 4, the starter tickets, the commit message, and, for a
canary setup, the `coordinator-register` command. Write nothing, run no
registration, ask no questions, and stop.

The factory only works if every station can run the project's checks with one
command each. This skill finds those commands, records them, and creates the
files the line needs. It does not change product code. If the repository
already has a `factory/config.json`, treat this as a re-check: keep what works
and fix what doesn't.

Templates live in `${CLAUDE_PLUGIN_ROOT}/templates/`.

## 1. Check the basics

- The current directory is the root of a git repository with at least one commit.
- `node -v` is 22.18 or newer (the factory CLI runs on Node, whatever the
  project's language). `jq` and `git` are installed.
- Note the default branch (`git symbolic-ref --short refs/remotes/origin/HEAD`,
  falling back to the current branch).

Stop and say what is missing if any of these fail.

## 2. Find the commands

Look at the package manager files (`package.json`, `pyproject.toml`,
`Cargo.toml`, `go.mod`, `Gemfile`, `Makefile`, `justfile`), CI config under
`.github/workflows/`, `CLAUDE.md` and the README. Work out:

- **setup**: installs dependencies in a fresh checkout. Every builder runs it
  in a new worktree, so it must work from nothing (`npm ci`, `uv sync`,
  `poetry install`, `go mod download`, `cargo fetch`, `bundle install`).
- **check**: type check or lint plus unit tests, in one command, fast enough to
  run after every build (aim for under a minute). If there is no single
  command, propose one (a `package.json` script, a `Makefile` target, or a
  plain `ruff check . && pytest -q` string) and ask before adding it to any
  project file.
- **e2e**: integration or browser tests, or `true` if there are none.
- **screenshot**: renders the app to an image at `{out}`, or `null` if the
  project has no UI.
- **editChecks**: a fast per-file check for the main languages, keyed by glob,
  with `{file}` for the edited path. It runs after every edit, so it must take
  seconds, and it should pass quietly when dependencies are not installed yet.
  Examples: `"*.ts": "test ! -d node_modules || npx --no-install tsc --noEmit -p ."`,
  `"*.py": "ruff check {file}"`, `"*.go": "gofmt -l {file} | (! grep .)"`,
  `"*.rs": "cargo check -q"`. Leave it `{}` if nothing fast fits.

Run setup, check, e2e and (if configured) screenshot once each to confirm they work and pass
on the default branch. If check or e2e fails on a clean checkout, stop: the
line needs a green starting point. Report the failure instead of writing the
config.

## 3. Decide what a person must see

- **alwaysEscalate**: exact paths, `dir/` prefixes and globs (`*` and `?` stay inside
  one path segment; `**/` spans zero or more directories; `**` matches any
  characters; anchored to the full repo-relative path, e.g.
  `src/lib/**/*.server.ts`, `docker-compose*.yml`) where a wrong merge is expensive: auth,
  billing, infrastructure, CI config (`.github/`), dependency manifests and
  lockfiles, plus `.claude/` and `factory/` so the line can't change its own
  rules. Look at the actual tree and use real paths.
- **migrations**: if schema changes live in one directory of SQL files, set
  `{ "path": "<dir>/", "destructive": "\\b(DROP|RENAME|DELETE)\\b" }`. New
  additive migrations then merge on their own, while edits to existing ones or
  destructive SQL escalate. Otherwise leave the key out and add the schema
  paths to `alwaysEscalate`.
- **maxDiffLines**: keep 400 unless the user says otherwise.
- **maxTestDiffLines**: leave the key out unless the user wants test files
  capped separately; then `maxDiffLines` counts only non-test files.

## 4. Show the plan, then write it

Show the user, in one message, the config you are about to write and every
file you will create or change. Ask once for confirmation (in `--dry-run`, stop
here instead), then:

1. Write `factory/config.json`, starting from `templates/config.json`.
2. Create `factory/tickets/`, `factory/specs/`, `factory/runs/` and
   `factory/evidence/`, each with a `.gitkeep`. Copy `templates/kaizen.md` to
   `factory/kaizen.md` if it doesn't exist.
3. Merge `templates/settings.json` into `.claude/settings.json`. Add to its
   `permissions.allow` the programs the four commands call (for example
   `Bash(npm run *)`, `Bash(uv run *)`, `Bash(pytest *)`, `Bash(go test *)`,
   `Bash(cargo *)`) so builders don't stop for prompts. Keep every existing
   entry and never remove a `deny` rule.
4. Make sure `.gitignore` contains `.claude/worktrees/`, `.factory/`,
   `/factory/config.local.json`, `factory/evidence/*` and `!factory/evidence/.gitkeep`.
5. If there is no `CLAUDE.md`, offer to write a short one with the stack, the
   commands, the layout and the conventions a builder must follow. Every
   station reads it. If one exists, check it names the commands and suggest
   additions instead of rewriting it.

## 5. Starter tickets

If `factory/tickets/` has no tickets, ask the user for three to five small,
well specified tasks and file each with
`factory add --text-file -`, giving the title, an empty line and the details as a heredoc the
way `/factory:add` does. Good starters are chores and small
features that describe behavior a user can see and say what done looks like.
Leave design and taste work out of the factory.

## 6. Commit and preflight

The line needs a clean default branch, so ask the user whether to commit the
setup as `factory: set up the line`. Then run `factory preflight --json` and report:

- what is ready, and anything preflight still lists
- the next step: `/factory:board`, then `/factory:run 1`
- for the GitHub issue trigger, the listener command to run from this
  repository's root in a terminal:
  `${CLAUDE_PLUGIN_ROOT}/scripts/listen-issues.sh`
