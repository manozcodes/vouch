import { appendFileSync, readFileSync } from "node:fs";
import type { Backend, Effort } from "@vouchdev/core";
import { DecisionEvent, detectAgent, LEDGER_BRANCH, LEDGER_VERSION, type Outcome, type PolicyMode } from "@vouchdev/spec";
import { verify, type FailOn } from "./commands.ts";
import { GitHubApi } from "./github.ts";
import { appendEvents, GO_LIVE_BRANCH, renderStats, updateLedger } from "./ledger.ts";
import { laneSignals, openPrs } from "./lanes.ts";
import { pickContract } from "./commands.ts";
import { LocalRepo } from "./repo.ts";
import { trustedConfig } from "./trusted.ts";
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
  /** Who opened the PR and from which branch: evidence of which agent wrote it. */
  prAuthor?: { login?: string; type?: string };
  headRef?: string;
  /** The repository's default branch (the ledger-update task proposes going live against it). */
  defaultBranch?: string;
  /** GITHUB_OUTPUT: where step outputs go. */
  outputFile?: string;
  token?: string;
  apiUrl: string;
  stepSummary?: string;
  inputs: {
    /** verify (default), ledger-append (needs `decision`), or ledger-update (scheduled). */
    task: "verify" | "ledger-append" | "ledger-update";
    /** For ledger-append: the decision JSON the verify job output. */
    decision?: string;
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
    /** Run the contract's named checks and deliberate bugs (runs the repository's code). */
    runChecks: boolean;
  };
}

