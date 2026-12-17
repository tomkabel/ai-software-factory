# Prompt: Codex + OpenLux support analysis

Goal: make the AI software factory in /home/tomkabel/Documents/ai-software-factory runnable on Codex CLI as well as Claude Code. Codex inference goes through the OpenLux API. Work as the maintainer. Do not write code until the audit and design exist. Do not commit or push.

Context to read first:
- Repo: CLAUDE.md, docs/architecture.md, docs/decisions/ (especially 003-model-tiers.md and 007), factory/config.json, plugins/factory/** (agents/, skills/, hooks/, scripts/, bin/, README.md). Use `graphify query` and the code-review-graph MCP before grep.
- Codex wiring: ~/.codex/config.toml. It defines model_provider "openlux", base_url https://api.openlux.ai/v1, wire_api "responses", and a key read from an env var. Never print or copy any secret from that file.
- Launching Codex headless: ~/Documents/claude-delegate (SKILL.md, bin/codex-delegate and bin/agent-delegate, tests/codex-integration.md, tests/test_codex_bwrap.py, tests/test_codex_nested_exec_live.py). Reuse its contract: -m model, -e effort mapped to model_reasoning_effort, -R read-only with a git-tree fingerprint (rc=65 on change), -s session resume, loop guard via AGENT_DELEGATE_DEPTH.

## Part 1: Coupling audit (evidence required)

Find every place the factory assumes Claude Code, with file:line. Cover at least:
- plugin agents (builder/evaluator/approver/spec-writer) and their frontmatter model tiers
- skills (/factory:run, approve, ...) and slash-command entry points
- hooks (SessionStart pin-policy, PostToolUse check-edit, SubagentStop builder-gate) and $CLAUDE_PLUGIN_ROOT
- worktree handling under .claude/worktrees/, and .claude/ in alwaysEscalate
- station model-tier names in factory/config.json and docs/decisions/003-model-tiers.md, enforced by test/decision-coverage.test.ts
- any spawn of `claude`, any reading of Claude session or transcript data
- the product LLM path, src/llm.ts (OpenRouter chat completions). Decide whether OpenLux belongs there too, and how the fixture key (SHA-256 of messages, temperature, maxTokens) stays model-independent.
- CI on Node 22.18.0 and 26.15.0, and the import-graph gate (plugins/factory domain must not depend on adapters)

Classify each coupling: portable, needs an adapter, or Claude-only with no Codex equivalent.

## Part 2: Empirical probes (run, don't assume)

Through `batch-slice -- <command>` only, parallelism at most 3. In a scratch worktree, not the main checkout:
1. `codex exec --json` against OpenLux with a trivial read-only prompt. Record the JSONL event schema, exit codes, and how the final answer and session id are reported.
2. Whether Codex can: run shell, edit files, call MCP servers, use a project AGENTS.md, and honor hooks (config has `features.hooks = true`). State what Codex's hook events are and how they map to the three factory hooks.
3. Whether the model in config (gpt-6.1-sol) and OpenLux's Responses endpoint support what the builder needs. Record cost and latency per call.
4. How to inject per-station model and reasoning effort for Codex, and what the Claude-style tiers should map to.
5. The sandbox/approval flags needed so a builder works unattended inside .claude/worktrees/ without touching the main checkout.

If the codex binary, OPENLUX_API_KEY or quota is missing, say exactly what is missing and mark every dependent claim "unverified". Do not fabricate output.

## Part 3: Design and plan

Write a design that adds a backend seam (Claude | Codex) with Claude behavior unchanged and still the default. Per factory station choose between:
- Codex as a headless worker launched via codex-delegate
- a native Codex-side port of the skills, hooks and agents

Recommend one with scored trade-offs and the loss when a Claude-only feature has no Codex equivalent. Include:
- config schema changes (factory/config.json) and the new ADR(s) that test/decision-coverage.test.ts will require
- how run records in factory/runs/ record which backend and model did the work
- how the builder-gate and policy checks stay identical for both backends, so the evaluator judges Codex output by the same bar
- an ordered ticket breakdown, each ticket small enough for maxDiffLines
- risks (secrets handling, nested delegation and loop guard, Node/Playwright versions, cost)

## Part 4: Prove one vertical slice

Implement the minimum backend seam plus the builder station on Codex+OpenLux. Run one real small ticket through it and one identical ticket through Claude.

## Outside judge: pass criteria

- `npm run check` passes, and so do `npm test -- --prove-omission` and the e2e suite under batch-slice
- the Codex-built ticket passes the same factory evaluator and policy gates as the Claude-built one, with no human-only escalation caused by the backend
- every Part 1 claim cites file:line, and every Part 2 claim is backed by a saved command transcript
- a final report lists verified results, unverified claims, and remaining limits. A missed hard target reported with real numbers counts as a result; a faked one does not.
