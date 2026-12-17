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
