#!/usr/bin/env bash
# Intake for the factory: turns GitHub issues into tickets and runs them.
#
# Label an issue `factory` and this script, running on your machine, picks
# it up, files it as a ticket, runs the line on it with Claude Code in
# headless mode, and comments the outcome back on the issue.
#
# Run it from the root of the repository the factory works on. The script
# lives in the factory plugin; /factory:init prints its full path.
#
#   <plugin>/scripts/listen-issues.sh            # poll every 60s
#   POLL_SECONDS=30 <plugin>/scripts/listen-issues.sh
#   <plugin>/scripts/listen-issues.sh --once     # one pass, then exit
#   <plugin>/scripts/listen-issues.sh --dry-run  # local preflight only
#
# The headless runs need the factory plugin installed for this repository.
# To load it from a directory instead, set FACTORY_PLUGIN_DIR to that path.
#
# Needs: gh (logged in), jq, claude, node 22.18+. Runs on your Claude plan like any other session.
set -euo pipefail

LABEL="${FACTORY_LABEL:-factory}"
PICKED="${LABEL}:picked"
POLL_SECONDS="${POLL_SECONDS:-60}"
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
factory() { "$HERE/../bin/factory" "$@"; }
if [[ $# == 1 && "$1" == --dry-run ]]; then
  factory preflight --dry-run --json
  exit 0
fi
if (( $# > 1 )) || [[ $# == 1 && "$1" != --once ]]; then
  echo 'usage: listen-issues.sh [--once | --dry-run]' >&2
  exit 2
fi
echo "listen-issues: live dispatch is disabled until coordinator execution and recovery are qualified" >&2
factory coordinator-status --json >&2 || true
exit 3
plugin_args=()
[[ -n "${FACTORY_PLUGIN_DIR:-}" ]] && plugin_args=(--plugin-dir "$FACTORY_PLUGIN_DIR")

for bin in gh jq claude; do
  command -v "$bin" >/dev/null || { echo "listen-issues: '$bin' is not installed" >&2; exit 1; }
done
config=$(factory config --json)
ROOT=$(jq -er 'select(.contractVersion == 1) | .data.coordinatorRoot' <<<"$config")
[[ $(git rev-parse --show-toplevel) == "$ROOT" ]] || { echo "listen-issues: run from the coordinator checkout at $ROOT" >&2; exit 3; }
cd "$ROOT"
FACTORY_POLICY_DIGEST=$(jq -er '.data.policyDigest' <<<"$config")
export FACTORY_POLICY_DIGEST
factory preflight --json >/dev/null

# Make sure the labels exist so the first `gh issue edit` doesn't fail.
gh label create "$LABEL" --color 5319e7 --description "Send this issue to the AI software factory" 2>/dev/null || true
gh label create "$PICKED" --color c5def5 --description "The factory has picked this issue up" 2>/dev/null || true

process_issue() {
  local number="$1" title="$2" body="$3" url="$4"

  if ! factory preflight --json >/dev/null; then
    echo "listen-issues: main checkout not ready, skipping #$number for now" >&2
    return
  fi

  local body_file id
  body_file=$(mktemp)
  printf '%s\n\nGitHub issue: %s\n' "$body" "$url" >"$body_file"
  id=$(factory add --title "$title" --body-file "$body_file" --source "github#$number")
  rm -f "$body_file"
  factory commit-ledger "factory: intake github #$number as $id" >/dev/null

  gh issue edit "$number" --add-label "$PICKED" >/dev/null
  gh issue comment "$number" --body "Picked up by the factory as \`$id\`. Running the line now." >/dev/null
  echo "listen-issues: #$number -> $id, running the line"

  # Headless Claude Code runs the same /factory:run skill you run by hand.
  # Permissions come from .claude/settings.json. Nothing can prompt, so
  # anything not allowed there is denied instead of waiting forever.
  claude -p "/factory:run $id" ${plugin_args[@]+"${plugin_args[@]}"} \
    --output-format json \
    --permission-mode acceptEdits \
    --permission-prompts none \
    >"factory/runs/$id.claude.json" || true

  local status cost
  status=$(factory show "$id" --json | jq -er 'select(.contractVersion == 1) | .data.ticket.status')
  cost=$(jq -r '.total_cost_usd // empty' "factory/runs/$id.claude.json" 2>/dev/null || true)
  factory commit-ledger "factory: $id finished as $status" >/dev/null

  local summary="The factory finished \`$id\` with status **$status**."
  case "$status" in
    merged) summary+=" The change is merged into the default branch locally." ;;
    needs-human) summary+=" It needs a person: run \`/factory:board\` to see why, then \`/factory:approve $id\` or \`/factory:reject $id <reason>\`." ;;
  esac
  [[ -n "$cost" ]] && summary+=" Estimated cost of the run: \$$cost."
  gh issue comment "$number" --body "$summary" >/dev/null
  echo "listen-issues: $id -> $status"
}

while true; do
  issues=$(gh issue list --label "$LABEL" --state open --json number,title,body,url,labels --limit 20 |
    jq -c --arg picked "$PICKED" '[.[] | select(all(.labels[]; .name != $picked))]')

  count=$(jq 'length' <<<"$issues")
  for ((i = 0; i < count; i++)); do
    process_issue \
      "$(jq -r ".[$i].number" <<<"$issues")" \
      "$(jq -r ".[$i].title" <<<"$issues")" \
      "$(jq -r ".[$i].body" <<<"$issues")" \
      "$(jq -r ".[$i].url" <<<"$issues")"
  done

  [[ "${1:-}" == "--once" ]] && break
  sleep "$POLL_SECONDS"
done
