import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "../../plugins/factory");
const pluginCli = join(plugin, "bin/factory");

type Result = SpawnSyncReturns<string>;

export class FactoryRepo {
  readonly root = mkdtempSync(join(tmpdir(), "factory-characterization-"));
  readonly env: NodeJS.ProcessEnv;

  constructor(check = "true", registrationExecutable = pluginCli, beforeBaseline?: (repo: FactoryRepo) => void) {
    this.env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|FACTORY_|CLAUDE_)/.test(key)));
    Object.assign(this.env, {
      HOME: join(this.root, "home"), XDG_CONFIG_HOME: join(this.root, "home", ".config"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Factory Test", GIT_AUTHOR_EMAIL: "factory@example.invalid",
      GIT_COMMITTER_NAME: "Factory Test", GIT_COMMITTER_EMAIL: "factory@example.invalid",
      GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
      LC_ALL: "C", TZ: "UTC", NO_COLOR: "1",
    });
    mkdirSync(this.env.HOME!, { recursive: true });
    this.git("init", "-q", "-b", "main");
    this.git("config", "core.hooksPath", join(this.root, "no-hooks"));
    this.write(".gitignore", ".claude/worktrees/\nhome/\n");
    this.write("factory/config.json", JSON.stringify({
      defaultBranch: "main", maxParallel: 3, maxRounds: 2,
      commands: { setup: "true", check, e2e: "true", screenshot: "true" },
      alwaysEscalate: [], maxDiffLines: 400,
    }, null, 2) + "\n");
    for (const dir of ["factory/tickets", "factory/specs", "factory/runs"]) mkdirSync(join(this.root, dir), { recursive: true });
    this.write("factory/tickets/T-001.md", ticket("T-001", "Completed prerequisite", "merged", 2, "[]"));
    this.write("factory/tickets/T-002.md", ticket("T-002", "Ready work", "ready", 2, "[T-001]"));
    this.write("factory/tickets/T-003.md", ticket("T-003", "Blocked work", "ready", 1, "[T-002]"));
    this.write("factory/specs/T-002.md", "# Example specification\n");
    this.write("factory/runs/T-001.json", JSON.stringify({
      ticket: "T-001", title: "Completed prerequisite", startedAt: "2020-01-01T00:00:00.000Z",
      finishedAt: "2020-01-01T00:05:00.000Z", outcome: "merged",
      events: [{ at: "2020-01-01T00:01:00.000Z", stage: "build", round: 1 }],
    }, null, 2) + "\n");
    this.write("work.txt", "base\n");
    beforeBaseline?.(this);
    this.git("add", ".");
    this.git("commit", "-qm", "fixture baseline");
    const registered = this.cli(["coordinator-register", "--json"], registrationExecutable);
    if (registered.status !== 0) throw new Error(`factory coordinator registration failed: ${registered.stderr}`);
  }

  write(path: string, contents: string): void {
    const target = join(this.root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }

  git(...args: string[]): string {
    const result = spawnSync("git", args, { cwd: this.root, env: this.env, encoding: "utf8" });
    if (result.error || result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.error ?? result.stderr}`);
    return result.stdout.trimEnd();
  }

  cli(args: string[], executable = pluginCli, options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}): Result {
    const result = spawnSync(executable, args, { cwd: options.cwd ?? this.root,
      env: { ...this.env, ...options.env }, input: options.input, encoding: "utf8" });
    if (result.error) throw result.error;
    return result;
  }

  brokenCli(): string {
    const executable = join(this.root, "home/broken-plugin/bin/factory");
    mkdirSync(dirname(executable), { recursive: true });
    copyFileSync(pluginCli, executable);
    this.write("home/broken-plugin/scripts/cli.ts", 'console.error("broken disposable CLI"); process.exit(1);\n');
    return executable;
  }

  dispose(): void { rmSync(this.root, { recursive: true, force: true }); }
}

function ticket(id: string, title: string, status: string, priority: number, depends: string): string {
  return `---\nid: ${id}\ntitle: ${title}\nstatus: ${status}\ntype: feature\npriority: ${priority}\ndepends_on: ${depends}\nsource: manual\n---\n\n## Request\n\nFixture request.\n`;
}
