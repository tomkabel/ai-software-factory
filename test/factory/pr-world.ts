// A bare remote, a fake `gh` and a reviewer's clone around one factory repository.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { authorityProviderPaths } from "../../plugins/factory/scripts/authority-provider.ts";
import { FactoryRepo, plugin } from "./harness.ts";

export const fakeGh = resolve(fileURLToPath(import.meta.url), "../../fixtures/fake-gh/gh.mjs");

export interface FakePr {
  number: number; state: string; headRefName: string; headRefOid: string; body: string; createdAt: string;
  mergedAt: string | null; closedAt: string | null; mergeCommit: { oid: string } | null; mergedBy: { login: string } | null;
  closedBy: string | null; comments: Array<{ body: string; createdAt: string; author: { login: string } }>;
}

export class PrWorld {
  readonly repo: FactoryRepo;
  readonly remote: string;
  readonly reviewer: string;
  readonly statePath: string;
  readonly env: NodeJS.ProcessEnv;
  /** Where the records are: the repository itself, or the ledger worktree after `moveLedger`. */
  records: string;

  constructor(t: TestContext) {
    let remote = "";
    let origin = "";
    this.repo = new FactoryRepo("true", undefined, (repo) => {
      remote = join(repo.root, "home/remote.git");
      repo.git("init", "-q", "--bare", "-b", "main", remote);
      // The coordinator requires an HTTPS/SSH origin and keys host-wide authority state by it,
      // so each run gets its own origin; insteadOf routes it to the local bare repo.
      origin = `https://example.invalid/acme/factory-pr-${randomUUID()}.git`;
      repo.git("remote", "add", "origin", origin);
      repo.git("config", `url.${remote}.insteadOf`, origin);
      const config = JSON.parse(readFileSync(join(repo.root, "factory/config.json"), "utf8"));
      config.pullRequests = { remote: "origin", branchPrefix: "factory/" };
      repo.write("factory/config.json", `${JSON.stringify(config, null, 2)}\n`);
      repo.write("factory/kaizen.md", readFileSync(join(plugin, "templates/kaizen.md"), "utf8"));
    });
    t.after(() => this.repo.dispose());
    // coordinator-register writes the authority record under the host state root, outside the temp repo.
    t.after(() => rmSync(authorityProviderPaths(origin).record, { force: true }));
    this.remote = remote;
    this.records = this.repo.root;
    this.repo.git("push", "-q", "origin", "main");
    this.reviewer = join(this.repo.root, "home/reviewer");
    this.repo.git("clone", "-q", this.remote, this.reviewer);
    const bin = join(this.repo.root, "home/bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\nexec node ${JSON.stringify(fakeGh)} "$@"\n`);
    chmodSync(join(bin, "gh"), 0o755);
    this.statePath = join(this.repo.root, "home/gh-state.json");
    this.env = { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: this.statePath, FAKE_GH_REMOTE: this.remote };
  }

  factory(...args: string[]): string {
    const result = this.repo.cli(args, undefined, { env: this.env });
    assert.equal(result.status, 0, `factory ${args.join(" ")}: ${result.stderr}\n${result.stdout}`);
    return result.stdout;
  }

  sync(...args: string[]) {
    return this.repo.cli(["pr-sync", ...args], undefined, { env: this.env });
  }

  /** A builder's worktree branch with one commit, then the evaluator and approver events. */
  build(id: string, file: string, contents: string, decision: "MERGE" | "ESCALATE"): string {
    const branch = `build-${id}`;
    const worktree = join(this.repo.root, `.claude/worktrees/${id}`);
    // As in a real run, the builder branches after ledger commits the remote has not seen.
    this.factory("set", id, "building");
    this.repo.git("worktree", "add", "-q", "-b", branch, worktree, "main");
    writeFileSync(join(worktree, file), contents);
    this.repo.git("-C", worktree, "add", file);
    this.repo.git("-C", worktree, "commit", "-qm", `build ${id}`);
    this.factory("log", id, "build", JSON.stringify({ round: 1, branch, worktree }));
    this.factory("log", id, "evaluate", JSON.stringify({ round: 1, verdict: "PASS", feedback: "all criteria met" }));
    this.factory("log", id, "approve", JSON.stringify({ decision, reason: `approver says ${decision}`, mustEscalate: decision === "ESCALATE" }));
    if (decision === "MERGE") this.factory("set", id, "approved");
    else this.factory("set", id, "needs-human", "approver escalated");
    return this.repo.git("rev-parse", branch);
  }

  state(): { prs: FakePr[]; calls: string[] } {
    return JSON.parse(readFileSync(this.statePath, "utf8"));
  }

  update(number: number, change: Partial<FakePr>): void {
    const state = this.state();
    Object.assign(state.prs.find((pr) => pr.number === number)!, change);
    writeFileSync(this.statePath, JSON.stringify(state));
  }

  /** What GitHub's Merge button does: a --no-ff merge of the PR head into the remote default branch. */
  mergeOnGitHub(number: number, login: string, comment?: string): string {
    const pr = this.state().prs.find((item) => item.number === number)!;
    const git = (...args: string[]) => this.repo.git("-C", this.reviewer, ...args);
    git("fetch", "-q", "origin");
    git("checkout", "-q", "-B", "main", "origin/main");
    git("merge", "-q", "--no-ff", "-m", `Merge pull request #${number}`, `origin/${pr.headRefName}`);
    this.reviewedPush();
    const oid = git("rev-parse", "HEAD");
    this.update(number, { state: "MERGED", mergedAt: "2020-01-01T00:14:00Z", mergeCommit: { oid }, mergedBy: { login },
      comments: comment ? [{ body: comment, createdAt: "2020-01-01T00:13:00Z", author: { login } }] : [] });
    return oid;
  }

  events(id: string): Array<Record<string, unknown>> {
    return JSON.parse(readFileSync(join(this.records, `factory/runs/${id}.json`), "utf8")).events;
  }

  status(id: string): string {
    return readFileSync(join(this.records, `factory/tickets/${id}.md`), "utf8").match(/^status: (\S+)$/m)![1]!;
  }

  private reviewedPush(): void {
    const marker = join(this.remote, "reviewed");
    writeFileSync(marker, "");
    this.repo.git("-C", this.reviewer, "push", "-q", "origin", "main");
    rmSync(marker);
  }

  /** From here on the remote takes the default branch only from a pull request merge, as branch protection does. */
  protectMain(): void {
    const hook = join(this.remote, "hooks/update");
    mkdirSync(join(this.remote, "hooks"), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\n[ "$1" != refs/heads/main ] || [ -e ${JSON.stringify(join(this.remote, "reviewed"))} ] || { echo "main is protected" >&2; exit 1; }\n`);
    chmodSync(hook, 0o755);
    this.repo.git("config", "--file", join(this.remote, "config"), "core.hooksPath", join(this.remote, "hooks"));
  }

  /** The migration a repository goes through: policy and cleanup land on main, then ledger-init. */
  moveLedger(): string {
    const file = join(this.repo.root, "factory/config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    config.ledger = { branch: "factory-ledger" };
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    this.repo.git("rm", "-rq", "--ignore-unmatch", "factory/tickets", "factory/specs", "factory/runs", "factory/kaizen.md");
    this.repo.git("add", "factory/config.json");
    this.repo.git("commit", "-qm", "move the records to factory-ledger");
    this.repo.git("push", "-q", "origin", "main");
    this.protectMain();
    const path = join(this.repo.root, "home/ledger");
    this.factory("ledger-init", "--path", path, "--json");
    this.records = path;
    return path;
  }
}
