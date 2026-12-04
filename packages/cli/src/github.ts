/**
 * The few GitHub REST calls the Action needs beyond comments: reading and writing files on a
 * branch (the ledger), pull requests, reviews and commits. Kept small and injectable for tests.
 */
export class GitHubApi {
  constructor(
    readonly apiUrl: string,
    /** owner/repo */
    readonly repository: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    /**
     * Branches this client may write to. GitHub can't scope a token to one branch (contents:
     * write covers the default branch too), so the limit is enforced here as well.
     */
    private readonly writable: readonly string[] = [],
  ) {}

  private assertWritable(branch: string): void {
    if (!this.writable.includes(branch)) throw new Error(`Vouch refuses to write to branch "${branch}" (allowed: ${this.writable.join(", ") || "none"})`);
  }

  async call<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const res = await this.fetchImpl(`${this.apiUrl}/repos/${this.repository}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    return { status: res.status, data: data as T };
  }

  async ok<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.call<T>(method, path, body);
    if (r.status >= 300) throw new Error(`GitHub ${method} ${path} failed: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
    return r.data;
  }

  /** A file on a branch, or undefined when the file or branch doesn't exist. */
  async getFile(path: string, ref: string): Promise<{ text: string; sha: string } | undefined> {
    const r = await this.call<{ content?: string; sha: string }>("GET", `/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`);
    if (r.status === 404) return undefined;
    if (r.status >= 300) throw new Error(`Reading ${path} on ${ref} failed: ${r.status}`);
    return { text: Buffer.from(r.data.content ?? "", "base64").toString("utf8"), sha: r.data.sha };
  }

  /** Files directly in a folder on a branch ("" for the root). */
  async listFiles(dir: string, ref: string): Promise<string[]> {
    const r = await this.call<{ name: string; type: string }[]>("GET", `/contents/${encodePath(dir)}?ref=${encodeURIComponent(ref)}`);
    if (r.status === 404) return [];
    if (r.status >= 300 || !Array.isArray(r.data)) throw new Error(`Listing ${dir || "/"} on ${ref} failed: ${r.status}`);
    return r.data.filter((f) => f.type === "file").map((f) => f.name);
  }

  /** Create or update a file. Returns false on a write conflict (someone else wrote first). */
  async putFile(path: string, branch: string, text: string, message: string, sha?: string): Promise<boolean> {
    this.assertWritable(branch);
    const r = await this.call("PUT", `/contents/${encodePath(path)}`, {
      message,
      branch,
      content: Buffer.from(text, "utf8").toString("base64"),
      ...(sha ? { sha } : {}),
    });
    if (r.status === 409 || r.status === 422) return false;
    if (r.status >= 300) throw new Error(`Writing ${path} on ${branch} failed: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
    return true;
  }

  /** Make sure a branch exists. A new one starts as an orphan with only a README: it shares no history with the code. */
  async ensureOrphanBranch(branch: string, readme: string): Promise<void> {
    this.assertWritable(branch);
    const r = await this.call("GET", `/git/ref/heads/${encodeURIComponent(branch)}`);
    if (r.status === 200) return;
    if (r.status !== 404) throw new Error(`Looking up branch ${branch} failed: ${r.status}`);
    const tree = await this.ok<{ sha: string }>("POST", "/git/trees", { tree: [{ path: "README.md", mode: "100644", type: "blob", content: readme }] });
    const commit = await this.ok<{ sha: string }>("POST", "/git/commits", { message: `Start ${branch}`, tree: tree.sha, parents: [] });
    const made = await this.call("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
    // 422: another run created it meanwhile, which is fine.
    if (made.status >= 300 && made.status !== 422) throw new Error(`Creating branch ${branch} failed: ${made.status}`);
  }

  /** Create a branch at `sha`. Returns false if it already exists. */
  async createBranch(branch: string, sha: string): Promise<boolean> {
    this.assertWritable(branch);
    const r = await this.call("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha });
    if (r.status === 422) return false;
    if (r.status >= 300) throw new Error(`Creating ${branch} failed: ${r.status}`);
    return true;
  }

  /** Move a branch to `sha`, discarding what was on it. */
  async resetBranch(branch: string, sha: string): Promise<void> {
    this.assertWritable(branch);
    await this.ok("PATCH", `/git/refs/heads/${encodeURIComponent(branch)}`, { sha, force: true });
  }

  /** All pages of a list endpoint (up to `maxPages` of 100). */
  async list<T>(path: string, maxPages = 10): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.ok<T[]>("GET", `${path}${sep}per_page=100&page=${page}`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}
