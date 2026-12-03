import { appendFileSync, readFileSync } from "node:fs";
import type { Backend, Effort } from "@vouchdev/core";
import { verify, type FailOn } from "./commands.ts";
import type { Ctx } from "./context.ts";

/** Hidden marker so re-runs update one comment instead of piling up new ones. */
export const COMMENT_MARKER = "<!-- vouch-proof-packet -->";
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
  let baseRef = env.GITHUB_BASE_REF || undefined;
  if (env.GITHUB_EVENT_PATH) {
    try {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as { pull_request?: { number: number; base?: { ref?: string } } };
      pr = event.pull_request?.number;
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

/** Create the Vouch comment on the PR, or update the one a previous run left. */
export async function upsertComment(
  env: Pick<ActionEnv, "apiUrl" | "repository" | "token">,
  pr: number,
  body: string,
  fetchImpl: typeof fetch = fetch,
  /** Only a comment by this login counts as Vouch's own; look-alikes from others are ignored. */
  author = "github-actions[bot]",
): Promise<"created" | "updated"> {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${env.token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
  const base = `${env.apiUrl}/repos/${env.repository}`;
  let existing: number | undefined;
  for (let page = 1; page <= 10 && existing === undefined; page++) {
    const res = await fetchImpl(`${base}/issues/${pr}/comments?per_page=100&page=${page}`, { headers });
    if (!res.ok) throw new Error(`Listing PR comments failed: ${res.status}`);
    const comments = (await res.json()) as { id: number; body?: string; user?: { login?: string } }[];
    existing = comments.find((c) => c.user?.login === author && c.body?.includes(COMMENT_MARKER))?.id;
    if (comments.length < 100) break;
  }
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

  let markdown: string;
  let code: number;
  try {
    const { exitCode } = await verify(ctx, {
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
      log(`Proof Packet comment ${await upsertComment(env, env.pr, commentBody(markdown), fetchImpl, env.inputs.commentAuthor)} on #${env.pr}`);
    } catch (e) {
      // Fork PRs get a read-only token: keep the check result, say why the comment is missing.
      log(`::warning title=Vouch::${(e as Error).message}`);
    }
  }
  return code;
}
