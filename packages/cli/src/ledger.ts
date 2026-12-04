import { revertedCommitShas, revertedPrNumbers } from "@vouchdev/core";
import {
  GO_LIVE,
  LEDGER_BRANCH,
  LEDGER_VERSION,
  LedgerEvent,
  ledgerFile,
  ledgerStats,
  parseLedger,
  parsePolicy,
  type DecisionEvent,
  type LedgerResult,
  type LedgerStats,
  type OutcomeEvent,
} from "@vouchdev/spec";
import type { GitHubApi } from "./github.ts";
import type { LocalRepo } from "./repo.ts";

const README = `# Vouch ledger

Written by the Vouch GitHub Action. One JSONL file per month: a \`decision\` line for every
merge decision Vouch made on a PR, and an \`outcome\` line once the PR has settled (merged and
7 days without a revert or hot-fix, reverted, hot-fixed, changes requested, or closed).

Lines are only ever appended. \`vouch ledger\` summarises it locally.
`;

/** Days after merging before a PR's outcome counts as settled. Agreed in docs/ROADMAP.md. */
export const SETTLE_DAYS = 7;
const DAY = 86_400_000;

/**
 * Append events to the ledger branch, creating it on first use. Writes are optimistic: on a
 * conflict (another run wrote first) it re-reads and tries again.
 */
export async function appendEvents(gh: GitHubApi, events: LedgerEvent[]): Promise<void> {
  if (!events.length) return;
  for (const e of events) LedgerEvent.parse(e); // never write a line the reader would skip
  await gh.ensureOrphanBranch(LEDGER_BRANCH, README);
  const byFile = new Map<string, LedgerEvent[]>();
  for (const e of events) byFile.set(ledgerFile(e.at), [...(byFile.get(ledgerFile(e.at)) ?? []), e]);
  for (const [file, list] of byFile) {
    const lines = list.map((e) => JSON.stringify(e)).join("\n") + "\n";
    let written = false;
    for (let attempt = 0; attempt < 5 && !written; attempt++) {
      const current = await gh.getFile(file, LEDGER_BRANCH);
      const text = current ? `${current.text.replace(/\n?$/, "\n")}${lines}` : lines;
      written = await gh.putFile(file, LEDGER_BRANCH, text, `Vouch ledger: ${list.length} event(s)`, current?.sha);
    }
    if (!written) throw new Error(`Could not append to ${file} on ${LEDGER_BRANCH} after 5 tries (concurrent writes)`);
  }
}

/** Every event on the ledger branch, oldest file first. */
export async function readLedger(gh: GitHubApi): Promise<{ events: LedgerEvent[]; skipped: number }> {
  const files = (await gh.listFiles("", LEDGER_BRANCH)).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  let skipped = 0;
  const events: LedgerEvent[] = [];
  for (const f of files) {
    const parsed = parseLedger((await gh.getFile(f, LEDGER_BRANCH))?.text ?? "");
    events.push(...parsed.events);
    skipped += parsed.skipped;
  }
  return { events, skipped };
}

interface Pull {
  number: number;
  state: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string };
  base: { ref: string };
}
interface Commit {
  sha: string;
  commit: { message: string };
}
interface Review {
  state: string;
  commit_id?: string;
  user?: { login?: string; type?: string };
}

/**
 * What happened to one PR, or undefined while it's still open or inside the settling window.
 * Reverted: a commit on the target branch within 7 days names the PR or its merge commit as
 * reverted. Hot-fixed: a "fix" commit in that window names the PR (#n) and touches its files.
 */
