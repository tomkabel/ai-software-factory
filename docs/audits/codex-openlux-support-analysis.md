# Codex + OpenLux support analysis

Date: 2026-12-17  
Scope: source audit, isolated probes, backend design, and vertical-slice readiness.  
Status: audit and design complete; implementation blocked by explicit factory authority and sandbox gaps.

## Executive finding

The factory workflow is coupled to Claude Code at dispatch, station definition, plugin hooks, and listener launch. Its coordinator, ticket, policy, evaluator, and merge logic are largely harness-independent. The least disruptive path is a backend seam in the factory supervisor with Claude remaining the default and a Codex headless adapter selected per station. Start with the builder only; keep spec writing, evaluation, and approval on Claude until each receives its own qualification.

The Codex CLI at this checkout can call OpenLux, return structured JSONL, run shell commands, follow a project `AGENTS.md`, edit an isolated worktree, and run Codex lifecycle hooks. The installed external `codex-delegate` writable path uses `danger-full-access`. The narrower Codex `workspace-write` sandbox did not write files in the live probe and reported that the delegated shell command rejected `--sandbox-policy-cwd`. Therefore the current delegate does not establish the required guarantee that a builder cannot write outside its worktree.

No code or factory state was changed. Live factory execution is currently disabled: coordinator registration is `null`, the coordinator reports `snapshot: true`, `sessionPolicyPinned` is false, and `supervisedCanary` is null. The active policy also escalates all `plugins/` and `factory/` changes. The authority assembly, typed governed provider, authorized ingest execution, and signed checkpoint receipt named by the task context are not present. A real Codex/Claude ticket comparison cannot be safely run from this state.

## Part 1: coupling audit

Each item is classified as portable, needs an adapter, or Claude-only without a direct Codex equivalent.

