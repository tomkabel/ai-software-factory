# Product evaluation

Judge the change against what ai-software-factory is: a small paper-tracking web app (`src/`, `public/`) that exists
to demonstrate an AI software factory, a Claude Code plugin (`plugins/factory/`) whose CLI, skills, agents and hooks
take tickets from intake through spec, build, evaluation, approval and merge. The current direction is `PLAN.md`:
one supervised, serial delivery path where a human accepts the exact change and code decides whether it may merge.
Leave style to the other reviewers.

Scope, milestone order, funding of the Milestone 7 experiments, the choice of Node, SQLite and a no-build client,
and when to activate the coordinator in the operating checkout are the owner's to decide. Do not judge them unless
the developer asks.

## Tenets

1. **A human accepts the exact change; code decides whether it can merge.** `PLAN.md` §1 decision. A change that lets
   a model verdict, an imported record or an approval of a different revision stand in for that acceptance merges
   work nobody accepted.
2. **Deterministic escalations always reach a person.** `factory/config.json` `alwaysEscalate`, destructive
   migrations and `maxDiffLines` (ADR 002, ADR 004). If any input path lets them pass as clean, the factory merges
   changes to its own rules unseen.
3. **One authority writes factory state.** ADR 004 and `PLAN.md` §3a. A second writer, a worker-side mutation or an
   auto-elected coordinator forks the history that every report and decision reads.
4. **Indeterminate evidence is never a clean result.** `PLAN.md` §4 (2c) and §3b. A missing ref, unknown record or
   uncertain process identity that defaults to "pass" or "dead" turns a gap into a false approval or a takeover.
5. **Records are lossless and append-only.** `PLAN.md` §4 (2a) and §3b. A dropped field or a rewritten sequence
   erases the evidence the remediation plan is built to measure.
6. **Every defect is shown failing before it is fixed.** `PLAN.md` §2. A fix without its negative control, or a test
   that freezes a known defect as desired, leaves nothing that proves the fix holds.
7. **The paper app stays small and offline-testable.** `CLAUDE.md` stack and conventions. A framework, a build step
   or a network-reaching test breaks the demo every factory run depends on.

## Questions

Answer each one. Write "not applicable" with one reason when a question does not reach the change.

1. What invariant does this change establish, and what does it not establish that a reader might assume it does?
2. Trust: which actor (operator, coordinator, builder worktree, model station, hook) decides each action the change
   touches, and can that actor also change the rule that judges it (`factory/config.json`, `plugins/`, `.claude/`,
   the policy digest from `hooks/pin-policy.sh`)?
3. Stored records: what do tickets, `factory/runs/*.json` and the factory history v1 folder written by the current CLI mean to
   this code, and what does the current CLI do with what this code writes? Name the `factory` command that shows it.
4. Fail-closed: for each new error path, does the command exit non-zero with the documented code (2, 1, 3, 4, 130),
   or can it print nothing and exit 0, or report a clean policy result?
5. Proof: does the change keep or add the negative control `PLAN.md` asks for its slice, run in a disposable clone,
   and is every claim of "proved" or "implemented" in `PLAN.md`, `docs/` or a handoff backed by a test that ran?
6. Old words: does the change make a number, command, flag, exit code or gate name in `README.md`, `CLAUDE.md`,
   `plugins/factory/README.md` or a skill untrue?

## Deliverable

- A verdict: fundamentally sound, sound with gaps, or flawed.
- Findings in the shared table format, with file:line, split into "blocking in this change" (enters Phase 4 as at least
  High) and "roadmap" (at most Medium). A finding names where, how to see it, what it contradicts and its size.
- The smallest set of primitives that closes the gap between what ships and the tenets.
