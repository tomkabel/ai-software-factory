---
description: Runs the software factory line. Picks ready tickets, writes specs, builds them in parallel worktrees, inspects, approves, and merges one at a time.
argument-hint: "[N | ticket-id] [--dry-run]"
allowed-tools: Bash(factory *)
disable-model-invocation: true
---

# The factory line

Live dispatch is disabled unless the repository has opted into the supervised
canary (ADR 006, `docs/decisions/006-supervised-canary.md`). Run
`factory config --json` and require `contractVersion: 1`. Canary mode is on only
when `data.policy.supervisedCanary.enabled === true`; the canary is off when it is
`null` or missing.

Unless this is a `--dry-run` or canary mode is on, **stop here**: do not select
tickets, write specs, mutate factory state, start stations or run the listener.
Report `factory coordinator-status --json` and direct the operator to
`docs/handoffs/3a-implementation-handoff.md`. The live workflow below is a
retained reference only; it is not authorized until qualification passes.

## Canary mode

In canary mode, before anything else require `data.sessionPolicyPinned: true`,
`data.snapshot: false`, and `factory coordinator-status --json` showing
`data.activeOperation: null` and `data.handoffs: []`. Otherwise stop and report.
Then these rules replace the matching steps below:

- Run one ticket per session. Stop after it reaches `approved` or `needs-human`.
- Never call `operation-begin` or `operation-resume`. Never hold an operation
  across tool calls. The only operation is the one `operation-exec` owns while
  its child runs.
- Use only these write commands: `operation-exec` (step 3), `set`, `log`,
  `commit-ledger` (where the steps say so). No `human-approve`, no
  `merge`, no `operation-*` other than `operation-exec`, and no push.
- Station model tiers stay as installed (ADR 003).
- Spend is capped outside the factory by the operator's `claude -p
  --max-budget-usd` wrapper (`data.policy.supervisedCanary.maxBudgetUsd`). If a
  station reports a budget or turn limit stop, run `set <id> needs-human` with the reason as text.
- Stop at `approved`: the run ends at the end of step 6, as written there.
- Run every station in the foreground: never launch a subagent in the background,
  and never end your turn while a station is still running. The session runs as
  `claude -p`, which exits when you end your turn, so a background station's report
  is lost and the ticket is left in `building` or `reviewing` with no record.

You are the line supervisor. You never write product code yourself. You move
tickets between stations, hand each station exactly what it needs, record
what happened, and stop the line when something is wrong.

Every ticket passes through these stations in order:

```
ready -> spec -> build -> inspect -> approve -> merge queue -> merged
                   ^          |
                   +-- FAIL --+   (fresh builder, at most maxRounds builds)
