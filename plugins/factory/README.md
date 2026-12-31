# factory

A Claude Code plugin that runs an AI software factory in your repository:
tickets go in, and specs, parallel builds in git worktrees, independent
inspection, an approval gate and a merge queue happen in between. Tested code
lands on your default branch, and a person only looks at the tickets the line
can't settle on its own.

The full guide is the [repository README](../../README.md).

## Install

Open Claude Code at the root of your repository and run these one at a time:

```text
/plugin marketplace add tomkabel/ai-software-factory
/plugin install factory@ai-software-factory
```

When the install panel opens, choose **Install for all collaborators on this
repository (project scope)**.

Then run `/factory:init`.

## What's inside

| Path | What it is |
| --- | --- |
| `agents/` | The stations: `factory:spec-writer`, `factory:builder`, `factory:evaluator`, `factory:approver` |
| `skills/` | `/factory:run`, `/factory:board`, `/factory:approve`, `/factory:reject`, `/factory:add`, `/factory:init` |
| `hooks/` | The edit check (`PostToolUse`) and the builder's stop cord (`SubagentStop`) |
| `bin/factory` | The CLI, on the PATH of Claude's Bash tool while the plugin is enabled |
| `scripts/cli.ts` | The CLI itself: ledger, ticket selection, escalation rules, merge queue, reports |
| `scripts/intake.ts` | `factory intake`: files tickets from the repository's plans via `factory/intake.json` sources (ADR 008) |
| `scripts/ledger.ts` | `factory ledger-init`: moves the records to their own branch and worktree (ADR 010) |
| `scripts/listen-issues.sh` | Turns GitHub issues labeled `factory` into tickets and runs them |
| `templates/` | What `/factory:init` copies into a repository |

## Policy and CLI contract

Register one operator-designated checkout with `factory coordinator-register`
before enabling any writer. Registration is stored under the Git common
directory, outside tracked files. Missing, moved, or conflicting registrations
fail closed; no checkout is elected automatically. Linked worktrees read the
registered coordinator. JSON reads report `sourceRevision`; when registration
is missing they are explicitly labeled as local snapshots. Effective
coordination capacity is one even when the legacy `maxParallel` setting is
higher. Live listener dispatch remains disabled until operation recovery is
qualified.

Only the registered checkout's `factory/` directory supplies policy and
records. Checks run in the selected checkout: `--root` or
`FACTORY_ROOT`, then the edited file for the edit hook, then the current
working directory. Explicit roots and edited files must agree, and a Git cwd
must share the same Git directory. Writes require the registered coordinator.

Use `factory config --json` to read `.data.policy` and `.data.policyDigest`.
Optional command overrides belong in `factory/config.local.json` at the
coordinator and must be untracked and Git-ignored (for example, via
`.git/info/exclude`). Only keys under `commands` can be overridden; the
effective digest includes them. A worktree's config or override is not read.
`models`, if supplied, must match the installed agent tier declarations.
Use `null` to disable screenshots; legacy `"true"` warns and means the same.

The `SessionStart` hook pins the digest in `FACTORY_POLICY_DIGEST` for the
session. Both edit and builder hooks inherit the pin. Other clients can pass
`--policy-digest <digest>`. Changing
the effective policy invalidates that pin; start a new session rather than
switching policy mid-run. Hooks fail closed if they cannot resolve policy.

`config`, `preflight`, `board`, `next`, `show`, `baseline`, `escalation-check` and `report`
accept `--json` and emit one `{ "contractVersion": 1, "data": ..., "warnings": [] }`
object. Diagnostics use stderr. Exit codes: 2 usage, 1 operational failure,
3 conflict (including identity or policy drift), 4 failed checks, 130 cancelled.
`report` emits census contract `factory.census` version 1 and accepts
`--as-of <UTC instant>` for reproducible historical reports. It combines ticket
Git history with raw run events, keeps unverifiable timing unknown, and reports
missing and invalid cost separately from true zero.

For the v1 history bootstrap, first run
`factory migrate-ledger --dry-run --actor <operator>` and retain its source
revision and SHA-256 inventory digest. Then run
`factory migrate-ledger --write --actor <operator> --source-revision <sha> --source-digest <sha256:...>`;
if the dry run reports discrepancies, pass a JSON `--resolution-file` keyed by
the exact discrepancy strings. `--check` reconstructs the frozen source
snapshot and verifies its record chain. The write publishes sequence zero once
through the coordinator guard; it does not activate history-backed ticket
commands or retire their v0 compatibility paths.

`--dry-run` never runs configured commands, recovers Git operations, calls
remotes, or writes records. A write command previews its intent without
asserting that it can succeed. Existing merge or recovery markers and legacy
locks are reported, not removed. `listen-issues.sh --dry-run` stops after
local preflight and does not need `gh` or `claude`.

`baseline <commit> <dir>` writes the files of the merge base of `<commit>` and the default
branch into `<dir>`, which must not exist yet and must be outside every checkout. The commit is
resolved in the current checkout or the one `--root` names. Files come out as the base commit
defines them, whatever `.gitattributes` the candidate has. It takes no coordinator lock, so
the evaluator runs it from the worktree it inspects. It does not install dependencies: `data.setup` is the configured command.

`set`, `log`, `add`, `human-approve`, `spec-accept` and `kaizen-add` accept `--text-file <path>`
in place of their text argument, and `-` reads stdin. Only a spec keeps its final newline.
`add` without `--title` takes the first line as the title and the rest as the body.

`escalation-check` and `merge` use the same NUL-safe Git inspection. Merge
recomputes the policy against the current default branch immediately before
merging. A required human review is recorded with `human-approve`; the receipt
is pinned to the candidate commit and policy digest, so a changed branch needs
another review.

`factory intake [--apply] [--json]` reads `factory/intake.json`, runs each
source command with the ledger on stdin, and files one ticket per item whose
`<source>#<id>` key no ticket carries as `source:` yet. It is a dry run without
`--apply`, never starts a run, and files through `factory add`, so a second run
files nothing. The source contract is in `docs/decisions/008-plan-intake.md`.

### Records on their own branch

Set `"ledger": {"branch": "factory-ledger"}` next to `pullRequests` when the default branch only
accepts pull requests. The tickets, specs, run logs and kaizen list then live on that branch, in a
second worktree, and the factory never commits to, merges into or pushes the default branch. To
move an existing repository:

1. Through a pull request, set `ledger` in `factory/config.json` and remove `factory/tickets`,
   `factory/specs`, `factory/runs` and `factory/kaizen.md`.
2. Pull it, then run `factory ledger-init` from the main checkout (`--dry-run` shows the plan).
   It copies the records with their history and moves the coordinator registration.

Keep running `factory` from the main checkout. Ordinary commits to the default branch no longer
need `coordinator-register --re-register`. `preflight` stops a run while the local default branch
differs from the remote one. See `docs/decisions/010-ledger-branch.md`.

## Notes for changing it

- The hook commands in `hooks/hooks.json` use `$CLAUDE_PLUGIN_ROOT` without
  braces, so the shell reads it from the hook's environment. With the braced
  `${CLAUDE_PLUGIN_ROOT}` form, a test session that also loaded another plugin
  with a `SubagentStop` hook resolved the path to the other plugin's
  directory, and the stop cord never ran.
- The `SubagentStop` matcher is `^(factory:)?builder$`, because plugin agents
  are namespaced (`factory:builder`). A bare `builder` matcher matches only an
  agent named exactly `builder`.
- `worktree.baseRef` and permissions can't be set by a plugin, so
  `/factory:init` writes them into the project's `.claude/settings.json`.
