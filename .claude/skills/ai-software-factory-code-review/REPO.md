# Repository profile

What `SKILL.md` and `POST.md` need to know about this repository. `setup-pr-review` wrote it from the code, the
history and the owner's brief. Edit it by hand when the repository changes, or run `setup-pr-review` again.

## Checks

Decided on every push and pull request by `.github/workflows/check.yml` (Node 22.18.0 and 26.15.0, `LLM_FIXTURES=1`):

- `npm run typecheck`: `tsc --noEmit -p .` over `src/`, `test/`, `e2e/` and `plugins/` (erasable syntax only).
- `npm run check:imports`: `.github/scripts/check-import-graph.mjs` fails on any import cycle, `public/ -> src/`,
  product (`src/`, `public/`, `shared/`) -> `plugins/factory/` outside its (not yet created) contracts folder, a `domain` path
  importing an `adapter` path, and any view -> view edge outside `ALLOWED_VIEW_EDGES`.
- `npm test -- --prove-omission`: `.github/scripts/check-unit.sh` runs every `test/**/*.test.ts` and proves that an
  omitted file is detected. `test/decision-coverage.test.ts` fails when `maxRounds`, `maxDiffLines`, protected paths
  or station model tiers drift from `docs/decisions/`. `test/architecture-imports.test.ts` proves each import rule
  with a temporary violation.
- `npm run e2e -- --workers=1` plus `.github/scripts/assert-e2e-report.mjs`: every product Playwright suite ran.

Generated: `package-lock.json`, `test/fixtures/llm/*.json`.

Run by the review: None. Every check runs on the pull request. On this host wrap any command in
`batch-slice -- <command>` (for example `batch-slice -- npm run check`).

## Units

- Factory CLI: `plugins/factory/scripts/`, `plugins/factory/bin/`, with `test/factory/`.
- Factory plugin prose and hooks: `plugins/factory/skills/`, `plugins/factory/agents/`, `plugins/factory/hooks/`,
  `plugins/factory/templates/`.
- Product server: `src/` and `migrations/`, with `test/api.test.ts`, `test/db.test.ts`, `test/llm.test.ts`.
- Browser client: `public/`, with `e2e/`.
- Governance: `PLAN.md`, `docs/`, `factory/config.json`, `.github/`, `CLAUDE.md`.

## Boundaries

- Browser and server: `public/js/api.js` and `src/server.ts` (`GET /api/papers`, `PATCH /api/papers/:id`). The status
  vocabulary is defined in `src/db.ts`, `public/js/status.js` and the SQL default of `migrations/001-init.sql`;
  nothing but `e2e/status.spec.ts` holds them together (audit probe P-status).
- Schema and migrations: numbered `migrations/*.sql` files applied in order by `src/db.ts` and tracked in `schema_migrations`;
  `test/db.test.ts` states the contract.
- Ticket file grammar: `factory/tickets/*.md` written and read by `plugins/factory/scripts/tickets.ts`
  (`parseTicket`, `replaceTicketStatus`); `test/factory/tickets.test.ts` states the round trip.
- Run records and log events: `factory/runs/*.json` written by `cli.ts`, stages and payloads validated by
  `plugins/factory/scripts/log-events.ts` (`parseLogEvent`); `test/factory/log-events.test.ts`.
- Git porcelain and the escalation policy: `plugins/factory/scripts/git-changes.ts` (`inspectChanges`) parses
  NUL-delimited `git diff` output for `policy.ts`; `test/factory/git-changes.test.ts`.
- CLI and its callers: `plugins/factory/scripts/cli.ts` (exit codes 2/1/3/4/130, `--json` contract version 1)
  and the skills, hooks and `listen-issues.sh` that shell out to `factory`; `test/factory/cli.test.ts`.
- Coordinator state outside the tree: registration, writer lock and active operation under the Git common directory,
  plus the host-local authority record keyed by normalized origin (`coordinator.ts`, `authority-provider.ts`); ADR 004.
- History v1: the factory history v1 folder records written by `history-store.ts` and read by `history.ts`
  (`replayRecords`); `test/factory/history.test.ts`.

## Checklists

