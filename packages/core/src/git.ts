import { execFileSync } from "node:child_process";
import type { IntentContract } from "@vouchdev/spec";
import { selectExistingTests, testSearchTerms, isTestSource, type ExistingTest } from "./context.ts";
import { DEFAULT_ECOSYSTEMS, type Ecosystems } from "./ecosystems.ts";
import { changedFilesFromDiff } from "./diff.ts";

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

/** Read-only git access. `scope` is e.g. ["-C", repoRoot] or ["--git-dir", bareDir]. */
export class GitReader {
  constructor(protected readonly scope: string[]) {}

  run(...args: string[]): string {
    try {
      return execFileSync("git", [...this.scope, ...args], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      const err = e as { status?: number; stderr?: string };
      throw Object.assign(new GitError(`git ${args[0]} failed: ${(err.stderr ?? String(e)).trim().split("\n")[0]}`), {
        status: err.status,
        stdout: (e as { stdout?: string }).stdout ?? "",
      });
    }
  }

  /** Like run, but exit status 1 (git grep: no match; git diff --no-index: files differ) is not an error. */
  runAllow1(...args: string[]): string {
    try {
      return this.run(...args);
    } catch (e) {
      const err = e as { status?: number; stdout?: string };
      if (err.status === 1) return err.stdout ?? "";
      throw e;
    }
  }

  resolve(rev: string): string {
    return this.run("rev-parse", "--verify", `${rev}^{commit}`).trim();
  }

  files(sha: string): string[] {
    return this.run("ls-tree", "-r", "--name-only", sha).split("\n").filter(Boolean);
  }

  show(sha: string, path: string): string {
    return this.run("show", `${sha}:${path}`);
  }

  /** For each test source file at `sha`, which of `terms` it mentions in its content or file name. */
  grepTests(sha: string, terms: string[], eco: Ecosystems = DEFAULT_ECOSYSTEMS): { path: string; matched: string[] }[] {
    const hits = new Map<string, Set<string>>();
    const add = (path: string, term: string) => (hits.get(path) ?? hits.set(path, new Set()).get(path)!).add(term);
    for (const term of terms) {
      for (const line of this.runAllow1("grep", "-l", "-F", "-e", term, sha).split("\n")) {
        const path = line.slice(sha.length + 1); // "<sha>:<path>"
        if (path && isTestSource(path, eco)) add(path, term);
      }
    }
    // A test named after a changed file is relevant even if it never spells the name out.
    for (const path of this.files(sha)) {
      if (!isTestSource(path, eco)) continue;
      const name = path.split("/").pop()!;
      for (const term of terms) if (name.includes(term)) add(path, term);
    }
    return [...hits].map(([path, set]) => ({ path, matched: [...set] }));
  }

  testSourceCount(sha: string, eco: Ecosystems = DEFAULT_ECOSYSTEMS): number {
    return this.files(sha).filter((p) => isTestSource(p, eco)).length;
  }
}

/** Related tests as they stood at `sha` (the base, before the change), within a byte budget. */
export function findExistingTests(
  git: GitReader,
  sha: string,
  contract: IntentContract,
  diff: string,
  budgetKb: number,
  eco: Ecosystems = DEFAULT_ECOSYSTEMS,
): { tests: ExistingTest[]; terms: string[] } {
  if (budgetKb <= 0) return { tests: [], terms: [] };
  const changedFiles = changedFilesFromDiff(diff);
  const terms = testSearchTerms(contract, changedFiles);
  const tests = selectExistingTests({
    matches: git.grepTests(sha, terms, eco),
    changedFiles,
    read: (p) => git.show(sha, p),
    budgetBytes: budgetKb * 1024,
    totalTests: git.testSourceCount(sha, eco),
    eco,
  });
  return { tests, terms };
}
