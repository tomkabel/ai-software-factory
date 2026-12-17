#!/usr/bin/env node
// A stand-in for the GitHub CLI, covering the calls `factory pr-sync` makes.
// State lives in $FAKE_GH_STATE (JSON); head commits are read from the bare repo $FAKE_GH_REMOTE.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const statePath = process.env.FAKE_GH_STATE;
const remote = process.env.FAKE_GH_REMOTE;
if (!statePath || !remote) {
  console.error("fake gh: FAKE_GH_STATE and FAKE_GH_REMOTE are required");
  process.exit(2);
}
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { prs: [], calls: [] };
state.issues ??= [];
state.labels ??= [];
const save = () => writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
const args = process.argv.slice(2);
state.calls.push(args.join(" "));
const option = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const find = (ref) => {
  const number = Number(String(ref).match(/(\d+)$/)?.[1]);
  const pr = state.prs.find((item) => item.number === number);
  if (!pr) {
    save();
    console.error(`fake gh: no pull request ${ref}`);
    process.exit(1);
  }
  return pr;
};

const [group, action] = args;
if (group === "auth" && action === "status") {
  save();
  process.exit(process.env.FAKE_GH_UNAUTHENTICATED ? 1 : 0);
}
if (group === "pr" && action === "create") {
  const head = option("--head");
  const oid = execFileSync("git", ["--git-dir", remote, "rev-parse", `refs/heads/${head}`], { encoding: "utf8" }).trim();
  const number = state.prs.length + 1;
  const url = `https://github.test/owner/repo/pull/${number}`;
  state.prs.push({ number, url, state: "OPEN", base: option("--base"), headRefName: head, headRefOid: oid,
    title: option("--title"), body: readFileSync(option("--body-file"), "utf8"),
    createdAt: process.env.FAKE_GH_NOW ?? "2020-01-01T00:00:00Z", mergedAt: null, closedAt: null,
    mergeCommit: null, mergedBy: null, closedBy: null, comments: [] });
  save();
  console.log(url);
  process.exit(0);
}
if (group === "pr" && action === "list") {
  const head = option("--head");
  const fields = (option("--json") ?? "").split(",").filter(Boolean);
  save();
  console.log(JSON.stringify(state.prs.filter((pr) => !head || pr.headRefName === head)
    .map((pr) => Object.fromEntries(fields.map((field) => [field, pr[field] ?? null])))));
  process.exit(0);
}
if (group === "pr" && action === "view") {
  const pr = find(args[2]);
  const fields = (option("--json") ?? "").split(",").filter(Boolean);
  save();
  console.log(JSON.stringify(Object.fromEntries(fields.map((field) => [field, pr[field] ?? null]))));
  process.exit(0);
}
const findIssue = (ref) => {
  const issue = state.issues.find((item) => item.number === Number(ref));
  if (!issue) {
    save();
    console.error(`fake gh: no issue ${ref}`);
    process.exit(1);
  }
  return issue;
};
if (group === "label" && action === "create") {
  if (!state.labels.includes(args[2])) state.labels.push(args[2]);
  save();
  process.exit(0);
}
if (group === "issue" && action === "create") {
  const label = option("--label");
  if (!state.labels.includes(label)) {
    save();
    console.error(`fake gh: label ${label} does not exist`);
    process.exit(1);
  }
  // Issues and pull requests share one number sequence on GitHub; keep them apart here.
  const number = 1000 + state.issues.length + 1;
  const url = `https://github.test/owner/repo/issues/${number}`;
  state.issues.push({ number, url, state: "OPEN", title: option("--title"), labels: [label], assignee: option("--assignee"),
    body: readFileSync(option("--body-file"), "utf8"), comments: [] });
  save();
  console.log(url);
  process.exit(0);
}
if (group === "issue" && action === "list") {
  const label = option("--label");
  const fields = (option("--json") ?? "").split(",").filter(Boolean);
  save();
  console.log(JSON.stringify(state.issues.filter((issue) => !label || issue.labels.includes(label))
    .map((issue) => Object.fromEntries(fields.map((field) => [field, issue[field] ?? null])))));
  process.exit(0);
}
if (group === "issue" && action === "comment") {
  findIssue(args[2]).comments.push({ body: readFileSync(option("--body-file"), "utf8"), createdAt: "2020-01-01T00:00:00Z",
    author: { login: "factory" } });
  save();
  process.exit(0);
}
if (group === "issue" && action === "close") {
  findIssue(args[2]).state = "CLOSED";
  save();
  process.exit(0);
}
if (group === "api") {
  const pr = find(args[1]);
  save();
  if (option("--jq") === ".closed_by.login") console.log(pr.closedBy ?? "");
  else console.log(JSON.stringify({ number: pr.number, closed_by: pr.closedBy ? { login: pr.closedBy } : null }));
  process.exit(0);
}
save();
console.error(`fake gh: unsupported call: ${args.join(" ")}`);
process.exit(2);
