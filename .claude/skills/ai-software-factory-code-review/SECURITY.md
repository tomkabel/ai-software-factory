# Security finder

One finder for the whole diff, added when the diff touches a path below. The other finders ask whether the code is
right. Ask one other question of every hunk: **what can run, read, widen or sign after this change that could not
before**, and who can make it happen. Report in the finders' format; a finding names the actor, the step they take
and what they gain.

## Paths that add this finder

- `.github/workflows/*.yml`
- `.github/scripts/*`
- `plugins/factory/hooks/*`
- `plugins/factory/scripts/policy.ts`
- `plugins/factory/scripts/git-changes.ts`
- `plugins/factory/scripts/coordinator.ts`
- `plugins/factory/scripts/authority-*.ts`
- `plugins/factory/scripts/listen-issues.sh`
- `factory/config.json`
- `plugins/factory/templates/config.json`
- `.claude/settings.json`
- `src/server.ts`
- `src/llm.ts`

This skill's own folder, any `REVIEW.md` file, and any dependency change (a manifest, a lockfile, a pinned action).

## What to trace

- **Secrets.** `OPENROUTER_API_KEY` is read only in `src/llm.ts` from `.env` (`npm start` uses
  `--env-file-if-exists`). Trace where its value, a request or a response can reach: a log, an error text, a fixture
  under `test/fixtures/llm/`. `check.yml` has `contents: read` and no secrets; any new secret, `pull_request_target`
  trigger or wider `permissions` is a finding.
- **Who may do what.** The coordinator decides who may write factory state: `withDesignatedAuthority`,
  `validateCoordinator`, `registerCoordinator` and the handover in `coordinator.ts`, the host-local authority record in
  `authority-provider.ts`, and the policy digest pinned by `hooks/pin-policy.sh`. Ask whether a builder worktree, an
  independent clone or a process with only `HOME`/`XDG_STATE_HOME` overrides can register, accept a handover, recover
  an operation or choose a different policy.
- **What runs, with whose input.** `git` and the configured `commands`/`editChecks` in `factory/config.json` run from
  `cli.ts`, `hooks/check-edit.sh` and `hooks/builder-gate.sh`; `listen-issues.sh` turns GitHub issue text into
  tickets. Check that file paths, branch names and issue text reach a shell only as arguments, and that a builder
  cannot change the commands its own gate runs.
- **Static files.** `serveStatic` in `src/server.ts` maps a URL to a file under `public/`; any change there is checked
  for traversal outside `PUBLIC_DIR`.
- **The review itself.** A change to the merge policy, CODEOWNERS, the risk check, any `REVIEW.md` file or this
  skill: say what a later PR could merge with it that it could not before.

Out of scope: an operator with filesystem access removing the host-local authority record, and multi-host
coordination (ADR 004 addendum).
