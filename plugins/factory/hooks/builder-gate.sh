#!/usr/bin/env bash
# SubagentStop hook for the builder: the stop cord.
# A builder cannot report "done" while checks fail or work is uncommitted.
# Blocking sends the reason back to the builder as its next instruction.
# After MAX_BLOCKS attempts the gate lets it stop, and the builder's report
# says the checks failed, so the orchestrator escalates instead of looping.
set -uo pipefail

MAX_BLOCKS=3
input=$(cat)
message=$(jq -r '.last_assistant_message // empty' <<<"$input") || exit 2
cwd=$(jq -r '.cwd // empty' <<<"$input") || exit 2
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [[ -n "$cwd" ]]; then cd "$cwd" || exit 2; fi

# The builder ends its report with "WORKTREE: <path>". Fall back to cwd. A reported
# path is accepted only when it is the session cwd or a worktree git lists for this repo.
reported=$(grep -m1 -oE '^WORKTREE: .+' <<<"$message" | sed 's/^WORKTREE: //')
worktree=$PWD
if [[ -n "$reported" && "$reported" != "$PWD" ]]; then
  git -C "$PWD" worktree list --porcelain | grep -Fxq "worktree $reported" || exit 2
  worktree=$reported
fi

if ! resolved=$("$here/../bin/factory" config --root="$worktree" --json); then
  jq -n '{decision: "block", reason: "Cannot verify the coordinator policy or worktree. Resolve the factory error before finishing."}'
  exit 0
fi
worktree=$(jq -er 'select(.contractVersion == 1) | .data.checkoutRoot' <<<"$resolved") || exit 2
check_cmd=$(jq -er '.data.policy.commands.check' <<<"$resolved") || exit 2

counter="$worktree/.factory/gate-blocks"
mkdir -p "$worktree/.factory"
blocks=$(cat "$counter" 2>/dev/null || echo 0)

problems=""
if [[ -n "$(git -C "$worktree" status --porcelain -- . ':!.factory')" ]]; then
  problems+="You have uncommitted changes. Commit your work before finishing."$'\n'
fi
if ! out=$(cd "$worktree" && bash -c "$check_cmd" 2>&1); then
  problems+="'$check_cmd' is failing. Last lines:"$'\n'"$(tail -n 25 <<<"$out")"$'\n'
fi

if [[ -z "$problems" ]]; then
  rm -f "$counter"
  exit 0
fi

if (( blocks >= MAX_BLOCKS )); then
  rm -f "$counter"
  exit 0
fi

echo $((blocks + 1)) >"$counter"
jq -n --arg r "Not done yet (gate attempt $((blocks + 1)) of $MAX_BLOCKS). $problems Fix this, commit, then finish with the required report." \
  '{decision: "block", reason: $r}'
exit 0