| Area | Evidence and finding | Classification |
|---|---|---|
| Station definitions and tiers | The builder declares `model: sonnet`, worktree isolation, and Claude-specific tool names (`plugins/factory/agents/builder.md:1-7`). Evaluator and approver are read-only agents at `opus` (`plugins/factory/agents/evaluator.md:1-7`, `plugins/factory/agents/approver.md:1-7`); spec-writer is `opus` (`plugins/factory/agents/spec-writer.md:1-6`). | Claude station metadata needs an adapter. Agent responsibilities and acceptance prompts are portable; Claude tool declarations, model names, and native isolation are Claude-only. |
| Run skill and entry points | `/factory:run` is a Claude plugin skill, allows only `Bash(factory *)`, and dispatches `factory:spec-writer`, `factory:builder`, `factory:evaluator`, and `factory:approver` as subagents (`plugins/factory/skills/run/SKILL.md:1-6, 42-66`). Its canary budget wrapper explicitly calls `claude -p` (`:29-40`). `approve`, `reject`, `init`, `add`, and other entry points are likewise Claude skills (`plugins/factory/skills/*/SKILL.md`, for example `approve/SKILL.md:1-5`). | Claude slash commands and subagent dispatch are Claude-only. Keep them as supervisor entry points; add an adapter at the station-dispatch boundary. |
| Plugin hooks and environment | Hook configuration uses Claude event names and `$CLAUDE_PLUGIN_ROOT` (`plugins/factory/hooks/hooks.json:1-27`). `pin-policy.sh` requires `CLAUDE_ENV_FILE` and `CLAUDE_PROJECT_DIR`, then exports `FACTORY_POLICY_DIGEST` (`pin-policy.sh:4-18`). `check-edit.sh` expects Claude `Write|Edit` payloads (`check-edit.sh:1-25`). `builder-gate.sh` consumes `last_assistant_message` and returns Claude's `decision: block` payload (`builder-gate.sh:1-24, 44-52`). | Policy semantics are portable; lifecycle names, payload schemas, environment injection, and blocking behavior need a Codex adapter. |
| Worktrees and protected paths | The CLI preflight requires `.claude/worktrees` in `.gitignore` (`plugins/factory/scripts/cli.ts:195-204`) and the builder instructions forbid edits to `.claude/` and `factory/` (`agents/builder.md:41-47`). Config and template escalation lists contain `.claude/` and `.claude-plugin/` (`factory/config.json:20-27`, `plugins/factory/templates/config.json:18-26`). | Git worktrees and protected path checks are portable; hard-coded directory convention needs generalization. Escalation of Claude packaging is Claude-only, while `plugins/` and `factory/` must remain protected. |
| Model tier validation and ADR coverage | Policy parsing allows only `haiku|sonnet|opus`, reads tiers from Claude agent Markdown, and rejects a configured model that differs (`plugins/factory/scripts/policy.ts:11-13, 145-163`). ADR 003 documents the current station tiers and forbids treating same-vendor tiers as independent evaluation (`docs/decisions/003-model-tiers.md:1-9`). `test/decision-coverage.test.ts:38-46` enforces this tie. | Claude tier vocabulary is Claude-only; station identity and routing policy are portable. Add a separate backend/model/effort configuration rather than silently redefining these tiers. |
| Claude process launch and transcript/cost data | The issue listener requires and launches `claude -p`, then saves `factory/runs/<id>.claude.json` and reads `total_cost_usd` (`plugins/factory/scripts/listen-issues.sh:19, 41, 76-86`). CLI cost reporting reads only that Claude-specific record (`plugins/factory/scripts/cli.ts:682-691`). No factory source match was found for reading Claude session IDs or transcript content. | Process launch and accounting need adapters. No Claude transcript/session dependency was found in the searched factory source. |
| Run records | The current run record carries ticket, title, timestamps, outcome, and generic stage events; it has no explicit backend or model field (`plugins/factory/scripts/cli.ts:72-85`). | Portable schema; extend it additively with backend, model, and effort metadata per station event. |
| Product LLM | `src/llm.ts` is the Paper Tracker's OpenRouter chat-completions client, separate from the factory station process (`src/llm.ts:50-76`). Its fixture key hashes messages, temperature, and maxTokens while intentionally omitting model (`src/llm.ts:81-99`). | Keep product inference on OpenRouter. OpenLux is a factory worker backend, not a second product provider. The existing model-independent fixture contract remains unchanged. |
| CI and import graph | CI covers Node 22.18.0 and 26.15.0 (`.github/workflows/check.yml:11-35`) and runs the import-graph gate (`:36-45`). The architecture rule says factory domain code cannot depend on adapters (`docs/architecture.md:50-63`); `test/architecture-imports.test.ts:59-64` exercises the domain-to-adapter rejection. | Portable. Put the backend port at the domain/application boundary and keep Codex process management in an adapter invoked by the CLI composition layer. |

Other relevant coupling: `/factory:init` installs Claude settings and resolves plugin resources via `${CLAUDE_PLUGIN_ROOT}` (`plugins/factory/skills/init/SKILL.md:45, 93-121, 141`). The README documents Claude marketplace installation (`plugins/factory/README.md:16-26`) and the environment expansion constraint (`:100-115`). These need either a Codex install path or explicit documentation that Codex is only a worker under the Claude supervisor.

## Part 2: empirical probes

All model and browser-independent probes ran through `batch-slice` in disposable `/tmp` checkouts. Evidence is under `/tmp/codex-support-probe-20261217/`; the successful writable delegate transcript is also recorded in `/home/tomkabel/.local/state/agent-delegate/20261217T120401-codex-1991732.jsonl`. No credentials were printed or copied into the evidence files.

