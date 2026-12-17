---
description: Rejects a factory ticket and records one actionable kaizen item through coordinator-guarded CLI commands.
argument-hint: "<ticket-id> <reason>"
allowed-tools: Bash(factory *)
disable-model-invocation: true
---

# Reject $ARGUMENTS

The first argument is the ticket id. The remaining text is the rejection
reason. Add a separate, actionable factory improvement that addresses the
cause; do not restate the rejection reason as the kaizen item.

1. Run `factory show <id> --json` and `factory config --json`. Confirm the ticket
   exists and is not already `merged` or `rejected`. If it is terminal, stop
   without writing. Then, if `data.policy.pullRequests` from the config is set
   (ADR 007) and the run record from `show` has a `pr` event without a later
   `pr-decision`, tell the user to close that PR with a comment instead and stop:
   `factory pr-sync` records the rejection, and a `kaizen: <improvement>`
   comment line becomes the kaizen item.
2. Run `factory coordinator-status --json`. If an operation is already active,
   stop and report its identity; do not join an operation whose token was not
   supplied by its owner.
3. Form one concise, actionable improvement. Before reserving the operation,
   run `factory kaizen-add <id> --item "<improvement>" --dry-run --json`. The
   dry run validates the ticket reference, item, and kaizen file layout without
   writing. Stop if it fails.
4. Run `factory operation-begin --json`. If it fails, stop. Immediately refresh
   with `factory coordinator-status --json` and use the active operation's
   identity and expected revision for the first write. Run
   `factory set <id> rejected "<reason>" --operation-id <operation-id>
   --generation <generation> --revision <expected-revision>`.
   Immediately run `factory coordinator-status --json`; use the active
   operation's current expected revision for the next write, even if it is
   unchanged.
5. Run `factory kaizen-add <id> --item "<one-line actionable improvement>"
   --operation-id <operation-id> --generation <generation>
   --revision <current-expected-revision> --json`. The CLI validates that the
   ticket is rejected and inserts the item under `## Open` in
   `factory/kaizen.md`. Immediately run `factory coordinator-status --json`
   again and use its current expected revision for the next write.
6. Run `factory commit-ledger "factory: reject <ticket-id>"` with that refreshed
   revision. After the commit, run `factory coordinator-status --json` again,
   then finish the operation with its current generation and expected revision:
   `factory operation-finish --operation-id <id> --generation <generation>
   --revision <revision> --json`.

Pass the ticket id and reason as shell-quoted arguments. If any command fails,
stop, report the failed command and operation id, and leave recovery to the
coordinator owner. Do not retry a write with changed content, edit a file, or
partially process a rejection through another path.