export async function settle(gh: GitHubApi, pr: number, now: Date): Promise<Omit<OutcomeEvent, "at" | "ledger" | "type"> | undefined> {
  const p = await gh.ok<Pull>("GET", `/pulls/${pr}`);
  if (p.state === "open") return undefined;
  if (!p.merged_at) return { pr, headSha: p.head.sha, result: "closed" };
  const merged = Date.parse(p.merged_at);
  if (now.getTime() - merged < SETTLE_DAYS * DAY) return undefined;

  const reviews = await gh.list<Review>(`/pulls/${pr}/reviews`);
  const asked = reviews.find((r) => r.state === "CHANGES_REQUESTED" && r.commit_id === p.head.sha && r.user?.type !== "Bot");
  if (asked) return { pr, headSha: p.head.sha, result: "changes-requested", detail: `changes requested by ${asked.user?.login ?? "a reviewer"}` };

  const until = new Date(merged + SETTLE_DAYS * DAY).toISOString();
  const after = (await gh.list<Commit>(`/commits?sha=${encodeURIComponent(p.base.ref)}&since=${encodeURIComponent(p.merged_at)}&until=${encodeURIComponent(until)}`)).filter(
    (c) => c.sha !== p.merge_commit_sha,
  );
  const result = (r: LedgerResult, c: Commit) => ({ pr, headSha: p.head.sha, result: r, detail: `${c.sha.slice(0, 12)} ${c.commit.message.split("\n")[0]}`.slice(0, 200) });
  for (const c of after) {
    const msg = c.commit.message;
    const title = msg.split("\n")[0] ?? "";
    const shas = revertedCommitShas(msg);
    const hitsMerge = p.merge_commit_sha ? shas.some((s) => p.merge_commit_sha!.startsWith(s)) : false;
    if (revertedPrNumbers(gh.repository, msg, title).includes(pr) || hitsMerge) return result("reverted", c);
  }
  const named = after.filter((c) => /\b(hot-?fix|fix(es|ed)?|fixup)\b/i.test(c.commit.message) && new RegExp(`#${pr}\\b`).test(c.commit.message));
  if (named.length) {
    const files = new Set((await gh.list<{ filename: string }>(`/pulls/${pr}/files`, 30)).map((f) => f.filename));
    for (const c of named) {
      const detail = await gh.ok<{ files?: { filename: string }[] }>("GET", `/commits/${c.sha}`);
      if ((detail.files ?? []).some((f) => files.has(f.filename))) return result("hot-fixed", c);
    }
  }
  return { pr, headSha: p.head.sha, result: "merged" };
}

export interface UpdateReport {
  settled: OutcomeEvent[];
  stats: LedgerStats;
  /** URL of the go-live PR, when one was opened. */
  goLivePr?: string;
  /** Why no go-live PR was opened although the numbers allow it. */
  goLiveSkipped?: string;
}

/**
 * The scheduled job: record outcomes for PRs that have settled, then, if shadow mode has earned
 * it, open a PR that switches the policy to live. A person merges that PR; Vouch never does.
 */
export async function updateLedger(gh: GitHubApi, opts: { now?: Date; maxPrs?: number; defaultBranch: string }): Promise<UpdateReport> {
  const now = opts.now ?? new Date();
  const { events } = await readLedger(gh);
  const done = new Set(events.filter((e) => e.type === "outcome").map((e) => e.pr));
  // Open PRs can't settle. One listing finds them all, so long-lived ones never use up the
  // per-run budget and starve merged PRs of their outcome.
  const open = new Set((await gh.list<{ number: number }>("/pulls?state=open", 20)).map((p) => p.number));
  const pending = [...new Set(events.filter((e): e is DecisionEvent => e.type === "decision" && !done.has(e.pr) && !open.has(e.pr)).map((e) => e.pr))].slice(
    0,
    opts.maxPrs ?? 50,
  );
  const settled: OutcomeEvent[] = [];
  for (const pr of pending) {
    const o = await settle(gh, pr, now);
    if (o) settled.push({ ledger: LEDGER_VERSION, type: "outcome", at: now.toISOString(), ...o });
  }
  await appendEvents(gh, settled);
  const stats = ledgerStats([...events, ...settled]);
  const live = stats.readyForLive ? await proposeLive(gh, opts.defaultBranch, stats) : undefined;
  return { settled, stats, ...(live?.url ? { goLivePr: live.url } : {}), ...(live?.skipped ? { goLiveSkipped: live.skipped } : {}) };
}

export const GO_LIVE_BRANCH = "vouch/go-live";

const GO_LIVE_TITLE = "Vouch: switch the merge policy to live";

/**
 * Open a PR that changes `mode: shadow` to `mode: live` on the default branch, once. A closed
 * go-live PR means the team said "not yet": Vouch doesn't ask again until someone reopens it or
 * deletes the branch. A `vouch/go-live` branch that Vouch didn't make is left alone.
 */
