<p align="center">
  <img src="docs/images/banner.png" alt="Tickets enter a factory drawn as a code editor window with four stations, spec-writer.md, builder.md, evaluator.md and approver.md, checked code merges into main, and a rejected ticket drops into a needs-human tray" width="100%">
</p>

<h1 align="center">AI Software Factory on Claude Code</h1>

<p align="center">
  Tickets go in, tested code lands on <code>main</code>, and you only review what the line can't settle on its own.<br>
  Built from plain Claude Code parts: subagents, skills, hooks and git worktrees, packaged as one plugin.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/tomkabel/ai-software-factory?color=blue"></a>
  <a href="https://github.com/tomkabel/ai-software-factory/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/tomkabel/ai-software-factory?logo=github"></a>
  <a href="https://github.com/tomkabel/ai-software-factory/network/members"><img alt="GitHub forks" src="https://img.shields.io/github/forks/tomkabel/ai-software-factory?logo=github"></a>
  <a href="https://github.com/tomkabel/ai-software-factory/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/tomkabel/ai-software-factory"></a>
  <a href="plugins/factory/"><img alt="Claude Code plugin" src="https://img.shields.io/badge/Claude%20Code-plugin-D97757?logo=claude&logoColor=white"></a>
  <a href="#requirements"><img alt="Node 22.18 or later" src="https://img.shields.io/badge/node-%3E%3D22.18-339933?logo=node.js&logoColor=white"></a>
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="#how-the-line-works">How the line works</a> ·
  <a href="#bring-the-factory-to-your-own-codebase">Use it in your codebase</a> ·
  <a href="#troubleshooting">Troubleshooting</a>
</p>

A working AI software factory you can run on your laptop and install into
your own codebase. Tickets go in one end. Specs, parallel builds, independent
inspection, an approval gate and a merge queue happen in between. Tested code
lands on `main` at the other end, and a person only looks at the tickets the
line can't settle on its own.

It's built from plain Claude Code parts: subagents, skills, two hooks, git
worktrees and a small CLI, packaged as a Claude Code plugin in
[`plugins/factory/`](plugins/factory/). There's no framework or hosted
service. You install the plugin into your own repository with two commands,
and every piece of it is a file you can read in a few minutes.

To give the factory something real to work on, the repo also ships a small
app called Paper Tracker, a research inbox for AI papers, plus a backlog of
tickets for it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/app-dark.png">
  <img alt="Paper Tracker: a sidebar with library views, tag counts and reading progress next to a list of AI papers with tag chips and status menus" src="docs/images/app-light.png">
</picture>

## Contents