| Probe | Result | Evidence / limits |
|---|---|---|
| OpenLux Responses, read-only | `codex-cli 0.177.0`, `gpt-6.1-sol`, exit 0, exact answer `CODEX_OPENLUX_PROBE_OK`, 11.076 seconds. JSONL events observed: `thread.started` (with `thread_id`), `turn.started`, `item.completed` where `item.type=agent_message` and `phase=final_answer`, then `turn.completed`. `-o` also saved the final answer. | `codex-readonly.jsonl`, `codex-answer.txt`, and `codex-stderr.txt`. Usage: 24,577 input tokens (21,120 cached), 12 output tokens, 0 reasoning tokens. The endpoint did not report dollars or price; per-call cost is unverified. One initial bad `-a` invocation exited 2 before making a request. |
| Delegate completion contract | The documented `codex-delegate` call wrote the exact requested file, returned exit 0 and a session/thread ID in its final stderr metadata, and completed in 19.168 seconds. Delegate contract documents 0 success, 64 loop-guard refusal, 65 read-only fingerprint violation, and 124 timeout (`/home/tomkabel/Documents/claude-delegate/SKILL.md:37-45`). | `delegate-stdout.txt`, `delegate-stderr.txt`, and the delegate JSONL path above. Invalid-model behavior and cost reporting were not re-probed for this project. |
| Shell, edit, and `AGENTS.md` | The delegate read the scratch `AGENTS.md`, ran `pwd`, and created only the named file with exact bytes. | Delegate transcript and `probe-output.txt` in the scratch checkout. This verifies the documented delegate path, not the narrower Codex sandbox. |
| Codex hooks | With `features.hooks=true`, trusted scratch hooks ran `SessionStart`, `PreToolUse`, `PostToolUse`, and `Stop` for a direct Codex request. No subagent was spawned, so `SubagentStop` did not fire in that probe. | `hooks-live.jsonl`, `hooks-live.stderr`, and `hook-events-live.txt`. Hook definitions were isolated to `/tmp` and wrote event names only. |
| Hook event mapping | Current Codex docs list `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`, `UserPromptSubmit`, `SubagentStop`, `Stop`, `PreModelRequest`, `PostModelRequest`, `Interrupt`, `SessionStart`, `SubagentStart`, and `SessionEnd`. Session start can pin the factory policy; `PostToolUse` can run edit checks; Codex `SubagentStop` is the nearest hook to the Claude builder gate. A standalone Codex worker is the main thread, however, so its completion should be gated by the external supervisor after `Stop`/process completion, not by `SubagentStop`. | Saved official docs: `/tmp/codex-support-probe-20261217/hooks-doc.md`. Codex hook payloads and decisions differ from Claude's and need translation. |
| MCP | Codex presented a configured filesystem MCP call during the first capability attempt, but it failed with “required approval is unavailable.” An actual successful MCP tool call is unverified. | `capabilities.jsonl`. The local Codex configuration has MCP server declarations; no secret values are in this report. |
| Workspace-write isolation | Two direct `workspace-write` attempts did not create the target file. The usable-sandbox probe reported that the shell command failed because the installed `codex` rejected `--sandbox-policy-cwd`. | `capabilities-2.jsonl`, `workspace-write-2.jsonl`, and their stderr files. This is a hard blocker to an unattended, worktree-confined worker on this installed version. |
| Model suitability | The read-only response and a small file-editing task succeeded through `codex-delegate` with the configured OpenLux model. This verifies basic Responses compatibility only. | No evaluator-quality, long-context builder, tool-call reliability, pricing, or matched Claude comparison was run. These remain unverified. |

The delegate's writable mode passes `--sandbox danger-full-access` (`/home/tomkabel/Documents/claude-delegate/bin/agent-delegate:80-103`). Its documented contract relies on a clean/scratch worktree and builder instruction to stay there; this is not an OS-enforced boundary. `-R` uses read-only mode and a before/after Git fingerprint, which is unsuitable for a builder. Current Codex help exposes `read-only`, `workspace-write`, and `danger-full-access`; this local OpenLux setup did not produce a working `workspace-write` edit.

## Part 3: design

### Alternatives and score

Scores are 1 (poor) to 5 (strong), judged against the stated goals and inspected code, not user-quality or cost measurements.

| Option | Claude behavior preserved | Small first slice | Same common gates | Isolation confidence | Maintenance | Total / 25 |
|---|---:|---:|---:|---:|---:|---:|
| Codex as headless station worker through `codex-delegate` | 5 | 5 | 4 | 1 | 4 | 19 |
| Native Codex port of skills, agents, hooks, and dispatch | 2 | 1 | 3 | 2 | 2 | 10 |
| Claude-only | 5 | 5 | 5 | 5 | 5 | 25 |

