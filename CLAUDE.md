<!-- agent-graph:routing -->
## Knowledge graph routing

Use the graph to narrow scope, then verify exact source before editing.
An empty or stale graph result is not proof that code does not exist.

- Definition/concept: `semantic_search_nodes_tool`; callers/callees/tests: `query_graph_tool`.
- CRG matches callers by name: check each caller's file before relying on it.
- Refactor/review: `get_impact_radius_tool` and `get_review_context_tool` before reading broadly.
- Architecture: `list_communities_tool`, then `get_community_tool`; avoid unbounded graph dumps.
- Neighborhood/path exploration: `graphify query`, `graphify path`, or `graphify explain` with a budget.
- `graphify path` links nodes by structure (contains, imports), not by calls; it is not a call chain.
- After code edits: `graphify update .` (AST-only) unless an active watcher already did it.
- Graphify has no call edges inside callbacks: use CRG for callers, never Graphify alone.
- Importers: CRG misses barrel re-exports; `graphup q importers FILE` merges both graphs.
- Shell shortcut: `graphup q def|callers|callees|chain|importers|tests|outline X`.
- Fallback order: CRG targeted lookup -> Graphify exploration -> exact text search.
- Exact strings, regexes, logs, and config values: use grep directly.
<!-- /agent-graph:routing -->

# Paper Tracker

A personal research inbox for AI papers: papers come in, you triage them, read
them, and track progress. It exists to demonstrate an AI software factory: most
changes here are made by agents running the factory plugin's `/factory:run`, not by hand.

Act as the owner and long-term maintainer of this codebase. You have full authority over its architecture, design, and implementation decisions. Take end-to-end responsibility for its quality, correctness, completeness, integration, and verification.

For every task, adhere to the following standards:

1. Understand the codebase: Review the relevant implementation, dependencies, interfaces, tests, and documentation before making changes. Identify existing constraints, expected behavior, and affected components.
2. Make responsible design decisions: Prioritize simplicity, readability, maintainability, reliability, and consistency. Choose solutions that address the underlying problem rather than applying superficial fixes. Avoid unnecessary complexity and unrelated refactoring.
3. Ensure correctness and completeness: Implement all required functionality, including relevant edge cases, input validation, error handling, and failure recovery. Do not leave incomplete implementations, unresolved placeholders, or known defects within the task scope.
4. Ensure seamless integration: Update all affected components, interfaces, dependencies, configurations, and documentation. Preserve existing functionality and backward compatibility unless the requirements explicitly call for changes.
5. Verify the implementation: Add or update appropriate unit, integration, and end-to-end tests. Run applicable build, linting, type-checking, and test procedures. Investigate and resolve failures introduced by your changes.
6. Review before completion: Evaluate the final changes against the original requirements, check for regressions and unintended side effects, and confirm that the solution is coherent and maintainable.
7. Report outcomes accurately: Summarize the changes, significant design decisions, verification results, and any remaining limitations or risks. Clearly distinguish verified behavior from assumptions or checks that could not be performed.

Exercise independent engineering judgment throughout. Treat each change as something you will personally maintain over the long term, and do not consider a task complete until the implementation is fully integrated and verified to the extent possible.

## Stack

- Server: Node 22.18+ running TypeScript directly (type stripping), `node:http`, `node:sqlite`. No framework.
- Client: plain HTML, CSS and ES modules in `public/`. No build step, no runtime dependencies.
- Data: SQLite. The schema comes from numbered SQL files in `migrations/`; `data/seed-papers.json` seeds an empty database.
- LLM: `src/llm.ts` calls OpenRouter chat completions. Tests use saved fixtures, never the network.

## Commands

- `npm start` runs the app on http://localhost:3000 and loads `.env` if present (see `.env.example`).
- `npm run check` = `typecheck` + `check:imports` + `test`. Must pass before any commit. CI also runs `npm test -- --prove-omission` and the e2e suite on Node 22.18.0 and 26.15.0.
- Single unit test: `LLM_FIXTURES=1 node --no-warnings=ExperimentalWarning --test test/<file>.test.ts` (add `--test-name-pattern='<text>'` to filter).
- Single e2e spec: `LLM_FIXTURES=1 npx playwright test e2e/<file>.spec.ts`.
- `npm run e2e` runs Playwright tests. Set `PW_CHANNEL=chrome` to use installed Chrome.
- `npm run screenshot -- --out <file.png> [--path '/#/paper/1706.03762'] [--width 390] [--theme dark]` renders the app to an image.
- `npm run factory -- <command>` is the factory CLI (see `plugins/factory/scripts/cli.ts`). Inside Claude Code it is also on PATH as `factory`.
- Delete `data/papers.db` to reseed your local database.

