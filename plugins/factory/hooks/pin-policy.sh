#!/usr/bin/env bash
set -uo pipefail

[[ -n "${CLAUDE_ENV_FILE:-}" ]] || exit 0
[[ -n "${CLAUDE_PROJECT_DIR:-}" ]] || exit 0
[[ -x "${CLAUDE_PLUGIN_ROOT:-}/bin/factory" ]] || exit 0

factory="${CLAUDE_PLUGIN_ROOT}/bin/factory"
if ! config=$(env -u FACTORY_POLICY_DIGEST "$factory" config --root="$CLAUDE_PROJECT_DIR" --json); then
  echo "factory: cannot pin session policy" >&2
  exit 0
fi

digest=$(jq -er 'select(.contractVersion == 1) | .data.policyDigest' <<<"$config") || exit 0
if [[ -z "${FACTORY_POLICY_DIGEST:-}" ]]; then
  printf 'export FACTORY_POLICY_DIGEST=%q\n' "$digest" >>"$CLAUDE_ENV_FILE"
elif [[ "$FACTORY_POLICY_DIGEST" != "$digest" ]]; then
  echo "factory: session policy differs from coordinator policy; factory commands will reject this session" >&2
fi
