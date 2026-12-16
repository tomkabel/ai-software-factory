---
description: Reports where a factory rejection must be processed while the coordinator-backed rejection path is unavailable.
argument-hint: "<ticket-id> <reason>"
allowed-tools: Bash(factory *)
disable-model-invocation: true
---

# Reject $ARGUMENTS

Run `factory coordinator-status --json` and report the registered checkout
(`data.registration.checkout`) or, for a snapshot, the registration state
directory (`data.statePath`). Stop before changing the ticket or its kaizen
backlog: the coordinator cannot yet publish both through a governed rejection
command. Do not fall back to a direct file edit or a partial rejection.
