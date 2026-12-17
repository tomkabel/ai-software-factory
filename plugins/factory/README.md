# factory

A Claude Code plugin that runs an AI software factory in your repository:
tickets go in, and specs, parallel builds in git worktrees, independent
inspection, an approval gate and a merge queue happen in between. Tested code
lands on your default branch, and a person only looks at the tickets the line
can't settle on its own.

The full guide is the [repository README](../../README.md).

## Install

From the root of your repository:

```bash
claude plugin marketplace add tomkabel/ai-software-factory --scope project
claude plugin install factory@ai-software-factory --scope project
```

Then, in Claude Code, run `/factory:init`.

## What's inside

| Path | What it is |
| --- | --- |
| `agents/` | The stations: `factory:spec-writer`, `factory:builder`, `factory:evaluator`, `factory:approver` |
| `skills/` | `/factory:run`, `/factory:board`, `/factory:approve`, `/factory:reject`, `/factory:add`, `/factory:init` |
| `hooks/` | The edit check (`PostToolUse`) and the builder's stop cord (`SubagentStop`) |
| `bin/factory` | The CLI, on the PATH of Claude's Bash tool while the plugin is enabled |
| `scripts/cli.ts` | The CLI itself: ledger, ticket selection, escalation rules, merge queue, reports |
| `scripts/listen-issues.sh` | Turns GitHub issues labeled `factory` into tickets and runs them |
| `templates/` | What `/factory:init` copies into a repository |

The plugin keeps no state of its own. Everything it records lives under
`factory/` in your repository, and it reads its settings from
`factory/config.json`. Both hooks do nothing in a repository that has no
`factory/config.json`.

## Notes for changing it

- The hook commands in `hooks/hooks.json` use `$CLAUDE_PLUGIN_ROOT` without
  braces, so the shell reads it from the hook's environment. With the braced
  `${CLAUDE_PLUGIN_ROOT}` form, a test session that also loaded another plugin
  with a `SubagentStop` hook resolved the path to the other plugin's
  directory, and the stop cord never ran.
- The `SubagentStop` matcher is `^(factory:)?builder$`, because plugin agents
  are namespaced (`factory:builder`). A bare `builder` matcher matches only an
  agent named exactly `builder`.
- `worktree.baseRef` and permissions can't be set by a plugin, so
  `/factory:init` writes them into the project's `.claude/settings.json`.
