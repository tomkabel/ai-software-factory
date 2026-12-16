---
description: Runs the software factory line. Picks ready tickets, writes specs, builds them in parallel worktrees, inspects, approves, and merges one at a time.
argument-hint: "[N | ticket-id] [--dry-run]"
allowed-tools: Bash(factory *)
disable-model-invocation: true
---

# The factory line

Live dispatch remains disabled until the coordinator ownership protocol has
passed its disposable-clone qualification. Do not start stations or run the
listener as part of this checkout's 3a rehearsal.

Unless this is a `--dry-run`, **stop here**: do not select tickets, write specs,
or mutate factory state. The cross-clone authority and execution recovery proof
is incomplete. Report `factory coordinator-status --json` and direct the
operator to `docs/handoffs/3a-implementation-handoff.md`. The live workflow below
is a retained reference only; it is not authorized until qualification passes.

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
- Otherwise run `factory next <N> --json` and use `data.ready` (N defaults to `maxParallel`).
- If nothing is ready, print the board and stop.

### 3. Spec station (parallel)
For every picked ticket, launch a `factory:spec-writer` subagent in the same message
so they run in parallel. Prompt: `Return the draft spec for <id> without writing files.`
The supervisor must publish the draft through the coordinator before advancing
the ticket. That command does not yet exist; do not publish it directly.
Then for each ticket:
- If the spec says "Needs human: yes", run `set <id> needs-human "<reason>"` and drop it.
- Otherwise run `set <id> specced`.

Commit the specs so every worktree starts with them:
`factory commit-ledger "factory: specs for <ids>"`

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
`factory log <id> build '{"round":<r>,"branch":"<b>","worktree":"<w>"}'`
If a report says check or e2e failed, treat it as an inspection FAIL with the
report as feedback.

### 5. Inspection station (parallel)
Run `set <id> reviewing`, then launch one `factory:evaluator` per built ticket in a
single message. Prompt: ticket id, spec path, worktree path, policy digest, and a
supervisor-provided scratch directory outside all checkouts for evidence.
Record: `log <id> evaluate '{"round":<r>,"verdict":"PASS|FAIL","feedback":"<short>"}'`

On FAIL:
- If this ticket has had fewer than `maxRounds` builds, go back to step 4 for
  this ticket with a fresh builder, `CONTINUE FROM` its branch, and the feedback.
- Otherwise `set <id> needs-human "failed inspection <maxRounds> times"`.

### 6. Approval gate
For each PASS, launch a `factory:approver` with the ticket id, branch, spec path, verdict and policy digest.
Record: `log <id> approve '{"decision":"MERGE|ESCALATE","reason":"<reason>"}'`
- ESCALATE: `set <id> needs-human "<reason>"`.
- MERGE: `set <id> approved`.

### 7. Merge queue (one at a time)
Merge approved tickets one by one, never in parallel:
`factory merge <id> <branch>`
- exit 0: merged.
- exit 3 with `result: "conflict"` (Git merge conflict):
  if the ticket has builds left, send it back to step 4 with
  `CONTINUE FROM: <branch>` and the feedback "Merge conflict with the latest
  main. Merge main, resolve, re-run checks." Otherwise `set <id> needs-human`.
- exit 4 (checks fail after merging): `set <id> needs-human "checks fail on main after merge"`.
- Any other nonzero exit: stop. Report the diagnostic; do not turn a policy or identity conflict into builder rework.

### 8. Close out
Run `factory commit-ledger "factory: run finished"`, then
`factory board`. Finish with one line per ticket:
`<id>  merged | needs human: <reason>`.

## Rules of the line

- You are the only writer of `factory/tickets/` and `factory/runs/`, and only through the CLI.
- Never edit product code. If something needs fixing, it goes back through a builder.
- Never skip the evaluator. The builder does not grade its own work.
- Never merge without an approver MERGE or a human `/factory:approve`.
- When unsure, stop the line: set the ticket to `needs-human` with a reason. A
  stopped ticket costs a few minutes of a person's time. A wrong merge costs more.