| Area and paths | Verify | Reference |
|---|---|---|
| **Coordinator ownership** `plugins/factory/scripts/coordinator.ts`, `plugins/factory/scripts/authority-*.ts`, `plugins/factory/scripts/policy.ts` | See Coordinator | `docs/decisions/004-coordinator.md` |
| **Escalation policy** `plugins/factory/scripts/git-changes.ts`, `plugins/factory/scripts/policy.ts`, `factory/config.json`, `plugins/factory/templates/config.json` | See Escalation | `docs/decisions/004-coordinator.md` |
| **Ticket grammar and intake** `plugins/factory/scripts/tickets.ts`, `factory/tickets/**` | `parseTicket` and every writer keep unknown fields, field order, body and line endings byte-for-byte outside the edited field (probe P3); a missing, self or cyclic `depends_on` fails with the chain, and `next`/`board` explain a blocked ticket instead of dropping it (probe P5); priority is an integer, IDs and duplicate keys are validated, and an invalid edit writes nothing | `test/factory/tickets.test.ts` |
| **Run records and log stages** `plugins/factory/scripts/log-events.ts`, `factory/runs/**` | `log` rejects an unknown stage or a malformed per-stage payload (probe P6) while old records stay readable; a status change goes through the transition table, never a free-form event (probe P1) | `test/factory/log-events.test.ts` |
| **History v1 and migration** `plugins/factory/scripts/history*.ts`, `plugins/factory/scripts/legacy-migration.ts` | A sequence gap, fork, bad digest, duplicate record ID or unknown schema blocks writes and is never silently truncated; an existing sequence is never replaced; publication is temp file, fsync, rename, directory fsync; imported approvals confer no merge permission | `docs/architecture.md` |
| **CLI contract** `plugins/factory/scripts/cli.ts`, `plugins/factory/bin/factory` | Exit codes stay usage 2, operational 1, conflict 3, failed checks 4, cancelled 130; `--json` reads keep the `contractVersion`/`data`/`warnings` envelope; `--dry-run` writes nothing, takes no lock and leaves no recovery state | `test/factory/cli.test.ts` |
| **Report and census** `plugins/factory/scripts/census.ts` | The headline counts tickets without run records, shows missing cost as unknown rather than zero, and uses the injected `asOf` clock for every input including costs | `test/factory/census.test.ts` |
| **Plugin prose and hooks** `plugins/factory/skills/**`, `plugins/factory/agents/**`, `plugins/factory/hooks/**`, `plugins/factory/scripts/listen-issues.sh` | Every factory command a skill, agent or hook names exists in `cli.ts` with those flags; no prose tells an agent to write `factory/` directly; a hook that fails exits non-zero, not 0 | `plugins/factory/README.md` |
| **Migrations** `migrations/**`, `src/db.ts` | A schema change is a new numbered file; no existing file is edited; `DROP`, `RENAME` or `DELETE` escalates; old rows read correctly after the migration | `CLAUDE.md` |
| **Product client and server** `public/**`, `src/**` | A status or field added on one side of `public/js/api.js` / `src/server.ts` is added on the other and in `e2e/`; styles use `public/css/tokens.css`; new controls have an accessible name and a `data-testid` | `docs/architecture.md` |
| **Governance and decisions** `PLAN.md`, `docs/decisions/**`, `docs/architecture.md`, `.github/**`, `CLAUDE.md` | A changed threshold, protected path or model tier updates its ADR in the same change; a doc claim (test counts, "implemented", gate names) matches the code and the CI workflow | `test/decision-coverage.test.ts` |
| **TypeScript** `**/*.ts` | Runs under Node type stripping: no enums, namespaces or parameter properties; `node:sqlite` stays behind `src/db.ts`; subprocesses use argument arrays and `gitEnv` from `factory-error.ts` | `tsconfig.json` |
| any other path | consistency with existing patterns, and docs that the change makes stale | `docs/architecture.md` |

## Deep checklists

### Coordinator

- **One authority.** Every mutating command reaches `withDesignatedAuthority` or `validateCoordinator` before it
  writes; a linked worktree or an independent clone fails closed with the coordinator location. No path self-registers
  over an existing designation or auto-elects a replacement (`registerCoordinator`, `writeDesignatedCheckout`).
