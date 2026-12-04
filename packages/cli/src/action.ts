import { appendFileSync, readFileSync } from "node:fs";
import type { Backend, Effort } from "@vouchdev/core";
import type { Outcome, PolicyMode } from "@vouchdev/spec";
import { verify, type FailOn } from "./commands.ts";
import type { Ctx } from "./context.ts";

/** Hidden marker so re-runs update one comment instead of piling up new ones. */
export const COMMENT_MARKER = "<!-- vouch-proof-packet -->";
/** Hidden record of the decision, so a review event can re-check approval without another model call. */
const OUTCOME_MARKER = /<!-- vouch-outcome (\{[^\n]*?\}) -->/;
/** GitHub rejects comments over 65,536 characters. */
const MAX_COMMENT = 65_000;

export interface ActionEnv {
  /** GITHUB_WORKSPACE: the checked-out repository. */
  workspace: string;
  /** GITHUB_REPOSITORY: owner/repo. */
  repository: string;
  /** Pull request number, from the event payload. */
  pr?: number;
  /** PR base branch, e.g. "main" (compared as origin/<base>). */
  baseRef?: string;
  /** The PR's head commit (not the merge commit Actions checks out). Approvals count only for this commit. */
  headSha?: string;
  /** GITHUB_EVENT_NAME: "pull_request", or "pull_request_review" to re-check approval only. */
  eventName?: string;
  token?: string;
  apiUrl: string;
  stepSummary?: string;
  inputs: {
    contract?: string;
    failOn: FailOn;
    suggestTests: boolean;
    requireContract: boolean;
    /** A contract that is new in the PR (not on the base branch) needs review: verdict at least attention. */
    newContractNeedsReview: boolean;
    model?: string;
    effort?: Effort;
    backend?: Backend;
    comment: boolean;
    /** Login whose comments the Action may update: its own (github-actions[bot] for the default token). */
    commentAuthor: string;
    /** JUnit XML files or folders from an earlier test step. */
    testResults?: string[];
    maxDiffKb?: number;
  };
}

