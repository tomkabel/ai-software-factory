// ADR 010. Moves the factory's records to their own branch, checked out in a linked worktree,
// so the default branch only ever changes through reviewed pull requests.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { primaryWorktree, readRegistration, registerCoordinator, type CoordinatorRegistration } from "./coordinator.ts";
import { FactoryError, gitEnv } from "./factory-error.ts";
import type { Policy } from "./policy.ts";

/** What moves. `config.json`, `intake.json` and `evidence/` stay with the code, under review. */
const LEDGER_PATHS = ["factory/tickets", "factory/specs", "factory/runs", "factory/history", "factory/kaizen.md"];

const README = `# Factory ledger

This branch holds the software factory's own records: tickets, specs, run logs and the
kaizen list. The factory writes them here, so \`main\` only changes through reviewed pull
requests. The branch has no code and shares no history with the default branch: never merge it.
`;

export interface LedgerPlan {
  branch: string;
  path: string;
  source: "existing local branch" | "existing remote branch" | "import" | "remote not checked (dry run)";
  commits: string[];
}

function runner(cwd: string) {
  return (args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): string => {
    try {
      return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd, encoding: "utf8", input: options.input ?? "",
        stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
        env: { ...gitEnv, GIT_TERMINAL_PROMPT: "0", ...options.env } }).trimEnd();
    } catch (error) {
      const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
      throw new FactoryError(`git ${args[0]} failed${stderr ? `: ${stderr}` : ""}`, 3);
    }
  };
}

function hasRef(git: ReturnType<typeof runner>, ref: string): boolean {
  return git(["for-each-ref", "--format=%(refname)", ref]) === ref;
}

function settings(policy: Policy): { branch: string; remote: string } {
  if (!policy.ledger || !policy.pullRequests) {
    throw new FactoryError('ledger-init needs "ledger": {"branch": "<name>"} in factory/config.json; commit it first', 2);
  }
  return { branch: policy.ledger.branch, remote: policy.pullRequests.remote };
}

/** `checkRemote: false` is for previews: it never contacts the remote, so the remote's state is reported as unchecked. */
export function planLedger(codeRoot: string, commonDir: string, policy: Policy, requested?: string, checkRemote = true): LedgerPlan {
  const { branch, remote } = settings(policy);
  if (primaryWorktree(commonDir) !== codeRoot) {
    throw new FactoryError(`run ledger-init from the repository's main checkout at ${primaryWorktree(commonDir)}`, 3);
  }
  const git = runner(codeRoot);
  const pending = git(["status", "--porcelain", "--untracked-files=all", "--", "factory/"]);
  if (pending) throw new FactoryError("factory/ has uncommitted changes; commit or discard them before ledger-init", 3);
  const path = requested ? resolve(requested) : join(dirname(codeRoot), `${basename(codeRoot)}-${branch.replaceAll("/", "-")}`);
  if (hasRef(git, `refs/heads/${branch}`)) return { branch, path, source: "existing local branch", commits: [] };
  if (!checkRemote) return { branch, path, source: "remote not checked (dry run)", commits: [] };
  // Fails closed when the remote cannot be asked: importing again would fork the ledger.
  if (git(["ls-remote", "--heads", remote, `refs/heads/${branch}`])) {
    return { branch, path, source: "existing remote branch", commits: [] };
  }
  const commits = git(["rev-list", "--first-parent", "--reverse", `refs/heads/${policy.defaultBranch}`, "--", ...LEDGER_PATHS])
    .split("\n").filter(Boolean);
  return { branch, path, source: "import", commits };
}

/** Replays the records' history without the code, keeping dates because the census reads them. */
function importHistory(git: ReturnType<typeof runner>, commits: string[]): string {
  const scratch = mkdtempSync(join(tmpdir(), "factory-ledger-"));
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  try {
    const readme = git(["hash-object", "-w", "--stdin"], { input: README });
    const kaizen = git(["hash-object", "-w", "--stdin"],
      { input: readFileSync(new URL("../templates/kaizen.md", import.meta.url), "utf8") });
    // Entries are laid over what is there. The factory never deletes a record, so a deletion on the
    // default branch is the cleanup that comes with this move, whole or in parts, and must not follow it.
    git(["read-tree", "--empty"], { env });
    const tree = (entries: string): string => {
      git(["update-index", "-z", "--index-info"], { env, input: entries });
      return git(["write-tree"], { env });
    };
    // Its own root commit: a guard comparing patches with the default branch must not
    // take the replayed commits for work that is already merged.
    let last = tree(`100644 blob ${readme}\tfactory/README.md\0`);
    let tip = git(["commit-tree", last, "-m", "factory: start the ledger branch"]);
    for (const commit of commits) {
      const next = tree(git(["ls-tree", "-r", "-z", commit, "--", ...LEDGER_PATHS]));
      if (next === last) continue;
      last = next;
      const [name, email, date, committer, committerEmail, committed] =
        git(["show", "-s", "--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI", commit]).split("\0");
      const subject = git(["show", "-s", "--format=%s", commit]);
      tip = git(["commit-tree", next, "-p", tip, "-F", "-"], { input: `${subject}\n\nImported-from: ${commit}\n`, env: {
        GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: committer, GIT_COMMITTER_EMAIL: committerEmail, GIT_COMMITTER_DATE: committed } });
    }
    if (!git(["ls-tree", "--name-only", last, "factory/kaizen.md"])) {
      tip = git(["commit-tree", tree(`100644 blob ${kaizen}\tfactory/kaizen.md\0`), "-p", tip, "-m", "factory: add the kaizen list"]);
    }
    return tip;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The branch is the record; its folder can be made again. Without it no command resolves the coordinator. */
export function restoreLedgerWorktree(root: string): void {
  const git = runner(root);
  const registration = readRegistration(realpathSync(git(["rev-parse", "--path-format=absolute", "--git-common-dir"])));
  if (!registration || existsSync(registration.checkout) || !hasRef(git, `refs/heads/${registration.branch}`)) return;
  git(["worktree", "prune"]);
  git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--quiet", registration.checkout, registration.branch]);
}

/** Idempotent: a rerun after a partial failure adopts the branch and worktree that exist. */
export function initLedger(codeRoot: string, commonDir: string, policy: Policy, requested?: string):
  LedgerPlan & { registration: CoordinatorRegistration } {
  const plan = planLedger(codeRoot, commonDir, policy, requested);
  const { remote } = settings(policy);
  const git = runner(codeRoot);
  const ref = `refs/heads/${plan.branch}`;
  if (plan.source === "existing remote branch") {
    git(["fetch", "--quiet", "--no-tags", remote, `+${ref}:refs/remotes/${remote}/${plan.branch}`]);
    git(["update-ref", ref, `refs/remotes/${remote}/${plan.branch}`, ""]);
  } else if (plan.source === "import") {
    git(["update-ref", ref, importHistory(git, plan.commits), ""]);
  }
  // The repository's checkout hooks expect its code, which this branch does not have.
  if (!existsSync(plan.path)) git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--quiet", plan.path, plan.branch]);
  const path = realpathSync(plan.path);
  const head = runner(path)(["rev-parse", "HEAD"]);
  const existing = readRegistration(commonDir);
  const registration = registerCoordinator(commonDir, path, plan.branch,
    { reRegister: existing !== undefined, reconciledHead: head, moveFrom: existing?.checkout });
  return { ...plan, path, registration };
}
