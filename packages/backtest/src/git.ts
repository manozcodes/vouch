import { existsSync, mkdirSync } from "node:fs";
import { GitReader } from "@vouchdev/core";

/**
 * A local bare mirror used to read the repository as it was at a PR's base commit.
 * Commits are fetched shallowly over git (not the REST API), so this costs no API quota or credits.
 */
export class RepoSnapshot extends GitReader {
  constructor(
    readonly repo: string,
    readonly dir: string,
  ) {
    super(["--git-dir", dir]);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      this.run("init", "--bare", "-q");
      this.run("remote", "add", "origin", `https://github.com/${repo}.git`);
    }
  }

  has(sha: string): boolean {
    try {
      this.run("cat-file", "-e", `${sha}^{commit}`);
      return true;
    } catch {
      return false;
    }
  }

  fetch(sha: string): void {
    if (!this.has(sha)) this.run("fetch", "-q", "--depth", "1", "--no-tags", "origin", sha);
  }
}
