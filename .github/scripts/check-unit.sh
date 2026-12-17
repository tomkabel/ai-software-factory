#!/usr/bin/env bash
set -euo pipefail
export LLM_FIXTURES=1
scratch=$(mktemp -d)
trap 'rm -- "$scratch/discovered"; rmdir -- "$scratch"' EXIT
reports=${CI_RESULTS_DIR:-$scratch}
if [[ "$reports" == "$scratch" ]]; then
  trap 'find "$scratch" -maxdepth 1 -type f -delete; rmdir -- "$scratch"' EXIT
fi
mkdir -p "$reports"
find test -type f -name '*.test.ts' -print0 | sort -z > "$scratch/discovered"
mapfile -d '' tests < "$scratch/discovered"
if ((${#tests[@]} == 0)); then echo 'No unit test files found' >&2; exit 1; fi
printf 'Discovered unit test files:\n'; printf '%s\n' "${tests[@]}"

factory_smoke='factory CLI smoke: real entry point and broken CLI negative control'
assert_suites() {
  local report="$1" name
  for name in \
    'GET /api/papers returns the seeded list' \
    'records every migration in schema_migrations' \
    'answers from the saved fixture when LLM_FIXTURES=1, even with a key' \
    'import graph rejects a newly introduced import cycle' \
    'factory threshold defaults remain covered by decision records' \
    "$factory_smoke"; do
    if ! awk -v name="$name" '/^ok [0-9]+ - / { line = $0; sub(/^ok [0-9]+ - /, "", line); if (line == name) found = 1 } END { exit !found }' "$report"; then
      echo "Missing passing unit test: $name" >&2
      return 1
    fi
  done
}

run_tests() {
  local report="$1"
  shift
  node --no-warnings=ExperimentalWarning --test --test-concurrency=2 --test-reporter=tap "$@" | tee "$report"
}

run_tests "$reports/unit.tap" "${tests[@]}"
assert_suites "$reports/unit.tap"

if [[ "${1:-}" != --prove-omission ]]; then exit 0; fi
product_tests=()
for file in "${tests[@]}"; do
  [[ "$file" == test/factory/cli.test.ts ]] || product_tests+=("$file")
done
run_tests "$reports/unit-without-factory.tap" "${product_tests[@]}"
if diagnostic=$(assert_suites "$reports/unit-without-factory.tap" 2>&1) ||
  [[ "$diagnostic" != "Missing passing unit test: $factory_smoke" ]]; then
  echo "Discovery guard did not reject the factory omission as expected: $diagnostic" >&2
  exit 1
fi
echo 'Discovery guard correctly rejected the run without the factory characterization suite.'