The Claude-only score is a baseline, not a solution to the cross-harness goal. The headless worker is recommended for a controlled builder pilot because it leaves the existing Claude stations and plugin behavior intact and can call the same CLI policy and checks. Its low isolation score is a release blocker: `danger-full-access` can write outside the worker checkout, and the narrower sandbox failed here. A Codex native port would offer a first-class CLI workflow but duplicates dispatch, station packaging, setup, permission semantics, and lifecycle handling before the backend seam is proven. Claude-only preserves all current behavior but gives up the requested Codex builder.

### Backend seam and routing

- Keep `claude` as the default backend and preserve existing station markdown, slash commands, hook behavior, and Claude-specific model tiers unchanged.
- Add a per-station routing value with `backend: "claude" | "codex"`. Keep it `claude` for every station by default. The only initial eligible override is `builder`; reject unsupported station/backend combinations rather than silently falling back.
- Keep Claude tier names in the current `models` field because `policy.ts` derives and validates them from Claude agent frontmatter. Add explicit backend-specific Codex model and effort settings beside routing; do not imply `sonnet` or `opus` are quality-equivalent to a Codex model.
- Define a backend-neutral station request/result contract in the factory domain/application layer. The CLI supervisor selects the adapter; the Codex adapter owns command construction, JSONL parsing, timeout, model/effort and sandbox settings. The domain must not import the adapter.
- Use `/factory:run` as the coordinator/supervisor. For a routed builder, it launches Codex in the admitted worker worktree via the existing delegate contract. Spec-writer, evaluator, and approver remain Claude agents. No native Codex slash-command port is required for the first slice.
- Treat `src/llm.ts` and its fixture hashing as product-owned and unchanged. Factory worker transcript/model evidence belongs in the run record, not the product LLM fixtures.

### Config and decisions

Proposed additive config shape (illustrative; disabled by default):

```json
{
  "stationBackends": {
    "default": "claude",
    "builder": "claude"
  },
  "codex": {
    "enabled": false,
    "command": "codex-delegate",
    "models": { "builder": "gpt-6.1-sol" },
    "efforts": { "builder": "high" },
    "sandbox": "workspace-write"
  }
}
```

The schema must validate the station keys, backend names, eligible Codex stations, model strings, effort enum, and sandbox allowlist. `enabled:false` and Claude routing preserve current behavior. Do not ship `workspace-write` as qualified until the exact installed CLI/API combination can create a file while leaving an outside sentinel unchanged. Do not substitute `danger-full-access` without an external sandbox that makes every path outside the worker read-only.

Add ADR 009 for backend dispatch and the default-off station-routing policy. Add an ADR 010 for worker isolation, approval, model/effort configuration, and what evidence permits enabling a station. Update `test/decision-coverage.test.ts` to require both records and verify config values against them. Keep ADR 003 tied to the existing Claude agent tiers; only revise it if the Claude station assignments themselves change.

### Run record and shared gates

- Add station start/completion metadata to generic `RunEvent` entries: backend, requested model, reported model (when available), reasoning effort, session/thread ID, exit code, and usage tokens. Keep cost nullable with an explicit unknown state; never derive dollars from tokens without a current price source.
- Preserve the existing ticket, event, and outcome structure so old run records remain readable. Continue to store raw provider logs outside factory state unless a redacted, retention-reviewed format is specified.
- Extract the deterministic policy check and builder completion gate into a shared CLI operation used by both Claude hooks and the Codex supervisor. Both paths must require the same policy digest, worker root, clean committed worktree, and configured `check` command.
- Claude keeps `PostToolUse` edit checks and `SubagentStop` gating. Codex uses trusted `PostToolUse` hooks where available, plus mandatory supervisor-side checks on every changed file and the same completion gate after process exit. Hook failure or missing policy context fails closed.
- Evaluation and approval continue to inspect the same spec, diff, test evidence, and screenshot policy regardless of builder backend. Backend identity must not weaken thresholds or automatically remove human escalation.

