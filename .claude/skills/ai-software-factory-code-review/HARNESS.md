# Harness tools

The skill names three capabilities in neutral words: **ask**, **subagent** and **background run**. This file maps
each to the tool your harness gives you. Read it once per session, before the first step that uses one. Check the
tool's own schema in your session before you call it: the schema wins over this table.

| Capability | Claude Code | Codex | Cursor |
|---|---|---|---|
| ask | `AskUserQuestion` | `request_user_input` | `AskQuestion` |
| subagent | `Agent` | `spawn_agent`, then wait for it | `Task` |
| background run | `Bash` with `run_in_background: true` | a background terminal | a background terminal |

In any other harness, use the tool your session lists that does the same job. With none, use the fallback below.

## Ask

A question the developer must answer goes through the ask tool, never into prose alone. A question in prose scrolls
past; a question in the tool reaches the developer as a prompt.

- In some harnesses the ask tool returns before the developer answers (Codex). Then do the work that needs no
  answer. Do not report the work as done while a question is open: name each open question, and apply the answer
  when it comes.
- When several candidates can all be true, make the question multi-select where the tool has that. Without it, say
  in the question that the free text may name several.
- Send every independent question in one call, up to the tool's limit (4 in Claude Code). More questions take a
  second call.
- The developer may see only the dialog. Each question stands on its own: it carries what it asks about, in its
  text or in its options. Show a long draft in the conversation first, then refer to its items by number and name.
- Options are the real candidates, taken from the evidence. For discovery questions (such as which past breakages
  matter), offer no option that accepts everything at once, and mark none as recommended unless the skill says which is
  the default. For confirmation questions over a complete draft (such as verifying drafted tenets or reviewer comments),
  include a "Keep draft as written" or "None are wrong" choice so the developer does not have to submit an empty
  selection. The tool adds a free-text choice by itself: say in the question what to type there.
- A question with more candidates than the tool allows options becomes several questions.
- **Fallback.** No ask tool in the session (Claude Code in `-p` mode, a harness without one): put all questions in
  one final message, numbered, and end the turn. Go on only with the answers.

## Subagent

- Start the subagents of one step in one message, so they run at once.
- "Read-only" is an instruction in the subagent's prompt: it changes no tracked file, runs no mutating command, posts
  nothing, and sends no diff text in web requests. Research passes and finders that run `gh` (`gh api`, `gh pr list`)
  need a subagent type with shell and network access, not a network-disabled read-only sandbox (such as a sandboxed
  `research` agent) or an excerpt-only explorer (Claude Code's `Explore`). Use a general-purpose subagent with explicit
  read-only instructions, and confirm `git status` stays clean after read-only phases when reviewing untrusted PRs.
- "A different model" or "a peer-tier model from another vendor" uses the tool's `model` argument, where it has one.
  Without one, the subagent runs on your model: go on.
- A subagent knows only its prompt. Give it every file, path and rule its step names, verbatim where the step says
  verbatim.
- **Fallback.** No subagent tool: do each subagent's work yourself, one after another, and keep each result
  separate. For the falsifier, judge from the numbered list and the code alone, and set your earlier notes aside.

## Background run

Used for long commands that run while other work goes on. Without one, run the command in the foreground after the
other work is started.