`test`, `e2e` and `screenshot` set `LLM_FIXTURES=1`, so they run offline.

## Layout

```
src/server.ts          HTTP server: GET /api/papers, PATCH /api/papers/:id, static files
src/db.ts              migrations runner, seeding, queries
src/llm.ts             OpenRouter client with fixture mode
migrations/NNN-*.sql   schema, applied in order, tracked in schema_migrations
public/index.html      app shell (sidebar, main pane, toast region)
public/css/            tokens.css (design tokens) -> base.css -> layout.css -> components.css
public/js/main.js      boot, render loop, routing, focus, sidebar drawer
public/js/             state.js (store + selectors), api.js, router.js, status.js, tags.js, icons.js, dom.js (h helper)
public/js/views/       sidebar, list, detail, reader, states, menu, status-menu, toast
public/js/arxiv.js     arXiv abstract and PDF URLs
test/                  node:test unit tests; test/fixtures/llm/ holds LLM fixtures
e2e/                   Playwright specs, one per area; screenshot.ts
.github/scripts/       check-unit.sh (test runner), check-import-graph.mjs (architecture gate)
factory/config.json    factory policy: maxRounds, maxDiffLines, alwaysEscalate, check commands
docs/architecture.md   state ownership and import boundaries; docs/decisions/ holds ADRs for policy thresholds
```

## Boundaries

- Product code (`src/`, `public/`) never imports `plugins/factory/`. Browser `public/` never imports `src/`.
- Factory domain code never depends on adapters.
- No new import cycles. Known exception: `public/js/views/detail.js → list.js`. Do not add cross-view imports.
- The import graph check (`npm run check:imports`) enforces these rules.

Routes are hash based: `#/`, `#/to-read`, `#/reading`, `#/read`, each with optional `?tag=<name>`, `#/paper/<arxiv-id>`, and `#/paper/<arxiv-id>/read` (the in-app reader, which embeds the arXiv PDF in an iframe).

e2e tests that open the reader must answer arXiv requests with `page.route` (see `e2e/reader.spec.ts`) so they stay offline.

## Conventions

- Styles go in `public/css/`, never inline. Use the tokens in `tokens.css` for every color, size, space and radius; add a token rather than a raw value. Both light and dark themes must work.
- One client module per view under `public/js/views/`. Build DOM with `h()` from `dom.js`. Render from `state`; change state with `update()`.
- Give interactive elements an accessible name and a `data-testid` so tests and the evaluator can find them. Every control must work from the keyboard with a visible focus ring, and color must never be the only signal.
- Every user-visible behavior gets a Playwright test in `e2e/`. Server logic gets a `node:test` test in `test/`.
- e2e tests share one server and database and run one at a time. A test that changes data puts it back (see `e2e/status.spec.ts`).
- Schema changes: add a new numbered file in `migrations/` and never edit one that exists. Additive migrations merge without a human; any migration containing `DROP`, `RENAME` or `DELETE`, or any edit to an existing migration, escalates to a human.
- LLM calls go through `chat()` in `src/llm.ts`. Each request a test makes needs a fixture in `test/fixtures/llm/<key>.json`; a missing one fails with the exact path to create.
- The fixture key is a SHA-256 of messages, temperature and maxTokens. The model is excluded on purpose, so a local `OPENROUTER_MODEL` never changes which fixture a test reads.
- Keep the existing API shape; extend it only when the data model changes.
- Run `ai-software-factory-code-review` on every pull request you open; a pull request must pass it before moving from draft to ready for review.

## The factory

- Tickets live in `factory/tickets/`, specs in `factory/specs/`, run records in `factory/runs/`.
- Only the factory skills (`/factory:run`, `/factory:approve`, ...) write to `factory/`, through the CLI.
- The factory itself is a Claude Code plugin in `plugins/factory/`: agents, skills, hooks and the CLI.
- Builders work in git worktrees under `.claude/worktrees/` and never touch the main checkout.
- Writes need one registered coordinator checkout (`factory coordinator-register`, stored under the Git common directory). Without registration, writes fail closed.
- Merges serialize through the coordinator. `factory merge` recomputes policy against the default branch right before merging.
- `factory/config.json` sets `maxRounds`, `maxDiffLines` and `alwaysEscalate` (`.claude/`, `plugins/`, `factory/`, `package.json`, lockfile always go to a human). Changing thresholds or station model tiers requires updating `docs/decisions/`; `test/decision-coverage.test.ts` enforces the match.
- CLI exit codes: 2 usage, 1 operational failure, 3 conflict, 4 failed checks, 130 cancelled. Read commands accept `--json` (contract version 1). `--dry-run` writes nothing.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
