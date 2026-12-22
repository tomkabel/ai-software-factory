#!/usr/bin/env bash
# PostToolUse hook for Write|Edit: error-proof each edit as it happens.
# Runs the per-file checks listed under `editChecks` in factory/config.json
# for the edited file. A failing check goes straight back to the agent that
# made the edit (exit 2 sends stderr to Claude), so mistakes are caught at the
# station instead of three stages later.
#
#   "editChecks": { "*.ts": "npx --no-install tsc --noEmit -p .", "*.py": "ruff check {file}" }
#
# Keys are globs matched against the path relative to the repository root
# (`*` also matches `/`). `{file}` is replaced with that path. Commands run
# from the root of the checkout the file lives in.
set -uo pipefail

input=$(cat)
file=$(jq -r '.tool_input.file_path // empty' <<<"$input") || exit 2
cwd=$(jq -r '.cwd // empty' <<<"$input") || exit 2
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [[ -n "$cwd" ]]; then cd "$cwd" || exit 2; fi
[[ -z "$file" || ! -f "$file" ]] && exit 0

# Outside a git repository there are no editChecks to run.
git -C "$(dirname "$file")" rev-parse --show-toplevel >/dev/null 2>&1 || exit 0
errlog=$(mktemp) || exit 2
trap 'rm -f "$errlog"' EXIT
if ! resolved=$("$here/../bin/factory" config --file="$file" --json 2>"$errlog"); then
  # A checkout without factory/config.json is not factory-enabled. Any other failure must reach the agent.
  grep -q 'not found\. Run /factory:init' "$errlog" && exit 0
  echo "Edit check could not read the factory policy for $file:" >&2
  head -n 30 "$errlog" >&2
  exit 2
fi
root=$(jq -er 'select(.contractVersion == 1) | .data.checkoutRoot' <<<"$resolved") || exit 2
rel=$(jq -er '.data.editedPath' <<<"$resolved") || exit 2
checks=$(jq -r '.data.policy.editChecks | to_entries[] | [.key, .value] | join("\t")' <<<"$resolved") || exit 2

while IFS=$'\t' read -r pattern cmd; do
  [[ -z "$pattern" ]] && continue
  # shellcheck disable=SC2053
  [[ "$rel" == $pattern ]] || continue
  quoted=$(printf '%q' "$rel")
  cmd="${cmd//\{file\}/"$quoted"}"
  if ! out=$(cd "$root" && bash -c "$cmd" 2>&1); then
    echo "Check failed after editing $rel ($cmd):" >&2
    head -n 30 <<<"$out" >&2
    exit 2
  fi
done <<<"$checks"
exit 0