- [What you'll learn](#what-youll-learn)
- [Why a factory](#why-a-factory)
- [How the line works](#how-the-line-works)
- [Where the quality comes from](#where-the-quality-comes-from)
- [Get started](#get-started)
- [Running the factory](#running-the-factory)
- [The workpiece: Paper Tracker](#the-workpiece-paper-tracker)
- [Bring the factory to your own codebase](#bring-the-factory-to-your-own-codebase)
- [Settings you can change](#settings-you-can-change)
- [Cost, limits and known issues](#cost-limits-and-known-issues)
- [Troubleshooting](#troubleshooting)
- [Repo map](#repo-map)

## What you'll learn

This is a teaching repo. Working through it shows you how to:

- split software delivery into stations, each run by an agent with one job and only the tools it needs
- run several tickets at once without agents stepping on each other, using git worktrees
- keep the agent that builds a change from grading it, and make the grader collect its own evidence
- write hard rules that decide which changes a person must see, so you review the risky few instead of every diff
- merge parallel work safely, one branch at a time, with tests run on the merged result
- get a codebase ready for agents: one-command checks, offline tests, a screenshot command and a `CLAUDE.md` they can follow
- improve the factory itself when it gets something wrong

## Why a factory

With one agent in one chat, you are the bottleneck. You write the task,
watch the agent, read every diff, run the tests and decide what merges. That
works for one or two changes at a time and stops there.

A factory moves that checking into the line:

- **Small jobs.** A spec writer, a builder, an evaluator and an approver each do one thing. A narrow prompt with narrow tools fails less often and fails in ways you can see.
- **Isolation.** Each builder gets its own git worktree and branch, so three tickets can build at the same time on one machine.
- **Independent inspection.** The evaluator never saw the build. It reruns the tests, takes a screenshot of the app and checks every acceptance criterion against evidence it collected itself.
- **Hard stop rules.** Code, not an agent's judgment, decides that a change touching a protected path, deleting a file or dropping a column goes to a person.
- **A merge queue.** Approved branches merge one at a time, and the checks run again on the merged result before anything is committed.
- **A ledger.** Every ticket's history (specs, builds, verdicts, decisions, merges) is written to files under `factory/`, so you can see what happened and how well the line is doing.

## How the line works

```mermaid
flowchart LR
  T([Ticket: ready]) --> S[Spec<br/>spec-writer]
  S --> B[Build<br/>builder in its own worktree]
  B --> I[Inspect<br/>evaluator]
  I -- "FAIL, rounds left" --> B
  I -- PASS --> A[Approve<br/>approver]
  A -- MERGE --> Q[Merge queue<br/>one branch at a time]
  Q -- conflict --> B
  Q --> M([Merged to main])
  A -- ESCALATE --> H([Needs human])
  I -- "FAIL, out of rounds" --> H
  I -- "BLOCKED by the environment" --> H
  H -- "/factory:approve" --> Q
```

The `/factory:run` skill is the line supervisor. It runs in your main Claude Code
session, starts the stations as subagents, passes each one exactly what it
needs and records the result. It never writes product code. Spec, build,
inspect and approve run in parallel across tickets. Merging is the one step
that runs strictly one at a time.

| Station | Agent | Model | What it may change | What it hands on |
| --- | --- | --- | --- | --- |
| Spec | [`spec-writer`](plugins/factory/agents/spec-writer.md) | opus | Only `factory/specs/<id>.md` | A spec with 3 to 12 acceptance criteria, each saying how it will be checked |
| Build | [`builder`](plugins/factory/agents/builder.md) | sonnet | Its own worktree (`isolation: worktree`) | A commit on its branch and a fixed-format report |
| Inspect | [`evaluator`](plugins/factory/agents/evaluator.md) | opus | Nothing (read-only) | A PASS, FAIL or BLOCKED verdict as JSON, with evidence and numbered fixes |
| Approve | [`approver`](plugins/factory/agents/approver.md) | opus | Nothing (read-only) | MERGE or ESCALATE, with a one-sentence reason |
| Merge | `factory merge` (the CLI) | none | `main` | A merge commit, or exit code 3 (conflict) or 4 (checks fail) |
| Supervise | [`/factory:run`](plugins/factory/skills/run/SKILL.md) | your session | `factory/`, only through the CLI | The board and a one-line result per ticket |

### One ticket, start to finish

Here is what each station produces for ticket T-002, "Search papers by title
or author". The ticket is real. The outputs after it are shortened examples
that show the format each station uses.

**1. The ticket** is a Markdown file with frontmatter. You write it, run
`/factory:add`, or label a GitHub issue.

```markdown
---
id: T-002
title: Search papers by title or author
status: ready
type: feature
priority: 2
depends_on: []
source: seed
---

## Request

Add a search box above the list that filters papers as you type, matching the
title or the authors, case-insensitive.
```

**2. The spec writer** reads the ticket, `CLAUDE.md` and the code it touches,
then writes `factory/specs/T-002.md` from a fixed template: goal, acceptance
criteria, out of scope, files likely to change, and "Needs human: yes/no".
Each criterion names its check:

```markdown
## Acceptance criteria
1. Typing "attention" in the search box leaves only papers whose title or authors contain it, ignoring case (check: e2e test)
2. The paper count in the header shows the number of matching papers (check: e2e test)
3. The search box sits above the list and has a visible label (check: screenshot)
```

If the ticket is ambiguous in a way that changes what gets built, the spec
writer says "Needs human: yes" and the ticket stops there.

**3. The builder** starts in a fresh worktree under `.claude/worktrees/`,
installs dependencies, makes the smallest change that meets every criterion,
adds the tests the spec asks for, runs the check and e2e commands from
the coordinator's pinned policy (here `npm run check` and `npm run e2e`), and commits. It ends with a report the supervisor can parse:

```
TICKET: T-002
WORKTREE: /path/to/repo/.claude/worktrees/agent-a1b2c3
BRANCH: worktree-agent-a1b2c3
CHANGED: public/js/views/list.js, public/js/state.js, public/css/components.css, e2e/search.spec.ts
TESTS: e2e/search.spec.ts (3 tests) | check: pass | e2e: pass
NOTES: none
```

**4. The evaluator** ignores that report. It reads the spec and the diff,
reruns both test commands in the builder's worktree, saves a screenshot to
`factory/evidence/T-002/after.png` and looks at it. A criterion only counts as
met if a test actually exercises it or the screenshot shows it.
Then it tries to break the change in three to five ways. A break fails the ticket only
if it was reproduced and either contradicts the ticket or spec, or was caused by the
change without being asked for. What it tried, and any break it did not count, goes into
`notes`, which the person who reviews sees in the pull request, in the stuck-ticket issue,
or at the end of the run when `pullRequests` is not set.

```json
{
  "ticket": "T-002",
  "verdict": "FAIL",
  "checks": { "check": "pass", "e2e": "pass" },
  "criteria": [
    { "n": 1, "met": true, "evidence": "e2e/search.spec.ts types 'ATTENTION' and asserts 3 rows" },
    { "n": 2, "met": false, "evidence": "no test reads the header count after filtering" },
    { "n": 3, "met": true, "evidence": "after.png shows a labeled search box above the list" }
  ],
  "feedback": "1. Add an e2e assertion that the header paper count matches the filtered rows.",
  "notes": "1. Searched for '%': 0 rows, no error. 2. Cleared the box after a search: all rows came back."
}
```

A FAIL sends the ticket back to a fresh builder, which merges the previous
branch and gets the feedback. After `maxRounds` builds (2 by default) the
ticket goes to a person instead of looping. BLOCKED means the evaluator confirmed no
defect but could not run a check (a held lock, a missing tool). It goes straight
to a person, because another build cannot fix the environment.

**5. The approver** runs `factory escalation-check <branch> --json`. If
any hard rule fires, the answer is ESCALATE and the approver can't override
it. Otherwise it reads the diff and escalates only if the change does
something the spec didn't ask for, or touches stored data, security or
anything hard to undo. It's told not to escalate over style or taste.

**6. The merge queue** merges approved branches into `main` one at a time
with `--no-ff --no-commit`, runs the check command (`npm run check` here) on
the result, and commits only if it passes. If another ticket merged first and the branches conflict,
the ticket goes back for one more build on top of the new `main`.

Every step above is appended to `factory/runs/T-002.json`, so the full
history of a ticket is in one file.

## Where the quality comes from

No single check catches everything, so the line checks in layers. Each layer
is cheaper and earlier than the one after it.

| Layer | When it runs | What it catches | Where |
| --- | --- | --- | --- |
| Edit check | After every `Write` or `Edit` by any agent | Whatever the `editChecks` in `factory/config.json` catch. Here: type errors in `.ts` files and syntax errors in `.js` files. Exit code 2 sends the error straight back to the agent that made the edit. | [`check-edit.sh`](plugins/factory/hooks/check-edit.sh) |
| Stop cord | When a builder tries to finish | Uncommitted work, or the `check` command failing. The hook blocks the builder up to 3 times, then lets it stop with a failing report so the line escalates instead of looping. | [`builder-gate.sh`](plugins/factory/hooks/builder-gate.sh) |
| Inspection | After every build | Criteria without real evidence, failures it can reproduce by trying to break the change, broken layout, removed features, weakened tests, unrelated changes | [`evaluator.md`](plugins/factory/agents/evaluator.md) |
| Hard rules | Before approval | Changes to `alwaysEscalate` paths, deleted files, diffs over `maxDiffLines` (or `maxTestDiffLines`), edited migrations, new migrations matching the destructive pattern (here `DROP`, `RENAME` or `DELETE`) | `escalationCheck` in [`cli.ts`](plugins/factory/scripts/cli.ts) |
| Judgment | Before approval | Scope creep, data or security risk | [`approver.md`](plugins/factory/agents/approver.md) |
| Merge queue | At merge | Two good branches that break each other | `merge` in [`cli.ts`](plugins/factory/scripts/cli.ts) |

Two more things matter as much as the agents:

- **`CLAUDE.md` is the rulebook.** Every agent reads it. It tells them where styles go, how to name test ids, how migrations work and what "done" means in this repo. When the line keeps making the same mistake, the fix is usually a sentence in `CLAUDE.md` or an agent file.
- **Tests are the contract.** The evaluator can only pass what it can check. A codebase with weak tests gets a factory that merges weak code.

### Agents decide, the CLI records

The factory has two halves. The agents make judgment calls: what the spec
says, how to build it, whether it passes. Deterministic commands live in
[`cli.ts`](plugins/factory/scripts/cli.ts), with ticket parsing in
[`tickets.ts`](plugins/factory/scripts/tickets.ts). Inside Claude Code the plugin puts `factory` on
the PATH as `factory`. In this repo, `npm run factory -- <command>` runs it too:

| Command | What it does |
| --- | --- |
| `preflight` | Checks the checkout and ticket dependencies; warns about untracked paths in requests |
| `board` | Prints every ticket grouped by status, with reasons for blocked ready tickets |
| `next [n]` | Picks up to `n` ready tickets whose dependencies have merged, by priority; explains blocks on stderr |
| `show <id>` | Prints a ticket with its spec and run record |
| `baseline <commit> <dir>` | Exports the default branch as it was when `<commit>` left it, so a probe can run with and without a change |
| `set <id> <status> [note]` | Moves a ticket and logs the change. Transitional until the coordinator cutover. |
| `add --title ... [--body ...]` | Files a new ticket with the next id; accepts repeatable `--depends-on T-001`, `--fixes T-001`, and `--new-file path` options |
| `log <id> <stage> [json]` | Appends an event to `factory/runs/<id>.json`. Free-form events are transitional until the coordinator cutover. |
| `escalation-check <branch>` | Applies the hard rules and prints `mustEscalate` with reasons |
| `merge <id> <branch>` | The merge queue: merge, run checks on the result, commit or abort |
| `commit-ledger [message]` | Commits changes under `factory/`. Transitional until the coordinator cutover. |
| `report` | Yield numbers: merged, merged on the first build, sent to a human, minutes and cost per ticket |
| `migrate-ledger --dry-run --actor <name>` | Freeze v0 source revision, inventory digests, discrepancies, and census without writing |
| `migrate-ledger --check` | Replay and compare the existing v1 genesis with its frozen v0 source |
| `migrate-ledger --write --actor <name> --source-revision <sha> --source-digest <sha256:...>` | Publish the one-time v1 snapshot after an explicit dry run; unresolved discrepancies require an exact `--resolution-file` |

`set`, `log`, `add`, `human-approve`, `spec-accept` and `kaizen-add` also take their text from
`--text-file <path>`, or from stdin with `--text-file -`. The skills use stdin for
everything an agent wrote, so the shell never interprets it. For `add` without `--title`,
the first line is the title.

Only the factory skills write to the ledger, and only through this CLI. `set`,
free-form `log` and `commit-ledger` are transitional commands kept until the
coordinator cutover in `PLAN.md`; do not assume they are safe against writers in
parallel checkouts.

Tickets use `feature`, `fix`, `refactor`, or `chore` types and an integer
priority. The CLI rejects a dependency that is missing, refers to the ticket
itself, or creates a cycle. Use `--fixes` to link a repair to an earlier ticket;
that link does not block scheduling. Use `--new-file` to declare an intentional
addition, stored in `new_files`. Put file paths in backticks for intake and
preflight linting; an undeclared, untracked path produces a warning, not an
automatic change to the request.

The v1 bootstrap stores an immutable, digested genesis under
`factory/history/v1/00000000.json`. `--write` requires the exact source revision
and inventory digest from `--dry-run`; a second bootstrap cannot overwrite the
snapshot. Legacy ticket, run, spec and kaizen bytes stay archived in that record,
including explicit missing histories and operator resolutions. This bootstrap
does not switch ordinary ticket commands to a v1 writer; that remains a later
cutover gate.

## Get started

### Requirements

- [Claude Code](https://code.claude.com/docs/en/overview), logged in with your Claude plan
- Node 22.18 or newer. The app and the factory CLI run TypeScript directly through Node's type stripping, which older versions don't have. Run `node -v` to check. If you get `ERR_UNKNOWN_FILE_EXTENSION ".ts"`, your Node is too old.
- git and `jq` (the hooks use `jq`)
- For the GitHub trigger only: [`gh`](https://cli.github.com/), logged in

### Install and check the starting point

```bash
git clone https://github.com/tomkabel/ai-software-factory.git
cd ai-software-factory
npm ci
npx playwright install chromium   # or set PW_CHANNEL=chrome to use your installed Chrome
npm run check                     # type check + unit tests
npm run e2e                       # Playwright tests
```

The line needs a green starting point. If these fail on a clean clone, fix
that before running the factory, because every builder starts from this
state.

Look at the app if you like:

```bash
npm start     # http://localhost:3000
```

### Run the line

Open Claude Code in the repo with the factory plugin loaded from
`plugins/factory/`:

```
claude --plugin-dir plugins/factory
> /factory:board      # see the tickets and their status
> /factory:run 1      # spec, build, inspect, approve and merge one ticket
```

The line runs from your main checkout, so it must be on `main` with no
uncommitted changes outside `factory/`. `/factory:run` checks this first and
stops if it isn't.

`--plugin-dir` loads the plugin for that session straight from this
checkout, so a change you make to an agent or a skill applies the next time
you start Claude Code. To install it instead, see
[Bring the factory to your own codebase](#bring-the-factory-to-your-own-codebase).

Start with one ticket and watch each station's output. When you're happy with
how it behaves, run several in parallel:

```
> /factory:run 3      # up to maxParallel tickets at once
> /factory:board      # what merged, and what is waiting for you
```

Then look at what the line left behind:

```bash
npm run factory -- report          # yield, rework and escalation numbers
npm run factory -- show T-002      # one ticket's spec and full run record
git log --oneline                  # merge commits from the queue
ls factory/evidence/T-002/         # the evaluator's screenshot
```

## Running the factory

| In Claude Code | What happens |
| --- | --- |
| `/factory:run` | Runs up to `maxParallel` ready tickets through the whole line |
| `/factory:run 2` | Same, with at most 2 tickets |
| `/factory:run T-006` | Runs that one ticket |
| `/factory:board` | Board plus report |
| `/factory:approve T-006` | You reviewed an escalated ticket and accept it. It goes to the merge queue. |
| `/factory:reject T-007 "use the system preference only, no toggle"` | Rejects the ticket and adds a line to [`factory/kaizen.md`](factory/kaizen.md) about what the factory should do differently |
| `/factory:add "Export the list as CSV"` | Files a new ticket |
| `/factory:init` | Sets the factory up in a repository, or re-checks an existing setup |

### Reviewing escalated tickets

A ticket marked `needs-human` comes with a reason in its run record, for
example `touches protected path package.json` or `failed inspection 2 times`.
Read the branch diff and the evidence screenshot, then run
`/factory:approve <id>` or `/factory:reject <id> <reason>`. Rejection reasons are worth writing carefully, because they become
improvements to the factory.

### Reviewing on GitHub instead (pull requests)

Add `"pullRequests": {"remote": "origin", "branchPrefix": "factory/"}` to
`factory/config.json` and run `factory pr-sync` after each line run (or on a timer).
It opens a pull request for every ticket waiting on a person whose latest build passed
evaluation, with the request, spec, evaluator and approver verdicts and any hard
escalation rules in the description. Tickets that failed evaluation (for example
`needs-human` after the last round) get no PR; review them with `/factory:approve` or
`/factory:reject`.
Merge the PR to accept it; close it to reject it, and your own last comment becomes the
reason. A `kaizen: <improvement>` comment line files a kaizen item, and `review: 15m`
records how long your review took. The next `pr-sync` brings the GitHub merge through
`factory merge`, so the merge checks and the ledger stay the same. Needs an
authenticated `gh`. Tickets that wait on you without a PR (failed inspection, an infrastructure stop,
a run that died) get a `factory:stuck` issue assigned to you instead; close it with
`reject: <reason>` to reject the ticket, or without to snooze it. See
`docs/decisions/007-pull-request-review-gate.md`. If your default branch only accepts pull requests,
keep the factory's records on their own branch: `docs/decisions/010-ledger-branch.md`.

### Improving the factory (kaizen)

[`factory/kaizen.md`](factory/kaizen.md) is the backlog for the factory
itself, separate from the product backlog. Every rejection, repeated
evaluator failure or escalation that shouldn't have happened is a reason to
add a line. You fix most of them in `CLAUDE.md` or `factory/config.json`,
which live in your repository. When the fix belongs in the factory itself (an
agent, a skill or a hook), change the plugin: in this repo that's
`plugins/factory/`, and in your own project it's your fork of the plugin (see
[Customizing the plugin](#customizing-the-plugin)). For example, if builders
keep adding inline styles, add a line to `CLAUDE.md`, and a rule to
`builder.md` if that isn't enough.

### Triggering the factory from GitHub issues

The GitHub listener is disabled until coordinator execution and recovery are
qualified. `listen-issues.sh` exits 3 with "live dispatch disabled" for any run
that is not `--dry-run`, so labeling an issue `factory` does not start work.
`--dry-run` still runs the local preflight:

```bash
# in this repo, which loads the plugin from plugins/factory/
plugins/factory/scripts/listen-issues.sh --dry-run
```

Until the listener is enabled, start tickets yourself with `/factory:run <id>`
in Claude Code.

## The workpiece: Paper Tracker

Paper Tracker is a personal inbox for AI papers. It has library views with
live counts, tag filters, a status menu with optimistic updates, a detail
page, an in-app PDF reader, light and dark themes, loading, empty and error
states, and a mobile drawer. It ships with 40 seed papers.

| | |
| --- | --- |
| Server | Node 22.18+, `node:http`, `node:sqlite`, no framework |
| Client | Plain HTML, CSS and ES modules in `public/`, no build step, no runtime dependencies |
| Data | SQLite, schema from numbered files in `migrations/` |
| LLM | `src/llm.ts`, an OpenRouter client with offline fixtures for tests |
| Tests | `node:test` unit tests in `test/`, Playwright specs in `e2e/` |

| Command | What it does |
| --- | --- |
| `npm start` | Runs the app on http://localhost:3000 and loads `.env` if present |
| `npm run check` | Type check and unit tests |
| `npm run e2e` | Playwright tests, offline |
| `npm run screenshot -- --out shot.png [--path '/#/paper/1706.03762'] [--width 390] [--theme dark]` | Renders the app to an image |
| `npm run factory -- <command>` | The factory CLI, from `plugins/factory/` |

The app is small on purpose, but it's built the way a codebase needs to be
built before agents can work on it unattended. Look at these choices when
preparing your own repo:

- **One command per kind of check.** `npm run check` and `npm run e2e` are all a builder or evaluator needs to know.
- **Tests never touch the network.** LLM calls answer from saved fixtures in `test/fixtures/llm/`. The reader tests answer arXiv requests with `page.route`. A test that depends on the internet fails for reasons no builder can fix.
- **A screenshot command.** The evaluator looks at the app the way a person would, which catches broken layouts that tests miss.
- **Stable test hooks.** Every control has an accessible name and a `data-testid`.
- **Migrations that a rule can judge.** The schema only changes through new numbered SQL files. That lets a simple rule merge additive migrations automatically and send anything destructive to a person.
- **Written conventions.** [`CLAUDE.md`](CLAUDE.md) says where styles go, how views are built, and what every change needs. Agents follow what's written down.

## Bring the factory to your own codebase

The factory ships as a Claude Code plugin. The plugin holds the parts that
are the same in every repository: the four agents, the skills, the hooks and
the CLI. Your repository holds the parts that are yours: `factory/config.json`,
the tickets, specs and run records, `CLAUDE.md`, and the permissions in
`.claude/settings.json`. Setup is two install commands and `/factory:init`.

### 1. Get the repo ready

The factory is only as good as the checks it runs. Before installing, make
sure your repo has:

- [ ] a **setup** command that installs dependencies in a fresh checkout (every worktree is one)
- [ ] a **check** command that type checks or lints and runs unit tests, in under a minute or so
- [ ] an **e2e** command for integration or browser tests, or plan to use `true`
- [ ] a **screenshot** command that renders the app to a file, or plan to use `true` if there's no UI
- [ ] tests that pass offline and give the same result every run
- [ ] a `CLAUDE.md` with your stack, commands, layout and conventions (`/factory:init` offers to write a first one)
- [ ] a clean, green default branch

If your tests are flaky, fix that first. A flaky test makes the evaluator
fail good work and makes the merge queue reject good merges.

You also need Node 22.18 or newer and `jq` on your machine, whatever your
project's language, because the CLI and the hooks use them.

### 2. Install the plugin

Open Claude Code at the root of your repository and run these one at a time:

```text
/plugin marketplace add tomkabel/ai-software-factory
/plugin install factory@ai-software-factory
```

When the install panel opens, choose **Install for all collaborators on this
repository (project scope)**.

Project scope enables the plugin in your repository's `.claude/settings.json`,
so its hooks don't run in your other projects. Commit that file and teammates
see the same setup. Each of them still runs both lines once, because the
marketplace is registered per user and Claude Code doesn't download a plugin
just because the project settings enable it.

To pin a version, add a git ref to the source:
`tomkabel/ai-software-factory#<tag or commit>`.

Third-party plugins don't update on their own. To pick up a newer version,
run `/plugin marketplace update ai-software-factory`, then update `factory` from
the **Installed** tab of `/plugin`, and run `/reload-plugins`.
Updates change the agents, skills and hooks, never your `factory/` folder or
config.

### 3. Run `/factory:init`

Open Claude Code in your repository and run `/factory:init`. It:

- finds your setup, check, e2e and screenshot commands, runs each one, and stops if the starting point isn't green
- picks a fast per-file check for your languages (`tsc`, `ruff`, `gofmt`, `cargo check` and so on) for the edit hook
- proposes `alwaysEscalate` paths and migration rules from your actual tree
- shows you everything it will write and asks once before writing
- writes `factory/config.json`, the `factory/` folders and `kaizen.md`, merges permissions and `worktree.baseRef` into `.claude/settings.json`, and updates `.gitignore`
- asks for three to five starter tickets, offers to commit the setup, and runs preflight

Run it again any time to re-check the setup.

Afterwards your repository has these new or changed files, all meant to be
committed:

```
factory/
  config.json          commands, edit checks, escalation rules, limits
  kaizen.md            the backlog for improving the factory
  tickets/  specs/  runs/  evidence/
.claude/settings.json  the plugin, permissions, worktree.baseRef
.gitignore             .claude/worktrees/, .factory/, factory/evidence/*
CLAUDE.md              only if you didn't have one and accepted the offer
```

Nothing from the plugin itself is copied into your repository.

### 4. Decide what a person must see

This is the most important decision when you adapt the factory, and the one
place to slow down during `/factory:init`. Put in `alwaysEscalate` every path
where a wrong merge is expensive: auth, billing, infrastructure, CI config,
dependency manifests, and the factory's own files (`.claude/` and `factory/`)
so the factory can't change its own rules. Set `maxDiffLines` low enough that
large changes get a human look.

Don't escalate everything. A factory that sends every ticket to you is just a
slower way to write code yourself.

### 5. Write tickets the line can finish

Good tickets are small, describe behavior a user can see, and say what done
looks like.

| Works well | Goes badly |
| --- | --- |
| "Add a search box above the list that filters papers by title or author as you type, case-insensitive." | "Improve search." |
| "Add tests for PATCH /api/papers/:id covering an unknown id (404), a non-JSON body (400) and a missing status (400)." | "Add more tests." |
| One feature per ticket, with `depends_on` for ordering | Five features in one ticket |

Keep design and taste work out of the factory. The evaluator judges against
the spec, so "make it look nicer" will pass anything.

`/factory:add` files a ticket with priority 3 and no dependencies. To change
either, edit the ticket's frontmatter in `factory/tickets/<id>.md`: a lower
`priority` runs first, and `depends_on: [T-004]` holds a ticket until T-004
has merged.

### 6. Start small

Run `/factory:run 1` on a small, well-specified ticket. Read every station's
output. Then raise the number. Use `/factory:board` to track how many tickets
merge on the first build and how many need you. When those numbers get worse,
look at the kaizen backlog.

### Moving from a copied kit

If you set the factory up before it was a plugin, by copying `.claude/` and
`scripts/factory/` into your repository, move over like this, on a branch:

1. Delete the copied `.claude/agents/{spec-writer,builder,evaluator,approver}.md`,
   `.claude/skills/factory/`, `.claude/skills/factory-init/`,
   `.claude/hooks/check-edit.sh`, `.claude/hooks/builder-gate.sh` and
   `scripts/factory/`. Remove the two hooks from the `hooks` block of
   `.claude/settings.json`. If you leave them, they run alongside the
   plugin's hooks.
2. Remove the `factory` script from `package.json` if you added it.
3. Install the plugin (step 2) and run `/factory:init`. It keeps your
   tickets, specs and run records and adds the new config keys
   (`editChecks`, and `migrations` if you have migrations).
4. If you changed the agents or skills, carry those changes into a fork of
   the plugin (below) or into `CLAUDE.md`.
5. Use the new command names: `/factory:run`, `/factory:board`, and so on.

### Customizing the plugin

Most tuning needs no change to the plugin: commands, edit checks, escalation
rules and limits live in `factory/config.json`, and the rules every agent
follows live in your `CLAUDE.md`. When you need to change an agent, a skill
or a hook itself, fork this repository, edit `plugins/factory/`, and install
from your fork instead (`/plugin marketplace add <you>/ai-software-factory`).
While you work on it, `claude --plugin-dir path/to/plugins/factory` loads
your copy for one session without installing it.

Inside the plugin, agents are named `factory:spec-writer`, `factory:builder`,
`factory:evaluator` and `factory:approver`, and the stop-cord hook matches
`^(factory:)?builder$`. If you rename the plugin, update that matcher in
`hooks/hooks.json` and the agent names in `skills/run/SKILL.md`.

## Settings you can change

`factory/config.json`. The second column shows this repo's values.
`/factory:init` works out the right ones for your project.
Linked worktrees use the primary checkout's policy; see [the CLI contract](plugins/factory/README.md#policy-and-cli-contract) for digest pins and local overrides.

| Key | This repo | What it controls |
| --- | --- | --- |
| `defaultBranch` | `main` | The branch tickets build from and merge into |
| `maxParallel` | `3` | Tickets per `/factory:run` |
| `maxRounds` | `2` | Builds per ticket before it goes to a person |
| `commands.setup` | `npm ci ...` | Installs dependencies in a new worktree |
| `commands.check` | `npm run check` | Run by the stop cord and the merge queue |
| `commands.e2e` | `npm run e2e` | Run by builders and the evaluator |
| `commands.screenshot` | `npm run screenshot -- --out {out}` | Evaluator evidence. `{out}` is replaced with the file path. `null` disables screenshots; use a test as evidence instead. |
| `editChecks` | `*.ts`: `tsc`, `*.js` and `*.mjs`: `node --check` | Per-file checks run after every edit, keyed by glob. `{file}` is replaced with the edited path. Keep them fast. |
| `migrations.path` | `migrations/` | Where schema migrations live. Leave out `migrations` if your project has none. |
| `migrations.destructive` | `\b(DROP\|RENAME\|DELETE)\b` | A regular expression. A new migration that matches it goes to a person. |
| `alwaysEscalate` | `.claude/`, `.claude-plugin/`, `plugins/`, `factory/`, `package.json`, `package-lock.json` | Exact paths, `dir/` prefixes or globs (`*`, `?`, `**/`, `**`; anchored to the repo-relative path) that always go to a person |
| `maxDiffLines` | `400` | Diffs larger than this go to a person. With `maxTestDiffLines` set, counts non-test files only |
| `maxTestDiffLines` | not set | Optional separate cap for test files (`*.test.ts`, `*.spec.ts`, `*.selftest.ts(x)`, `e2e/`). A rename or copy counts as test only if both paths are tests |

For comparison, a small Python project with a `Makefile`, Alembic
migrations and no UI might end up with this. Alembic files also hold the
`downgrade()` that drops what they add, so the destructive-pattern rule would
flag every migration. Sending the whole folder to a person is simpler:

```json
{
  "defaultBranch": "main",
  "maxParallel": 3,
  "maxRounds": 2,
  "commands": {
    "setup": "uv sync",
    "check": "make check",
    "e2e": "uv run pytest tests/integration -q",
    "screenshot": null
  },
  "editChecks": { "*.py": "uv run ruff check {file}" },
  "alwaysEscalate": [".claude/", "factory/", ".github/", "pyproject.toml", "uv.lock", "alembic/", "app/auth/"],
  "maxDiffLines": 400
}
```

The `model:` line at the top of each agent file in
[`plugins/factory/agents/`](plugins/factory/agents/) picks its model. Builders use
sonnet because they do the most work. The spec writer, evaluator and
approver use opus because their mistakes cost the most.

`.claude/settings.json` sets `worktree.baseRef: "head"`, so new worktrees
branch from your local `main`. That's what lets later tickets in a run build
on top of earlier merges. A plugin can't set this for you, so `/factory:init`
writes it into your project settings, along with the permissions builders
need.

## Cost, limits and known issues

- **Usage.** Every station is a Claude Code session or subagent, and they all draw from the same plan and usage limits. Three tickets in parallel means at least twelve agent sessions, more when a ticket goes back for rework. Headless runs record an estimated cost in `factory/runs/<id>.claude.json`, which `report` shows.
- **Parallel e2e runs need separate ports.** Builders run `npm run e2e` at the same time in different worktrees. The Playwright config derives the app's port from the checkout path (or `E2E_PORT`), so each worktree gets its own. Do the same for any server your tests start in your own repo.
- **Your machine has to be on.** The factory and the GitHub listener run locally.
- **The evaluator checks against the spec.** A vague spec produces a vague check. Most bad merges trace back to a ticket or spec that didn't say what done meant.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `/factory:run` is an unknown command | The plugin isn't loaded. Check `claude plugin list`, or start Claude Code with `--plugin-dir plugins/factory` in this repo. |
| `factory/config.json not found. Run /factory:init` | The repository isn't set up yet. Run `/factory:init`. |
| Preflight says the checkout is on the wrong branch or has uncommitted changes | Switch to the default branch and commit or stash your work. The line merges into your main checkout, so it must start clean. |
| Builders stop for permission prompts | Add the commands they run to `permissions.allow` in `.claude/settings.json`. `/factory:init` adds the ones it found, but a new tool needs a new rule. |
| Every edit fails the edit check before dependencies are installed | Make the `editChecks` command pass quietly without dependencies, for example `test ! -d node_modules \|\| npx --no-install tsc --noEmit -p .`. |
| A builder finishes with failing checks and the line didn't stop it | Make sure the plugin is enabled in that session and you haven't kept an old copy of `builder-gate.sh` in `.claude/settings.json` (see [Moving from a copied kit](#moving-from-a-copied-kit)). |

If you interrupt `factory merge` with Ctrl-C, the coordinator operation stays active, and the main checkout is in one of two states. Check both before acting:

- `git rev-parse --verify -q MERGE_HEAD` prints a hash while a merge is unfinished.
- `factory coordinator-status` shows `activeOperation.expectedRevision`. Compare it with `git rev-parse HEAD`.

**Unfinished merge (`MERGE_HEAD` exists).** Run `git merge --abort` in the main checkout. That discards the interrupted merge's staged result. Then run `factory operation-recover` before retrying the merge.

**Merge committed, operation not advanced (`MERGE_HEAD` absent, `HEAD` differs from `expectedRevision`).** There is no merge to abort, so do not run `git merge --abort`. `factory operation-recover` refuses this state, because it requires `HEAD` to match the operation's revision, and no command advances that revision afterwards. The factory has no supported reconciliation for this state yet; stop and report it with both revisions.

## Repo map

| Path | What it is |
| --- | --- |
| `.claude-plugin/marketplace.json` | Makes this repository a plugin marketplace, so `/plugin marketplace add tomkabel/ai-software-factory` works |
| `plugins/factory/` | The factory plugin |
| `plugins/factory/agents/` | The four stations: `spec-writer`, `builder`, `evaluator`, `approver` |
| `plugins/factory/skills/` | `/factory:run` (the line supervisor), `board`, `approve`, `reject`, `add`, and `init`, which sets up a new repository |
| `plugins/factory/hooks/` | `hooks.json` wires `check-edit.sh`, which checks every edit, and `builder-gate.sh`, which stops a builder from finishing with failing checks |
| `plugins/factory/bin/factory` | Puts the CLI on Claude's PATH as `factory` |
| `plugins/factory/scripts/cli.ts` | The deterministic half: picking work, the ledger, escalation rules, merge queue, reports |
| `plugins/factory/scripts/listen-issues.sh` | Turns GitHub issues labeled `factory` into tickets and runs them |
| `plugins/factory/templates/` | The starting config, kaizen backlog and settings `/factory:init` copies into a repository |
| `.claude/settings.json` | This repo's permissions, and worktrees that branch from your current `HEAD` |
| `factory/tickets/` | The product backlog, one Markdown file per ticket |
| `factory/specs/` | Specs written by the spec station |
| `factory/runs/` | One JSON run record per ticket |
| `factory/evidence/` | Evaluator screenshots (git-ignored) |
| `factory/kaizen.md` | The backlog for improving the factory itself |
| `factory/config.json` | Commands, edit checks, parallelism, rework limit, escalation rules |
| `src/` | Paper Tracker server: HTTP API, SQLite and migrations, LLM client |
| `public/` | Paper Tracker client: HTML, CSS tokens and components, ES module views |
| `migrations/` | Numbered SQL schema files |
| `data/seed-papers.json` | 40 papers that seed an empty database |
| `test/`, `e2e/` | Unit tests, Playwright specs, and the screenshot tool |
| `CLAUDE.md` | Conventions every agent follows |

## License

[MIT](LICENSE)