### Ordered ticket breakdown

Each ticket should stay below `maxDiffLines: 400` and avoid protected `plugins/`/`factory/` writes until coordinator approval and a policy revision are explicitly authorized.

1. **Specify backend routing**: ADR 009/010, config schema proposal, defaults, supported station matrix, and test coverage. No execution path change.
2. **Add backend-neutral station contract**: request/result types, validation, and fixture-driven adapter tests. Preserve the Claude default and existing station model checks.
3. **Add Codex JSONL adapter in disabled mode**: launch contract, model/effort mapping, timeout/exit handling, exact final-answer extraction, session ID and usage capture; deterministic tests for success, turn failure, malformed/incomplete JSONL, timeout, and wrong model. No live API fixture.
4. **Add an enforceable worker boundary**: prove the Codex process can write inside the worker and cannot write a sentinel outside it; test loop guard and policy pin handoff. Do not enable Codex if only `danger-full-access` works.
5. **Share policy and builder gates**: common CLI checks called by both Claude hooks and Codex supervisor; test missing/stale pin, uncommitted files, invalid root, failed checks, and gate retry limits.
6. **Route builder only**: opt-in one builder station to Codex; preserve all other stations on Claude. Record backend/model/effort/session in run events; keep evaluator and approval policy identical.
7. **Matched vertical-slice qualification**: run the same small ticket once per backend in isolated authorized worktrees, compare evaluator result and policy gates, capture exact transcripts and cost source, then decide whether to enable the option.

### Risks

- **Worktree escape:** current writable delegate is full access; the proven `workspace-write` path failed. This blocks an unattended builder.
- **Secrets and MCP:** Codex user config contains provider and MCP credentials. Keep keys in environment variables, never copy config or logs wholesale, and test MCP approval separately. The MCP probe failed approval.
- **Nested delegation:** pass and test `AGENT_DELEGATE_DEPTH` and chain markers at the factory dispatch boundary; loop guard exit 64 must fail the station and not trigger a retry storm.
- **Cost:** OpenLux returned token counts, not price. Do not claim a call cost or compare it with Claude until a current price source and billing evidence are available.
- **Node/Playwright:** the repo CI spans Node 22.18.0 and 26.15.0; the builder's checks and Playwright browsers still need verification under both. No suite was run as part of this read-only audit.
- **Provider behavior:** one trivial text response and one small file edit do not establish the model's ability to perform ticket-sized work or the evaluator's independence.

## Part 4: vertical slice readiness

Not run. Factory coordinator status is unregistered with `snapshot: true` and no active operation; current policy has canary disabled and no session policy pin. Factory live dispatch explicitly stops when canary is off (`plugins/factory/skills/run/SKILL.md:10-20`). In addition, `plugins/` and `factory/` are protected by the always-escalate policy, and no outside-worktree write isolation passed. Running either a Claude ticket or a Codex ticket here would bypass the existing authority and safety gates.

To resume Part 4, an authorized coordinator must be registered and checkpointed, the Codex worker boundary must pass an outside-sentinel test, and the designated authority must permit the backend/adapter changes. Then run one identical small ticket per backend and capture both full evaluator results. `npm run check`, omission-proving tests, and e2e remain required under `batch-slice` after implementation.

## Verified and unverified

Verified: source couplings cited above; Codex 0.177.0 reaches OpenLux and returns a valid final answer/session ID; Codex delegate can read `AGENTS.md`, run shell, and edit an isolated checkout; lifecycle hooks for session start, pre/post tool use, and stop ran in a trusted scratch repository; current writable delegate uses full-access mode; factory dispatch is not registered, canary is disabled, and policy is not pinned.

Unverified: actual MCP success; Codex `SubagentStop` runtime; dollar cost per OpenLux request; ticket-scale model quality; a matched Claude/Codex evaluation; a confined writable sandbox; Node/Playwright test results for this change; all Part 4 criteria.
