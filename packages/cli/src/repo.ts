import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { GitError, GitReader, summarizeLayout } from "@vouchdev/core";

export const VOUCH_DIR = ".vouch";
export const INTENTS_DIR = join(VOUCH_DIR, "intents");

function findRoot(cwd: string): string {
  try {
    return new GitReader(["-C", cwd]).run("rev-parse", "--show-toplevel").trim();
  } catch {
    throw new GitError(`${cwd} is not inside a git repository`);
  }
}

/**
 * The working repository: a checkout the CLI reads but never commits to.
 * Every git command runs from the repo root, so paths and pathspecs mean the
 * same thing whichever subfolder the user started in.
 */
export class LocalRepo extends GitReader {
  readonly root: string;
  constructor(cwd: string) {
    const root = findRoot(cwd);
    super(["-C", root]);
    this.root = root;
  }

  /** "owner/repo" from the origin remote, or the folder name. */
  slug(): string {
    try {
      const url = this.run("remote", "get-url", "origin").trim();
      const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
      if (m?.[1]) return m[1];
    } catch {
      // no origin remote
    }
    return basename(this.root);
  }

  /** Directory map of HEAD for the drafter (empty in a repo with no commits). */
  layout(): string[] {
    try {
      const entries = this.run("ls-tree", "-r", "-t", "HEAD")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [meta, path] = line.split("\t");
          return { path: path!, type: meta!.split(" ")[1]! };
        });
      return summarizeLayout(entries);
    } catch {
      return [];
    }
  }

  /** The branch to compare against: origin's default branch, else main or master. */
  defaultBase(): string {
    try {
      return this.run("symbolic-ref", "--short", "refs/remotes/origin/HEAD").trim();
    } catch {
      // no origin HEAD: fall through
    }
    for (const b of ["main", "master"]) {
      try {
        this.resolve(b);
        return b;
      } catch {
        // try the next one
      }
    }
    throw new GitError("Could not find a base branch; pass --base <branch>");
  }

  /**
   * The change under review: everything since the merge-base with `base`, including
   * uncommitted edits and new untracked files (agents often leave work uncommitted).
   * Vouch's own files are left out so contracts don't count as part of the change.
   */
  changeSince(base: string): { mergeBase: string; diff: string } {
    const mergeBase = this.run("merge-base", base, "HEAD").trim();
    const exclude = `:(exclude)${VOUCH_DIR}`;
    const tracked = this.run("diff", "--no-color", "--no-ext-diff", mergeBase, "--", ".", exclude);
    const untracked = this.run("ls-files", "--others", "--exclude-standard", "--", ".", exclude)
      .split("\n")
      .filter(Boolean)
      .map((f) => this.runAllow1("diff", "--no-color", "--no-index", "--", "/dev/null", f))
      .join("");
    return { mergeBase, diff: tracked + untracked };
  }

  /**
   * The change on another branch or commit since it left `base`: the merge-base and the diff
   * from there to `ref`, leaving out .vouch/ like changeSince. For comparing attempts (vouch rank).
   */
  changeBetween(base: string, ref: string): { mergeBase: string; diff: string } {
    const sha = this.resolve(ref);
    const mergeBase = this.run("merge-base", base, sha).trim();
    const diff = this.run("diff", "--no-color", "--no-ext-diff", mergeBase, sha, "--", ".", `:(exclude)${VOUCH_DIR}`);
    return { mergeBase, diff };
  }

  /**
   * Files under .vouch/ that this change touches (committed, uncommitted or untracked). `changeSince`
   * leaves .vouch/ out of the diff the verifier reads, but the merge policy still needs to know
   * when a change edits the configuration that judges it. Learning signals and the cache aren't config.
   */
  vouchFilesChanged(mergeBase: string): string[] {
    const tracked = this.run("diff", "--name-only", "--no-color", mergeBase, "--", VOUCH_DIR).split("\n");
    const untracked = this.run("ls-files", "--others", "--exclude-standard", "--full-name", "--", VOUCH_DIR).split("\n");
    return [...new Set([...tracked, ...untracked].filter(Boolean))].filter((f) => !/^\.vouch\/(signals\.jsonl$|\.cache\/|runs\/)/.test(f));
  }

  /** Files tracked in the index, as repo-root-relative paths even when run from a subfolder. */
  trackedFiles(): string[] {
    return this.run("ls-files", "--full-name").split("\n").filter(Boolean);
  }

  head(): string | undefined {
    try {
      return this.resolve("HEAD");
    } catch {
      return undefined;
    }
  }

  branch(): string | undefined {
    try {
      return this.run("rev-parse", "--abbrev-ref", "HEAD").trim();
    } catch {
      return undefined;
    }
  }

  path(...parts: string[]): string {
    return join(this.root, ...parts);
  }

  /** Contract files in .vouch/intents, as repo-relative paths. */
  contracts(): string[] {
    const dir = this.path(INTENTS_DIR);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => join(INTENTS_DIR, f));
  }
}