/** Read the Action's environment (inputs arrive as INPUT_<NAME>). */
export function readActionEnv(env: NodeJS.ProcessEnv = process.env): ActionEnv {
  const input = (name: string) => env[`INPUT_${name.toUpperCase().replace(/ /g, "_")}`]?.trim() || undefined;
  let pr: number | undefined;
  let headSha: string | undefined;
  let baseRef = env.GITHUB_BASE_REF || undefined;
  if (env.GITHUB_EVENT_PATH) {
    try {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as {
        pull_request?: { number: number; base?: { ref?: string }; head?: { sha?: string } };
      };
      pr = event.pull_request?.number;
      headSha = event.pull_request?.head?.sha;
      baseRef ??= event.pull_request?.base?.ref;
    } catch {
      // not a PR event
    }
  }
  const failOn = (input("fail-on") ?? "fail") as FailOn;
  if (!["fail", "attention", "never"].includes(failOn)) throw new Error("fail-on must be fail, attention or never");
  return {
    workspace: env.GITHUB_WORKSPACE ?? process.cwd(),
    repository: env.GITHUB_REPOSITORY ?? "",
    ...(pr ? { pr } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(headSha ? { headSha } : {}),
    ...(env.GITHUB_EVENT_NAME ? { eventName: env.GITHUB_EVENT_NAME } : {}),
    ...(input("github-token") ? { token: input("github-token") } : {}),
    apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
    ...(env.GITHUB_STEP_SUMMARY ? { stepSummary: env.GITHUB_STEP_SUMMARY } : {}),
    inputs: {
      ...(input("contract") ? { contract: input("contract") } : {}),
      failOn,
      suggestTests: input("suggest-tests") === "true",
      requireContract: input("require-contract") === "true",
      newContractNeedsReview: input("new-contract") !== "allow",
      ...(input("model") ? { model: input("model") } : {}),
      ...(input("effort") ? { effort: input("effort") as Effort } : {}),
      ...(input("backend") ? { backend: input("backend") as Backend } : {}),
      comment: input("comment") !== "false",
      commentAuthor: input("comment-author") ?? "github-actions[bot]",
      ...(input("max-diff-kb") ? { maxDiffKb: Number(input("max-diff-kb")) } : {}),
      ...(input("test-results") ? { testResults: input("test-results")!.split(/[\n,]/).map((p) => p.trim()).filter(Boolean) } : {}),
    },
  };
}

export function commentBody(markdown: string): string {
  const body = `${COMMENT_MARKER}\n${markdown}`;
  return body.length <= MAX_COMMENT ? body : `${body.slice(0, MAX_COMMENT)}\n\n…(truncated; the full packet is in the job summary)`;
}

function ghHeaders(token: string | undefined) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

/** Vouch's own comment on the PR (by `author`, carrying the marker), if there is one. */
async function findComment(
  env: Pick<ActionEnv, "apiUrl" | "repository" | "token">,
  pr: number,
  fetchImpl: typeof fetch,
  author: string,
): Promise<{ id: number; body: string } | undefined> {
  const base = `${env.apiUrl}/repos/${env.repository}`;
  for (let page = 1; page <= 10; page++) {
    const res = await fetchImpl(`${base}/issues/${pr}/comments?per_page=100&page=${page}`, { headers: ghHeaders(env.token) });
    if (!res.ok) throw new Error(`Listing PR comments failed: ${res.status}`);
    const comments = (await res.json()) as { id: number; body?: string; user?: { login?: string } }[];
    const mine = comments.find((c) => c.user?.login === author && c.body?.includes(COMMENT_MARKER));
    if (mine) return { id: mine.id, body: mine.body ?? "" };
    if (comments.length < 100) break;
  }
  return undefined;
}

/**
 * Has a person with write access approved this exact commit? Only each reviewer's latest
 * decision counts, bots don't count (an agent can't approve its own work), and an approval
 * of an older commit doesn't carry over to new pushes.
 */
export async function approvedAt(
  env: Pick<ActionEnv, "apiUrl" | "repository" | "token">,
  pr: number,
  headSha: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  type Review = { state: string; commit_id?: string; author_association?: string; user?: { login?: string; type?: string } };
  const reviews: Review[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetchImpl(`${env.apiUrl}/repos/${env.repository}/pulls/${pr}/reviews?per_page=100&page=${page}`, { headers: ghHeaders(env.token) });
    if (!res.ok) throw new Error(`Listing PR reviews failed: ${res.status}`);
    const batch = (await res.json()) as Review[];
    reviews.push(...batch);
    if (batch.length < 100) break;
  }
  const latest = new Map<string, Review>();
  for (const r of reviews) {
    if (!r.user?.login || r.state === "COMMENTED" || r.state === "PENDING") continue;
    latest.set(r.user.login, r); // the API lists reviews oldest first
  }
  const ok = [...latest.values()].find(
    (r) =>
      r.state === "APPROVED" &&
      r.commit_id === headSha &&
      r.user?.type === "User" &&
      ["OWNER", "MEMBER", "COLLABORATOR"].includes(r.author_association ?? ""),
  );
  return ok?.user?.login;
}

/** Create the Vouch comment on the PR, or update the one a previous run left. */
export async function upsertComment(
  env: Pick<ActionEnv, "apiUrl" | "repository" | "token">,
  pr: number,
  body: string,
  fetchImpl: typeof fetch = fetch,
  /** Only a comment by this login counts as Vouch's own; look-alikes from others are ignored. */
  author = "github-actions[bot]",
): Promise<"created" | "updated"> {
  const headers = ghHeaders(env.token);
  const base = `${env.apiUrl}/repos/${env.repository}`;
  const existing = (await findComment(env, pr, fetchImpl, author))?.id;
  const res = await fetchImpl(existing ? `${base}/issues/comments/${existing}` : `${base}/issues/${pr}/comments`, {
    method: existing ? "PATCH" : "POST",
    headers,
    body: JSON.stringify({ body }),
  });
  if (!res.ok) throw new Error(`Posting the Proof Packet comment failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return existing ? "updated" : "created";
}

/**
 * The Action: verify the PR against its contract, post the Proof Packet as a PR comment
 * and job summary, and return the exit code for the check. Returns 0 when there is no
 * contract unless `require-contract` is set, so adopting Vouch doesn't block other PRs.
 */
export async function runAction(env: ActionEnv, makeCtx: (llm: Ctx["llm"]) => Ctx, fetchImpl: typeof fetch = fetch): Promise<number> {
  const out: string[] = [];
  const ctx = makeCtx({
    ...(env.inputs.model ? { model: env.inputs.model } : {}),
    ...(env.inputs.effort ? { effort: env.inputs.effort } : {}),
    ...(env.inputs.backend ? { backend: env.inputs.backend } : {}),
  });
  ctx.cwd = env.workspace;
  const log = ctx.log;
  ctx.out = (t) => out.push(t);

  if (env.eventName === "pull_request_review") return recheckApproval(env, fetchImpl, log);

  let markdown: string;
  let code: number;
  let record: OutcomeRecord | undefined;
  try {
    const { packet, exitCode } = await verify(ctx, {
      ...(env.inputs.contract ? { contract: env.inputs.contract } : {}),
      ...(env.baseRef ? { base: `origin/${env.baseRef}` } : {}),
      testContextKb: 24,
      json: false,
      failOn: env.inputs.failOn,
      suggestTests: env.inputs.suggestTests,
      newContractNeedsReview: env.inputs.newContractNeedsReview,
      ...(env.inputs.testResults ? { testResults: env.inputs.testResults } : {}),
      ...(env.inputs.maxDiffKb ? { maxDiffKb: env.inputs.maxDiffKb } : {}),
    });
    markdown = out.join("\n");
    code = exitCode;
    const o = packet.outcome;
    if (o && env.headSha) record = { decision: o.decision, mode: o.mode, headSha: env.headSha };
    if (o?.mode === "live") {
      // Live: the merge policy decides the check (fail-on doesn't apply). A person's approval of
      // this commit clears "needs you"; without one the check stays red.
      code = 0;
      if (o.decision === "needs-you") {
        const who = env.pr && env.headSha && env.token ? await approvedAt(env, env.pr, env.headSha, fetchImpl).catch(() => undefined) : undefined;
        if (who) log(`Needs a person, and ${who} approved this commit.`);
        else {
          log(`::error title=Vouch::Needs a person: ${o.reasons[0] ?? ""}. Approve the PR to clear this check.`);
          code = 1;
        }
      }
    }
  } catch (e) {
    const msg = (e as Error).message;
    // Only a repository with no contracts at all passes quietly (so adopting Vouch doesn't block
    // unrelated PRs). An ambiguous or missing *named* contract fails: otherwise renaming the branch
    // or adding a second contract would skip the gate.
    const noContract = /No contracts in/.test(msg);
    if (noContract && !env.inputs.requireContract) {
      log(`::notice title=Vouch::${msg.split("\n")[0]}`);
      markdown = `### Vouch: no Intent Contract for this PR\n\n${msg}\n\nAdd one with \`vouch new\` (it goes in \`.vouch/intents/\`), or name it with the action's \`contract\` input.`;
      code = 0;
    } else {
      log(`::error title=Vouch::${msg.split("\n")[0]}`);
      const hint = /Several contracts|No contract "/.test(msg)
        ? "\n\nName the contract with the action's `contract` input, or put its id (or issue number) in the branch name."
        : "";
      markdown = `### Vouch could not verify this PR\n\n\`\`\`\n${msg}\n\`\`\`${hint}`;
      code = 2;
    }
  }

  if (env.stepSummary) appendFileSync(env.stepSummary, `${markdown}\n`);
  if (env.inputs.comment && env.pr && env.token) {
    try {
      // The record goes first, so truncation can't drop it, and look-alikes in the packet text
      // (the summary is model-written, from the PR's own diff) are defused so they can't shadow it.
      const safe = markdown.replace(/<!--\s*vouch-outcome/gi, "&lt;!-- vouch-outcome");
      const body = record ? `<!-- vouch-outcome ${JSON.stringify(record)} -->\n${safe}` : safe;
      log(`Proof Packet comment ${await upsertComment(env, env.pr, commentBody(body), fetchImpl, env.inputs.commentAuthor)} on #${env.pr}`);
    } catch (e) {
      // Fork PRs get a read-only token: keep the check result, say why the comment is missing.
      log(`::warning title=Vouch::${(e as Error).message}`);
    }
  }
  return code;
}

