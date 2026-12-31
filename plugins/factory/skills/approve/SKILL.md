---
description: A person has reviewed an escalated factory ticket and accepts it. Sends it through the merge queue.
argument-hint: "<ticket-id>"
allowed-tools: Bash(factory *)
disable-model-invocation: true
---

# Approve $ARGUMENTS

If `data.policy.pullRequests` is set (ADR 007) and the ticket's run record has a
`pr` event without a later `pr-decision`, tell the user to merge that PR instead
and stop: merging on GitHub is the approval, and `factory pr-sync` records it.

The `factory` command is the factory CLI. Run it from the repository root.

First run `factory config --json`; require `contractVersion: 1` and pass
`--policy-digest <data.policyDigest>` to each command below.

1. Run `factory show <id> --json` and find the branch of the last `build` event in
   `data.run.events`. If `data.ticket.status` is not `needs-human` or has no build, say so
   and stop. When `data.policy.supervisedCanary.enabled === true` (ADR 006), also
   accept `approved`.
2. Run `factory preflight --json`. If it fails, print the problems and stop.
3. Run `factory human-approve <id> <branch> --text-file - <<'<end>'`, then the reason the
   person reviewed, then a line with only `<end>`: `TEXT_` and eight random letters and
   digits that you make up for this call. Never put the reason in a shell argument: a quote
   or `$(...)` in it would change it or run as a command.
   This records the exact candidate commit and policy digest. If the branch
   changes, repeat the review and approval before merging.
   With `data.policy.ledger` set (ADR 010), stop here and tell the user that `factory pr-sync`
   opens a pull request for it; merging that puts the change on the default branch.
4. Run `factory merge <id> <branch>`.
   - exit 0: merged.
   - exit 3 with `result: "conflict"` (Git merge conflict): run
     `factory set <id> needs-human "merge conflict with the latest default branch"`
     and tell the user to merge the default branch into `<branch>`, resolve,
     and run `/factory:approve <id>` again.
   - exit 4 (checks fail after merging): run
     `factory set <id> needs-human "checks fail on main after merge"`.
   - Any other nonzero exit: stop and report the diagnostic.
5. Run `factory commit-ledger "factory: <id> approved by human"` and print
   one line: `<id>  merged | needs human: <reason>`.