- **Writer lock.** `withWriterLock` publishes a complete owner record by temp file plus `link()`; an empty or partial
  lock never wedges; the lock is released before model calls, merges, tests or human waiting.
- **Operations and recovery.** The durable active operation, not the lock, excludes dispatch and merge. Recovery
  (`recoverOperation`) needs a verified dead owner (PID, start time, boot ID) and no live tagged child; elapsed time
  never permits takeover. Stale completions are fenced by operation ID, generation and expected revision; a cancelled
  operation starts no new work.
- **Handover.** `releaseCoordinatorHandover` runs only idle and clean; `acceptCoordinatorHandover` checks ancestry,
  next generation, released tree, policy digest and an unused nonce, and consumes it once. A failed step leaves the
  routing pointer and the registration consistent.
- **Policy pin.** The policy digest pinned by `hooks/pin-policy.sh` is the one gates and merge use; a worker cannot
  pick another policy by editing its checkout's `factory/config.json`.

### Escalation

- **Both rename ends.** `R`/`C` rows check the old and the new path against `alwaysEscalate` (audit probe P-rename:
  `R100 src/llm.ts plugins/llm-moved.ts` gave `mustEscalate: false`).
- **Exact boundaries.** A protected entry with a trailing `/` matches a directory boundary; one without matches that
  exact file. Deletions, submodule (gitlink) changes, tabs, quoting and Unicode paths are inspected, not skipped.
- **Indeterminate means escalate.** A missing ref, a failed `git` call or unparsable porcelain never yields a clean
  decision; binary `-` numstat counts are not zero lines.
- **Limits.** Counted lines use `maxDiffLines` with 400 passing and 401 escalating; existing migrations edited or
  destructive SQL (`migrations.destructive`) escalate.
- **One policy.** CLI `escalation-check`, the runner and `merge` recompute from the same `inspectChanges` against the
  default branch right before merging.

## Repo rules

- Product code (`src/`, `public/`) never imports `plugins/factory/`; browser code never imports `src/`; no new
  cross-view imports (`CLAUDE.md` "Boundaries").
- Only factory skills write `factory/`, through the CLI; a change that hand-edits `factory/tickets/`, `factory/specs/`
  or `factory/runs/` is a finding.
- A change to `factory/config.json` thresholds, protected paths or `plugins/factory/agents/*.md` model tiers updates
  the matching file in `docs/decisions/` in the same change.
- A new LLM call goes through `chat()` in `src/llm.ts` with a fixture in `test/fixtures/llm/`; no test reaches the
  network.
- Every user-visible behavior gets a Playwright test; e2e tests that change data restore it; reader tests stub arXiv
  with `page.route`.
- Every test, scan or browser run in docs, skills or scripts goes through `batch-slice -- <command>` on this host.
- A new allowed edge in `ALLOWED_VIEW_EDGES` or a new diagnostic exception in `check-import-graph.mjs` needs a stated
  reason in `docs/architecture.md`.
- A test that drops a negative control or loosens an assertion on a defect probe (P1, P3, P5, P6, P-rename,
  P-status) is a finding.
- `README.md`, `CLAUDE.md` and `plugins/factory/README.md` stay aligned with a changed command, flag or exit code.

## Entry points

- **A `factory` command**: `plugins/factory/bin/factory`, then the `switch (command)` dispatch in
  `plugins/factory/scripts/cli.ts` (`config`, `coordinator-status`, `coordinator-register`, `coordinator-release`,
  `coordinator-accept`, `operation-*`, `preflight`, `board`, `next`, `show`, `spec-accept`, `kaizen-add`, `set`, `add`,
  `log`, `human-approve`, `baseline`, `escalation-check`, `merge`, `commit-ledger`, `report`, `migrate-ledger`).
- **Separate factory entry points**: `plugins/factory/bin/factory` routes `pr-sync` to `plugins/factory/scripts/pr-sync.ts`
  (ADR 007) and `intake` to `plugins/factory/scripts/intake.ts` (ADR 008); they do not go through `cli.ts`.
- **A factory skill**: `plugins/factory/skills/*/SKILL.md` (`/factory:run`, `approve`, `reject`, `add`, `board`,
  `init`), which shell out to `factory` and dispatch the agents in `plugins/factory/agents/`.