interface OutcomeRecord {
  decision: Outcome;
  mode: PolicyMode;
  headSha: string;
}

/**
 * On a review event: no model call. Read the decision Vouch recorded for this commit and turn
 * the check green if it needs a person and one has now approved. With no record for this
 * commit the check stays red: the pull_request run will verify it.
 */
async function recheckApproval(env: ActionEnv, fetchImpl: typeof fetch, log: (t: string) => void): Promise<number> {
  if (!env.pr || !env.headSha || !env.token) {
    log("::error title=Vouch::A review event needs the PR number, head commit and a token");
    return 2;
  }
  const comment = await findComment(env, env.pr, fetchImpl, env.inputs.commentAuthor);
  const json = comment && OUTCOME_MARKER.exec(comment.body)?.[1];
  let record: OutcomeRecord | undefined;
  try {
    record = json ? (JSON.parse(json) as OutcomeRecord) : undefined;
  } catch {
    record = undefined;
  }
  if (!record || record.headSha !== env.headSha) {
    log("::error title=Vouch::No Proof Packet for this commit yet; the pull_request run decides it.");
    return 1;
  }
  if (record.mode !== "live" || record.decision !== "needs-you") {
    log(`Vouch decided ${record.decision} (${record.mode}) for this commit; nothing to re-check.`);
    return 0;
  }
  const who = await approvedAt(env, env.pr, env.headSha, fetchImpl);
  if (who) {
    log(`Needs a person, and ${who} approved this commit.`);
    return 0;
  }
  log("::error title=Vouch::Still needs a person to approve this commit.");
  return 1;
}