/** Read the Action's environment (inputs arrive as INPUT_<NAME>). */
export function readActionEnv(env: NodeJS.ProcessEnv = process.env): ActionEnv {
  // action.yml passes INPUT_FAIL_ON (bash drops variable names with a hyphen); GitHub's own
  // convention for JavaScript actions is INPUT_FAIL-ON. Accept both.
  const input = (name: string) => {
    const key = `INPUT_${name.toUpperCase().replace(/ /g, "_")}`;
    return (env[key.replace(/-/g, "_")] ?? env[key])?.trim() || undefined;
  };
  let pr: number | undefined;
  let headSha: string | undefined;
  let headRef: string | undefined;
  let prAuthor: { login?: string; type?: string } | undefined;
  let defaultBranch: string | undefined;
  let baseRef = env.GITHUB_BASE_REF || undefined;
  if (env.GITHUB_EVENT_PATH) {
    try {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as {
        pull_request?: { number: number; base?: { ref?: string }; head?: { sha?: string; ref?: string }; user?: { login?: string; type?: string } };
        repository?: { default_branch?: string };
      };
      pr = event.pull_request?.number;
      headSha = event.pull_request?.head?.sha;
      headRef = event.pull_request?.head?.ref;
      prAuthor = event.pull_request?.user;
      defaultBranch = event.repository?.default_branch;
      baseRef ??= event.pull_request?.base?.ref;
    } catch {
      // not a PR event
    }
  }
  const failOn = (input("fail-on") ?? "fail") as FailOn;
  const task = (input("task") ?? "verify") as ActionEnv["inputs"]["task"];
  if (!["verify", "ledger-append", "ledger-update"].includes(task)) throw new Error("task must be verify, ledger-append or ledger-update");
  if (!["fail", "attention", "never"].includes(failOn)) throw new Error("fail-on must be fail, attention or never");
  return {
    workspace: env.GITHUB_WORKSPACE ?? process.cwd(),
    repository: env.GITHUB_REPOSITORY ?? "",
    ...(pr ? { pr } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(headSha ? { headSha } : {}),
    ...(env.GITHUB_EVENT_NAME ? { eventName: env.GITHUB_EVENT_NAME } : {}),
    ...(headRef ? { headRef } : {}),
    ...(prAuthor ? { prAuthor: { ...(prAuthor.login ? { login: prAuthor.login } : {}), ...(prAuthor.type ? { type: prAuthor.type } : {}) } } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(env.GITHUB_OUTPUT ? { outputFile: env.GITHUB_OUTPUT } : {}),
    ...(input("github-token") ? { token: input("github-token") } : {}),
    apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
    ...(env.GITHUB_STEP_SUMMARY ? { stepSummary: env.GITHUB_STEP_SUMMARY } : {}),
    inputs: {
      task,
      ...(input("decision") ? { decision: input("decision") } : {}),
      ...(input("contract") ? { contract: input("contract") } : {}),
      failOn,
      suggestTests: input("suggest-tests") === "true",
      requireContract: input("require-contract") === "true",
      newContractNeedsReview: input("new-contract") !== "allow",
      ...(input("model") ? { model: input("model") } : {}),
      ...(input("effort") ? { effort: input("effort") as Effort } : {}),
      ...(input("backend") ? { backend: input("backend") as Backend } : {}),
      comment: input("comment") !== "false",
      runChecks: input("run-checks") === "true",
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

  if (env.inputs.task === "ledger-append") return ledgerAppend(env, fetchImpl, log);
  if (env.inputs.task === "ledger-update") return ledgerUpdate(env, fetchImpl, log);
  if (env.eventName === "pull_request_review") return recheckApproval(env, fetchImpl, log);

  let markdown: string;
  let code: number;
  let record: OutcomeRecord | undefined;
  const lanes = await laneCheck(env, fetchImpl, log);
  try {
    const { packet, exitCode, usage, mergeBase } = await verify(ctx, {
      ...(lanes.length ? { signals: lanes } : {}),
      ...(env.inputs.contract ? { contract: env.inputs.contract } : {}),
      ...(env.baseRef ? { base: `origin/${env.baseRef}` } : {}),
      ...(env.headRef ? { branch: env.headRef } : {}),
      run: env.inputs.runChecks,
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
    if (o && env.headSha && env.pr && env.outputFile) {
      // The ledger is written by a separate job that has write access and never runs PR code.
      const event: DecisionEvent = {
        ledger: LEDGER_VERSION,
        type: "decision",
        at: packet.generatedAt,
        pr: env.pr,
        headSha: env.headSha,
        contract: packet.contractId,
        decision: o.decision,
        mode: o.mode,
        verdict: packet.verdict,
        risk: packet.risk.tier,
        agent: detectAgent({
          commitMessages: commitMessages(env.workspace, mergeBase, env.headSha),
          ...(env.prAuthor ? { author: env.prAuthor } : {}),
          ...(env.headRef ? { headRef: env.headRef } : {}),
        }),
        usage: { ...usage, model: packet.verifier.model },
        ...(packet.checks
          ? {
              checks: {
                depth: packet.checks.depth,
                roles: packet.checks.roles,
                ...(packet.reviews?.find((r) => r.role === "side-effects")?.votes ? { seats: packet.reviews.find((r) => r.role === "side-effects")!.votes!.length } : {}),
              },
            }
          : {}),
      };
      const checked = DecisionEvent.safeParse(event);
      if (checked.success) appendFileSync(env.outputFile, `decision=${JSON.stringify(checked.data)}\n`);
      else log(`::warning title=Vouch ledger::not recording this decision: ${checked.error.issues[0]?.message ?? "invalid"}`);
    }
    if (o?.mode === "shadow") {
      // Shadow: the check is neutral. The packet says what Vouch would decide; nothing fails
      // until the team goes live, so trying Vouch never blocks a PR.
      if (code !== 0) log(`::notice title=Vouch::Shadow mode: the verdict is ${packet.verdict} and Vouch would say ${o.decision}, but the check isn't enforced yet.`);
      code = 0;
    }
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
    // A repository with no contracts at all passes quietly, so adopting Vouch doesn't block
    // unrelated PRs. A PR that names no contract in a repository that has several (a docs fix,
    // a typo) follows the merge policy: in shadow mode it passes with a note; in live mode it
    // needs a person, so renaming a branch can never skip review. A contract named in the
    // `contract` input that doesn't exist is a setup mistake and fails.
    const noContract = /No contracts in/.test(msg);
    const unnamed = /Several contracts/.test(msg) && !env.inputs.contract;
    if (unnamed && !env.inputs.requireContract) {
      const mode = policyModeOf(env);
      const ids = msg.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
      const how = `To check this PR against one, put its id (or issue number) in the branch name, or name it with the action's \`contract\` input. Contracts here:\n${ids.map((l) => `- ${l}`).join("\n")}`;
      if (mode === "shadow") {
        log("::notice title=Vouch::No Intent Contract named for this PR; shadow mode, so nothing is blocked.");
        markdown = `### Vouch: no Intent Contract for this PR\n\nNothing is blocked (shadow mode). A small change such as a docs or typo fix needs nothing more.\n\n${how}`;
        code = 0;
      } else {
        // Live: treat it like any other change that needs a person.
        if (env.headSha) record = { decision: "needs-you", mode: "live", headSha: env.headSha };
        const who = env.pr && env.headSha && env.token ? await approvedAt(env, env.pr, env.headSha, fetchImpl).catch(() => undefined) : undefined;
        markdown = `### 🔴 Needs you: no Intent Contract for this PR\n\nThe merge policy is live, so a change Vouch can't check against a contract needs a person's approval.${who ? ` ${who} approved this commit.` : ""}\n\n${how}`;
        if (who) {
          log(`No contract named, and ${who} approved this commit.`);
          code = 0;
        } else {
          log("::error title=Vouch::No Intent Contract named for this PR. Approve the PR to clear this check, or name a contract.");
          code = 1;
        }
      }
    } else if (noContract && !env.inputs.requireContract) {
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
  if (env.inputs.comment && env.pr && !env.token) log('::warning title=Vouch::No github-token reached Vouch, so the Proof Packet is only in the job summary');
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

/** Messages of the PR's own commits (merge-base..head), for agent detection. Empty if git can't say. */
function commitMessages(workspace: string, mergeBase: string, headSha: string): string[] {
  try {
    return new LocalRepo(workspace)
      .run("log", "--format=%B%x1e", "-n", "200", `${mergeBase}..${headSha}`)
      .split("\x1e")
      .map((m) => m.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function api(env: ActionEnv, fetchImpl: typeof fetch): GitHubApi {
  if (!env.token) throw new Error("The ledger needs a github-token with contents: write");
  return new GitHubApi(env.apiUrl, env.repository, env.token, fetchImpl, [LEDGER_BRANCH, GO_LIVE_BRANCH]);
}

/** ledger-append: write the decision the verify job made. Runs no PR code, so it can hold write access. */
async function ledgerAppend(env: ActionEnv, fetchImpl: typeof fetch, log: (t: string) => void): Promise<number> {
  if (!env.inputs.decision) {
    log("Vouch: no decision to record (the verify job made none for this run).");
    return 0;
  }
  try {
    const event = DecisionEvent.parse(JSON.parse(env.inputs.decision));
    await appendEvents(api(env, fetchImpl), [event]);
    log(`Recorded the ${event.decision} decision for #${event.pr} @ ${event.headSha.slice(0, 8)} in the ledger.`);
    return 0;
  } catch (e) {
    // The ledger is a record, not the gate: never fail the PR over it.
    log(`::warning title=Vouch ledger::${(e as Error).message.split("\n")[0]}`);
    return 0;
  }
}

/** ledger-update (scheduled): record outcomes for settled PRs, and propose going live when earned. */
async function ledgerUpdate(env: ActionEnv, fetchImpl: typeof fetch, log: (t: string) => void): Promise<number> {
  try {
    const report = await updateLedger(api(env, fetchImpl), { defaultBranch: env.defaultBranch ?? env.baseRef ?? "main" });
    const lines = [
      "### Vouch ledger",
      "",
      `Recorded ${report.settled.length} outcome(s)${report.settled.length ? `: ${report.settled.map((o) => `#${o.pr} ${o.result}`).join(", ")}` : ""}.`,
      "",
      renderStats(report.stats),
      ...(report.goLivePr ? ["", `Shadow mode has earned it: opened ${report.goLivePr} to switch the policy to live.`] : []),
      ...(report.goLiveSkipped ? ["", `Ready to go live, but no PR opened: ${report.goLiveSkipped}.`] : []),
    ];
    for (const l of lines) log(l);
    if (env.stepSummary) appendFileSync(env.stepSummary, `${lines.join("\n")}\n`);
    return 0;
  } catch (e) {
    log(`::error title=Vouch ledger::${(e as Error).message.split("\n")[0]}`);
    return 2;
  }
}

/**
 * Lane checks against the repository's other open PRs (see lanes.ts). Best effort: a failure
 * here only costs the warnings, never the verification.
 */
async function laneCheck(env: ActionEnv, fetchImpl: typeof fetch, log: (t: string) => void): Promise<string[]> {
  if (!env.pr || !env.token) return [];
  try {
    const gh = new GitHubApi(env.apiUrl, env.repository, env.token, fetchImpl);
    const mine = (await gh.list<{ filename: string }>(`/pulls/${env.pr}/files`, 3)).map((f) => f.filename);
    let contractId: string | undefined;
    try {
      contractId = pickContract(new LocalRepo(env.workspace), env.inputs.contract, env.headRef).contract.id;
    } catch {
      contractId = undefined; // no single contract: verify reports that itself
    }
    const signals = laneSignals({ pr: env.pr, files: mine, ...(contractId ? { contractId } : {}), others: await openPrs(gh) });
    if (signals.length) log(`  lanes: ${signals.length} overlap(s) with other open PRs`);
    return signals;
  } catch (e) {
    log(`::warning title=Vouch lanes::couldn't compare with other open PRs: ${(e as Error).message.split("\n")[0]}`);
    return [];
  }
}

/** The merge policy's mode on the target branch. A policy that can't be read counts as live: be strict. */
function policyModeOf(env: ActionEnv): PolicyMode {
  try {
    return trustedConfig(new LocalRepo(env.workspace), env.baseRef ? `origin/${env.baseRef}` : undefined).policy().policy.mode;
  } catch {
    return "live";
  }
}
