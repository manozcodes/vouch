import { execFileSync } from "node:child_process";
import { summarizeLayout } from "@vouchdev/core";

/** Tiny GitHub REST client. Authenticated (60 → 5000 req/h) via GITHUB_TOKEN, else the `gh` CLI login. */
const API = "https://api.github.com";

let cachedToken: string | null | undefined;
export function githubToken(): string | null {
  if (cachedToken !== undefined) return cachedToken;
  cachedToken = process.env.GITHUB_TOKEN || null;
  if (!cachedToken) {
    try {
      cachedToken = execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
    } catch {
      cachedToken = null; // gh not installed or not logged in: fall back to unauthenticated
    }
  }
  return cachedToken;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

function headers(accept = "application/vnd.github+json"): Record<string, string> {
  const h: Record<string, string> = { Accept: accept, "User-Agent": "vouch-backtest", "X-GitHub-Api-Version": "2022-11-28" };
  const token = githubToken();
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/** fetch with retries for network blips ("fetch failed") and 5xx; other errors surface at once. */
async function fetchRetry(url: string, init: RequestInit, attempts = 3): Promise<Response> {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status < 500 || i >= attempts) return res;
    } catch (e) {
      if (i >= attempts) throw e;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
}

async function get<T>(path: string): Promise<T> {
  const res = await fetchRetry(`${API}${path}`, { headers: headers() });
  if (!res.ok) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const hint =
      remaining === "0"
        ? ` (rate limit exhausted${githubToken() ? "" : "; run 'gh auth login' or set GITHUB_TOKEN"})`
        : "";
    throw new GitHubError(`GitHub ${res.status} for ${path}${hint}: ${(await res.text()).slice(0, 200)}`, res.status);
  }
  return (await res.json()) as T;
}

export interface IssueLike {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  created_at: string;
  pull_request?: { merged_at: string | null };
}

export async function searchIssues(q: string, opts: { perPage?: number; page?: number; sort?: string } = {}) {
  const params = new URLSearchParams({
    q,
    per_page: String(opts.perPage ?? 100),
    page: String(opts.page ?? 1),
    ...(opts.sort ? { sort: opts.sort, order: "desc" } : {}),
  });
  return get<{ total_count: number; items: IssueLike[] }>(`/search/issues?${params}`);
}

/** Issues endpoint also serves PRs (with `pull_request.merged_at`). */
export function getIssue(repo: string, n: number) {
  return get<IssueLike>(`/repos/${repo}/issues/${n}`);
}

/** Directory map of the default branch (one API call), condensed for the drafter. */
export async function getRepoLayout(repo: string): Promise<string[]> {
  const { tree } = await get<{ tree: { path: string; type: string }[] }>(`/repos/${repo}/git/trees/HEAD?recursive=1`);
  return summarizeLayout(tree);
}

/** PR diff via github.com (not the REST API, so it doesn't spend API quota). */
export async function getPrDiff(repo: string, n: number): Promise<string> {
  const res = await fetchRetry(`https://github.com/${repo}/pull/${n}.diff`, { headers: { "User-Agent": "vouch-backtest" } });
  if (!res.ok) throw new GitHubError(`Diff ${res.status} for ${repo}#${n}`, res.status);
  return res.text();
}

/** PRs that contain a commit (used to map "This reverts commit <sha>" back to a PR). */
export function getCommitPulls(repo: string, sha: string) {
  return get<{ number: number; merged_at: string | null }[]>(`/repos/${repo}/commits/${sha}/pulls`);
}

/** The commit a PR was based on: the repository as it stood before the change. */
export async function getPrBaseSha(repo: string, n: number): Promise<string> {
  return (await get<{ base: { sha: string } }>(`/repos/${repo}/pulls/${n}`)).base.sha;
}