- **A plugin hook**: `plugins/factory/hooks/hooks.json`, running `pin-policy.sh` (SessionStart), `check-edit.sh`
  (PostToolUse Write/Edit) and `builder-gate.sh` (SubagentStop for the builder).
- **The issue listener**: `plugins/factory/scripts/listen-issues.sh`.
- **The paper server**: `npm start`, `src/server.ts` `createApp`, routes `GET /api/papers`, `PATCH /api/papers/:id`
  and static files; `src/db.ts` applies `migrations/` at open.
- **The browser app**: `public/index.html`, then `public/js/main.js` routing to `public/js/views/`.
- **CI**: `.github/workflows/check.yml`, running `.github/scripts/check-unit.sh`, `check-import-graph.mjs` and
  `assert-e2e-report.mjs`.

Inputs these entry points read are not only what the CLI wrote: operators edit `factory/tickets/*.md` and
`factory/config.json` by hand (PLAN §4 2a and 2b require unknown fields, CRLF and bad values to be handled), tickets
arrive from GitHub issues and from merges of other clones (PLAN §3a), and Windows checkouts can convert line endings.
A defect that needs such an input is reachable under realistic conditions.

Not production: `test/`, `e2e/`, `audit/`, `graphify-out/`, `docs/handoffs/`, `test/factory/3a-negative-controls.ts`.

## Critical here

- A change that should escalate to a human merges without one: a protected path, an edited or destructive
  migration, or a diff over `maxDiffLines` passes `escalation-check` or `merge` as clean.
- Two coordinators accept writes for one repository, or a worker checkout mutates coordinator state, so factory
  history forks or a reservation is lost.
- Factory records lose data on a write: a ticket field, a run event or a history record dropped, rewritten or
  silently truncated.
- The coordinator wedges with no verified-dead recovery path, or recovers while the owner or a tagged child lives.
- The report states a headline rate, count or cost that the records do not support.

## Useful findings

A finding the owner can act on names where (a file and line, a command or a page), how to see it (the command that
shows it, with what it printed), what it contradicts (the decision, doc or test that says otherwise) and its size.
Not useful: advice that fits any repository, a finding about a command or page that was not run, a choice called
wrong without reading the decision that made it, and praise.

A useful factory finding names the `factory` command and flags that trigger it, the exit code and output, and the
`PLAN.md` slice or audit ID it breaks. Do not repeat what `PLAN.md` defers on purpose: live dispatch and the
listener stay disabled until 5a/5c, multi-host or multi-clone coordination is out of scope by ADR 004, `maxParallel`
is a legacy ceiling with effective capacity one, and signed handover receipts need a separate decision.

## References

- `CLAUDE.md`: stack, commands, layout, boundaries and conventions.
- `docs/architecture.md`: state ownership, history v1 and import boundaries.
- `docs/decisions/`: ADR 001 to 009 (rounds, diff lines, model tiers, coordinator, merge and CI, supervised canary,
  pull-request review gate, plan intake, review station).
- `PLAN.md`: the remediation milestones; section 4 (Milestone 2) and section 5 (3a) state the factory invariants.
- `audit/ai-software-factory-audit-v3.md`: probes P1 to P6, P-rename and P-status that define past defects.
- `plugins/factory/README.md`: the plugin's commands and state layout.

Architecture lens: `DESIGN.md`

## Merge policy

- Self-review: a record only. No review gate is installed; `pr-review: approve` with `pr-review-risk: low` lets
  nothing merge by itself.
- Always waits for a person: any path in `factory/config.json` `alwaysEscalate` (`.claude/`, `.claude-plugin/`,
  `plugins/`, `factory/`, `package.json`, `package-lock.json`), any migration with `DROP`, `RENAME` or `DELETE` or an
  edit to an existing migration, and any diff over `maxDiffLines` (400). Request the repository owner.
- No status check. `main` has no ruleset or CODEOWNERS; the `Check` workflow reports but is not required.
- Who merges: the operator, or `factory merge` after a recorded human decision. Do not post reviews or comments to
  the upstream `patchy631` repository.