async function proposeLive(gh: GitHubApi, base: string, stats: LedgerStats): Promise<{ url?: string; skipped?: string } | undefined> {
  const policy = await gh.getFile(".vouch/policy.yml", base);
  if (!policy) return { skipped: `no .vouch/policy.yml on ${base}` };
  let mode: string;
  try {
    mode = parsePolicy(policy.text).mode;
  } catch {
    return { skipped: ".vouch/policy.yml doesn't parse" }; // every verify run reports it
  }
  if (mode !== "shadow") return undefined;
  const owner = gh.repository.split("/")[0];
  const earlier = await gh.ok<{ state: string; merged_at?: string | null; html_url: string }[]>(
    "GET",
    `/pulls?state=all&head=${encodeURIComponent(`${owner}:${GO_LIVE_BRANCH}`)}`,
  );
  const openPr = earlier.find((p) => p.state === "open");
  if (openPr) return { skipped: `already proposed: ${openPr.html_url}` };
  const declined = earlier.find((p) => p.state === "closed" && !p.merged_at);
  if (declined) return { skipped: `the team closed ${declined.html_url}; reopen it, or delete the ${GO_LIVE_BRANCH} branch to be asked again` };

  const live = /^mode:\s*shadow\b.*$/m.test(policy.text) ? policy.text.replace(/^mode:\s*shadow\b.*$/m, "mode: live") : `${policy.text.replace(/\n?$/, "\n")}mode: live\n`;
  const baseSha = (await gh.ok<{ object: { sha: string } }>("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha;
  if (!(await gh.createBranch(GO_LIVE_BRANCH, baseSha))) {
    // The branch exists. Reset it only if its tip is Vouch's own commit.
    const tip = (await gh.ok<{ object: { sha: string } }>("GET", `/git/ref/heads/${GO_LIVE_BRANCH}`)).object.sha;
    const message = (await gh.ok<{ message?: string }>("GET", `/git/commits/${tip}`)).message ?? "";
    if (!message.startsWith(GO_LIVE_TITLE)) return { skipped: `a ${GO_LIVE_BRANCH} branch exists that Vouch didn't make; rename or delete it` };
    await gh.resetBranch(GO_LIVE_BRANCH, baseSha);
  }
  await gh.putFile(".vouch/policy.yml", GO_LIVE_BRANCH, live, GO_LIVE_TITLE, policy.sha);
  const pct = Math.round((stats.agreement ?? 0) * 100);
  const pr = await gh.ok<{ html_url: string }>("POST", "/pulls", {
    title: GO_LIVE_TITLE,
    head: GO_LIVE_BRANCH,
    base,
    body: [
      `In shadow mode, ${stats.right} of ${stats.judged} PRs Vouch said could merge (${pct}%) merged and stayed fine for ${SETTLE_DAYS} days. That clears the bar for going live (${GO_LIVE.minDecisions} decisions, ${Math.round(GO_LIVE.minAgreement * 100)}%).`,
      "",
      "Merging this makes the Vouch check fail on **needs-you** until a member approves the PR's latest commit. To let **auto** and **sample** PRs merge on their own, make the Vouch check required instead of required approvals, and turn on auto-merge.",
      "",
      renderStats(stats),
    ].join("\n"),
  });
  return { url: pr.html_url };
}

/** A short markdown summary, for the job summary and `vouch ledger`. */
export function renderStats(stats: LedgerStats): string {
  const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "—");
  const lines = [
    `**${stats.decisions} decision(s):** ${stats.byDecision.auto} auto · ${stats.byDecision.sample} sample · ${stats.byDecision["needs-you"]} needs-you`,
    `**Agreement:** ${stats.right} of ${stats.judged} settled "may merge" decisions were right (${pct(stats.right, stats.judged)}). Going live is suggested at ${GO_LIVE.minDecisions} decisions and ${Math.round(GO_LIVE.minAgreement * 100)}%: ${stats.readyForLive ? "**ready**" : "not yet"}.`,
    ...(stats.unscored
      ? [`${stats.unscored} settled PR(s) couldn't be scored: Vouch never decided the commit that merged (a cancelled or failed run, or a push after the last check).`]
      : []),
  ];
  const agents = Object.entries(stats.byAgent).sort((a, b) => b[1].judged - a[1].judged);
  if (agents.length) {
    lines.push("", "| Agent | Settled | Right |", "|---|---|---|", ...agents.map(([a, s]) => `| ${a} | ${s.judged} | ${pct(s.right, s.judged)} |`));
  }
  const setups = Object.entries(stats.byChecks).sort((a, b) => b[1].judged - a[1].judged);
  if (setups.length) {
    lines.push("", "| Checks | Settled | Right |", "|---|---|---|", ...setups.map(([k, s]) => `| ${k} | ${s.judged} | ${pct(s.right, s.judged)} |`));
  }
  return lines.join("\n");
}

/** `vouch ledger`: summarise the ledger from origin's vouch-ledger branch. No token, no model calls. */
export function localLedger(repo: LocalRepo): { events: LedgerEvent[]; skipped: number } | undefined {
  try {
    repo.run("fetch", "-q", "origin", `+refs/heads/${LEDGER_BRANCH}:refs/remotes/origin/${LEDGER_BRANCH}`);
  } catch {
    // offline, or no ledger yet: use whatever we have
  }
  let names: string[];
  try {
    names = repo.run("ls-tree", "--name-only", `origin/${LEDGER_BRANCH}`).split("\n").filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return undefined;
  }
  const events: LedgerEvent[] = [];
  let skipped = 0;
  for (const n of names) {
    const p = parseLedger(repo.show(`origin/${LEDGER_BRANCH}`, n));
    events.push(...p.events);
    skipped += p.skipped;
  }
  return { events, skipped };
}