```

The deterministic steps go through the `factory` command (the factory CLI,
on your PATH while this plugin is enabled). Run it from the repository root.
Run `factory config --json` and require `contractVersion: 1`. SessionStart
pins the digest into the session environment. Use
`data.policy.maxParallel`, `data.policy.maxRounds`, and `data.policyDigest`.
The CLI, station checks and hooks must use that digest. For a live run require
`data.sessionPolicyPinned: true`; if it is false, restart the session after
loading the factory plugin. Do not run the legacy line unattended.
If configuration is missing, tell the user to run `/factory:init` and stop.

The stations are this plugin's subagents: `factory:spec-writer`,
`factory:builder`, `factory:evaluator` and `factory:approver`.

## Arguments: $ARGUMENTS

A number N runs up to N tickets. A ticket id runs that ticket. Nothing runs up
to `maxParallel` tickets.

For `--dry-run`, run only `factory preflight --json --dry-run` and, if it
passes, `factory next <N> --json --dry-run` or `factory show <id> --json --dry-run`.
Show the selection and pending reconciliation. Stop without writing specs,
changing tickets, calling remotes, or dispatching any station.

### 1. Preflight
Run `factory preflight --json`. If it fails, print the problems and stop.

### 2. Pick work
- With a ticket id, read `factory show <id> --json`; use it only if `data.ticket.status` is `ready`.
- Otherwise run `factory next <N> --json` and use `data.ready` (N defaults to `maxParallel`). In canary mode pass N=1, whatever N was given, so the one-ticket-per-session rule holds.
- If nothing is ready, print the board and stop.

### 3. Spec station (parallel)
For every picked ticket, launch a `factory:spec-writer` subagent in the same message
so they run in parallel. Prompt: `Return the draft spec for <id> without writing files.`
followed by the ticket text (`data.markdown` from `factory show <id> --json`): the spec-writer cannot
run commands, and the ticket may be on another branch.
The supervisor must publish the draft through the coordinator before advancing
the ticket.
- Canary mode: for each ticket run
  `factory operation-exec --json -- factory spec-accept <id> --json --text-file -`, with the
  exact draft as a quoted heredoc ("Rules of the line").
  `spec-accept` reads the operation token that `operation-exec` exports to its
  child, requires the ticket to be `ready`, validates the draft and commits it
  itself. Do this before any `set <id> specced`. Run tickets one at a time.
  If it rejects the draft, send the error to a fresh spec-writer once; if the second
  draft is rejected too, `set <id> needs-human` with the text `spec rejected: <error>`.
- Otherwise that command is not yet usable from this skill; do not publish it directly.

Then for each ticket:
- If the spec says "Needs human: yes", run `set <id> needs-human` with the reason as text and drop it.
- Otherwise run `set <id> specced`.

Outside canary mode, commit the specs so every worktree starts with them:
`factory commit-ledger "factory: specs for <ids>"`. In canary mode skip this;
`spec-accept` already committed the spec.

### 4. Build station (parallel)
Run `set <id> building` for each ticket, then launch one `factory:builder` subagent per
ticket in a single message so they run in parallel. Each prompt contains:

```
Ticket: <id> <title>
Policy digest: <digest from factory config>
Spec (factory/specs/<id>.md):
<full spec text>
<if this is a rework round>
CONTINUE FROM: <branch from the previous round>
Evaluator feedback to fix:
<feedback>
</if>
```

From each builder's report, record the branch and worktree:
`factory log <id> build` with the text `{"round":<r>,"branch":"<b>","worktree":"<w>"}`, where `<w>` is the worktree path relative to the repository root (for example `.claude/worktrees/<name>`), never an absolute host path.
If a report says check or e2e failed, treat it as an inspection FAIL with the
report as feedback. If it says `blocked`, still run the inspection station: the
evaluator decides whether the environment really stops the ticket.

### 5. Inspection station (parallel)
Run `set <id> reviewing`, then launch one `factory:evaluator` per built ticket in a
single message. Prompt: ticket id, worktree path, policy digest, and a
supervisor-provided scratch directory outside all checkouts for evidence.
Record: `log <id> evaluate` with the text
`{"round":<r>,"verdict":"PASS|FAIL|BLOCKED","feedback":"<short>","notes":"<notes>"}`.
Copy `notes` from the evaluator's JSON block without dropping an item: the pull request or the
stuck-ticket issue shows them to the person who reviews. Leave the field out only if it is missing or empty.

On FAIL:
- If this ticket has had fewer than `maxRounds` builds, go back to step 4 for
  this ticket with a fresh builder, `CONTINUE FROM` its branch, and the feedback.
- Otherwise `set <id> needs-human "failed inspection <maxRounds> times"`.

On BLOCKED: do not start another build, whatever rounds are left; a builder cannot
fix the environment. Run `set <id> needs-human` with the text `blocked: <what could not run>`.

### 6. Approval gate
For each PASS, launch a `factory:approver` with the ticket id, branch, verdict and policy digest.
Run `factory escalation-check <branch> --json` yourself and read `data.mustEscalate`
and its reasons; the approver's decision never overrides it.
Record: `log <id> approve` with the text
`{"decision":"MERGE|ESCALATE","reason":"<reason>","mustEscalate":<true|false>}`.
- MERGE and `mustEscalate` false: `set <id> approved`.
- Otherwise: `set <id> needs-human` with the reason as text; if `mustEscalate` is true and
  the approver said MERGE, use `escalation-check: <reasons>`.

**Canary mode ends here.** Do not run step 7 or step 8. Print, for each
`approved` or escalated ticket, exactly one of:
- when `data.policy.pullRequests` is set (ADR 007):
  `<id> <status>; human: merge or close the PR that factory pr-sync opens`
- otherwise: `<id> approved; human: factory human-approve <id> <branch> "REASON" && factory merge <id> <branch>`

Leave `REASON` as it is: the person types it. Do not run `pr-sync` yourself: the operator's wrapper runs it after this
session, outside the model, because it pushes and merges. Do not merge. Then stop.

### 7. Merge queue (non-canary only)
With `data.policy.ledger` set (ADR 010) `factory merge` refuses: print what canary mode prints
with `pullRequests` set, and go to step 8. Otherwise print, for each `approved` ticket, exactly:
`<id> approved; human: factory human-approve <id> <branch> "REASON" && factory merge <id> <branch>`
(with `REASON` left for the person to type) and go to step 8. The human accepts every merge. `human-approve` records the
candidate commit, base and policy digest; `merge` recomputes policy before merging.

### 8. Close out (non-canary only)
Run `factory commit-ledger "factory: run finished"`, then
`factory board`. Finish with one line per ticket:
`<id>  merged | approved, awaiting human merge | needs human: <reason>`.
With `pullRequests` set, "awaiting human merge" means "awaiting the PR decision".

## Rules of the line

- Never put a draft, a reason or another text a step names in a shell argument: a quote, a
  backtick or `$(...)` in it would change it or run as a command. Pass it on stdin with
  `--text-file -` and a quoted heredoc. `<end>` is `TEXT_` and eight random letters and digits
  that you make up for each call: a text that contains the closing line would end early, and
  its next lines would run as commands. No line is indented, the closing one included.

```
factory set <id> needs-human --text-file - <<'<end>'
<text, exactly as written>
<end>
```

- When `data.policy.pullRequests` is not set, no pull request or issue shows the evaluator's notes.
  Print them under the ticket's final line, in addition to the format steps 6 to 8 give, so
  the person reads them before accepting.
- You are the only writer of `factory/tickets/` and `factory/runs/`, and only through the CLI.
- Never edit product code. If something needs fixing, it goes back through a builder.
- Never skip the evaluator. The builder does not grade its own work.
- Never merge without an approver MERGE or a human `/factory:approve`. In canary mode never merge at all.
- When unsure, stop the line: set the ticket to `needs-human` with a reason. A
  stopped ticket costs a few minutes of a person's time. A wrong merge costs more.
