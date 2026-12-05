import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  draftContract,
  analyzeImpact,
  mutantsFor,
  changedManifests,
  reusableReviews,
  findExistingTests,
  interviewQuestions,
  parseJUnit,
  summarizeTestRuns,
  type TestRunSummary,
  lineDiff,
  refineContractText,
  renderPacketMarkdown,
  suggestMissingTests,
  resolveBackend,
  verifyChange,
  withClarifications,
} from "@vouchdev/core";
import {
  ContractParseError,
  isSafeContractId,
  parseContract,
  type MergePolicy,
  reviewersFor,
  serializeContract,
  unmatchedScopeGlobs,
  overlappingLanes,
  type IntentContract,
  type ProofPacket,
} from "@vouchdev/spec";
import { costLine, estimateUsd, withProgress, type Ctx } from "./context.ts";
import { cacheDraft, cachedPacket, readGuidance, recordWrittenTests } from "./learn.ts";
import { pruneRuns, Run } from "./runs.ts";
import { trustedConfig } from "./trusted.ts";
import { fetchIssue, slugify, type Request } from "./issue.ts";
import { INTENTS_DIR, LocalRepo, VOUCH_DIR } from "./repo.ts";
import { closest } from "./typos.ts";
import { runCommand, runMutation, type CommandResult, type MutationResult } from "./run-checks.ts";

const VOUCH_README = `# .vouch

Intent Contracts for this repository, one per piece of work, in \`intents/\`.

A contract says what must be true when the work is done: the intent, acceptance
criteria, where the change may land, and how risky it is. Any agent can do the work;
Vouch's independent verifier then checks the change against the contract.

- \`vouch new --issue 142\` drafts a contract from an issue, asking a few questions first
- \`vouch verify\` checks your branch against its contract and prints a Proof Packet
- \`vouch check\` validates every contract file (free, no model calls)
- \`vouch feedback R2 dismiss "why"\` tells Vouch a finding was wrong (or \`confirm\` it was right)
- \`vouch learn\` refreshes \`profile.md\` and proposes team conventions in \`learned.md\` from that feedback

Vouch learns per repository and only from evidence: \`signals.jsonl\` records feedback, edits to
drafted contracts, reverts, and which drafted tests were kept. Conventions take effect only once
a person approves them. \`packs/\` holds custom ecosystem packs for languages Vouch doesn't know.
`;

/** The merge policy `vouch init` starts a repository with: shadow mode, built-in rules on. */
export const POLICY_TEMPLATE = `# Vouch merge policy. Read from the target branch, so a PR can't loosen the rules that judge it.
# Each verified PR gets one outcome:
#   auto       proven, low risk, CI test results given, no rule below fires: may merge on its own
#   sample     may merge; a person looks at a sample afterwards
#   needs-you  a person approves before it merges
#
# Built-in rules that always need a person: migrations, auth, payments, secrets, ci,
# dependencies, vouch-config, removed-exports, blast-radius.
policy: 1

# shadow: the PR comment says what Vouch would decide; the check always passes.
# live:   the Vouch check fails on "needs-you" until a member approves the PR's latest commit.
#         Make the check required (instead of required approvals) and turn on auto-merge.
mode: shadow

# How much checking each change gets. Every change gets the verifier; these specialist reviewers
# (security, side-effects, test-strength) run on top, chosen by the contract's risk. A diff over
# largeDiffKb is checked as high risk.
verification:
  low: []
  medium: []
  high: [security, side-effects, test-strength]
  largeDiffKb: 100
  # The side-effects risk call is made by independent seats; the strictest call wins.
  council:
    seats: 3
    models: []     # cycled across seats; empty = the default model for each

# Commands Vouch can run as proof with \`vouch verify --run\` (read from the target branch, so a
# PR can't change what runs). A contract lists the ones that apply: \`checks: [test, smoke]\`.
# checks:
#   test:
#     run: npm test
#     timeoutSec: 300
#   smoke:
#     run: ./scripts/smoke.sh

# Deliberate bugs: with --run, Vouch makes small bugs in the changed lines, one at a time, and runs
# the \`test\` check against each. A bug the tests don't catch means they don't really prove that code.
mutation:
  # test: test        # a name from checks; leave unset to skip
  maxMutants: 20
  timeBudgetSec: 300

# Cost guard for one run. Over maxTokens (estimated before any model call), only a cheap triage
# check runs with triageModel, and the change needs a person: it isn't fully verified.
budget:
  maxTokens: 300000
  triageModel: claude-haiku-5-5

# \`vouch run <contract>\`: hands the contract to your coding agent's CLI in its own git worktree,
# verifies the result (with --run), and sends the findings back for up to maxFixRounds fixes. It stops
# at the merge decision: it never commits, pushes or merges. Read from the target branch, like the rest.
run:
  agent: claude-code   # claude-code | codex | command
  # command: ./scripts/agent.sh   # for agent: command; the prompt is on stdin and in $VOUCH_PROMPT_FILE
  timeoutSec: 1800     # per agent call
  maxFixRounds: 3

needsPerson:
  paths: []        # extra globs, e.g. ["src/pricing/**"]
  blastRadius: 10  # changed code used by more than this many other files needs a person

# Turning a built-in rule off is shown in every Proof Packet, with your reason.
override: []
#  - rule: dependencies
#    reason: Renovate PRs run the full test suite and are reverted automatically on failure
`;

/** The workflow `vouch init --action` adds: verify every PR and post the Proof Packet. */
export const ACTION_WORKFLOW = `# Added by \`vouch init --action\`. Needs an ANTHROPIC_API_KEY repository secret
# (Settings → Secrets and variables → Actions).
name: Vouch

on:
  pull_request:
  # In live policy mode an approval clears "needs you". This run makes no model call.
  pull_request_review:
    types: [submitted, dismissed]
  # Daily: record how merged PRs turned out, and propose going live when shadow mode has earned it.
  schedule:
    - cron: "17 6 * * *"
  workflow_dispatch:

# One run per PR and event: a new push cancels the run for the previous commit (saves API credits).
concurrency:
  group: vouch-\${{ github.event_name }}-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  vouch:
    if: github.event_name == 'pull_request' || github.event_name == 'pull_request_review'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write # to post the Proof Packet comment
    outputs:
      decision: \${{ steps.vouch.outputs.decision }}
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # Vouch compares the PR with the merge-base of its target branch
      - id: vouch
        uses: manozcodes/vouch@main
        with:
          anthropic-api-key: \${{ secrets.ANTHROPIC_API_KEY }}
          # Or, in a repository you own, your Claude plan (token from \`claude setup-token\`):
          # claude-code-oauth-token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          # The merge policy (.vouch/policy.yml) decides this check: shadow mode never fails
          # it, live mode fails "needs-you" until a member approves.

  # Records the decision on the vouch-ledger branch. Write access lives in this job, which
  # never checks out or runs the PR's code, and Vouch itself only writes to vouch-ledger and
  # vouch/go-live. GitHub can't limit the token to those branches, so also protect your default
  # branch (Settings → Rules) so nothing pushes to it without a PR.
  ledger:
    needs: vouch
    # always(): in live mode a "needs you" decision fails the vouch job on purpose, and that
    # decision still belongs in the ledger. A cancelled or crashed run has no decision output,
    # so this job is skipped then.
    if: always() && needs.vouch.outputs.decision != ''
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: manozcodes/vouch@main
        with:
          task: ledger-append
          decision: \${{ needs.vouch.outputs.decision }}

  ledger-update:
    if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'
    runs-on: ubuntu-latest
    permissions:
      contents: write # outcomes on vouch-ledger, and the go-live branch
      pull-requests: write # to propose going live
    steps:
      - uses: manozcodes/vouch@main
        with:
          task: ledger-update
`;

/** `vouch init`: create .vouch/ (and, with --action, a GitHub workflow). Idempotent; never overwrites. */
export function init(ctx: Ctx, opts: { action?: boolean } = {}): void {
  const repo = new LocalRepo(ctx.cwd);
  const created: string[] = [];
  if (!existsSync(repo.path(INTENTS_DIR))) created.push(`${INTENTS_DIR}/`);
  mkdirSync(repo.path(INTENTS_DIR), { recursive: true });
  const readme = repo.path(VOUCH_DIR, "README.md");
  if (!existsSync(readme)) {
    writeFileSync(readme, VOUCH_README);
    created.push(`${VOUCH_DIR}/README.md`);
  }
  const policy = repo.path(VOUCH_DIR, "policy.yml");
  if (!existsSync(policy)) {
    writeFileSync(policy, POLICY_TEMPLATE);
    created.push(`${VOUCH_DIR}/policy.yml`);
  }
  const ignore = repo.path(VOUCH_DIR, ".gitignore");
  if (!existsSync(ignore)) {
    writeFileSync(ignore, ".cache/\n");
    created.push(`${VOUCH_DIR}/.gitignore`);
  }
  if (opts.action) {
    const wf = repo.path(".github", "workflows", "vouch.yml");
    if (existsSync(wf)) ctx.log(".github/workflows/vouch.yml already exists; left it alone.");
    else {
      mkdirSync(dirname(wf), { recursive: true });
      writeFileSync(wf, ACTION_WORKFLOW);
      created.push(".github/workflows/vouch.yml");
    }
  }
  ctx.log(created.length ? `Created: ${created.join(", ")}` : "Vouch is already set up here.");
  ctx.log(
    [
      "",
      "Next:",
      '  1. vouch new --title "what should change"   draft an Intent Contract (or --issue 42)',
      "  2. do the work (you or any agent), then:",
      "     vouch verify                               check the change against its contract",
      "  3. git add .vouch && git commit              share contracts and what Vouch learns",
      ...(opts.action ? ["", "For the workflow: add an ANTHROPIC_API_KEY secret in the repo's Settings → Secrets and variables → Actions."] : ["", "Optional: vouch init --action   adds a GitHub workflow that checks every PR."]),
      "Problems? vouch doctor",
    ].join("\n"),
  );
}

export interface NewOptions {
  issue?: string;
  title?: string;
  body?: string;
  id?: string;
  interview: boolean;
  dryRun: boolean;
  force: boolean;
}

/** `vouch new`: request → (interview) → drafted Intent Contract file. Returns the written path, if any. */
export async function newIntent(ctx: Ctx, opts: NewOptions): Promise<{ contract: IntentContract; path?: string }> {
  // The id becomes a file name: reject traversal before any model call or write.
  if (opts.id !== undefined && !isSafeContractId(opts.id)) {
    throw new Error(`"${opts.id}" isn't a valid contract id: use letters, digits, '.', '_' or '-' (no '/' or '..')`);
  }
  const repo = new LocalRepo(ctx.cwd);
  const request = await readRequest(ctx, opts);
  const slug = repo.slug();
  const layout = repo.layout();
  let usage = { inputTokens: 0, outputTokens: 0 };
  let model = "";
  const add = (u: { inputTokens: number; outputTokens: number }) => {
    usage = { inputTokens: usage.inputTokens + u.inputTokens, outputTokens: usage.outputTokens + u.outputTokens };
  };

  let body = request.body;
  if (opts.interview && ctx.ask) {
    const iv = await withProgress(ctx, "Reading the request", () => interviewQuestions({ repo: slug, request, repoLayout: layout, guidance: readGuidance(repo, "contracts") }, ctx.llm));
    add(iv.usage);
    if (iv.questions.length) {
      ctx.log(`\n${iv.questions.length} question(s). Press enter to accept the suggested answer.\n`);
      const qa: { question: string; answer: string }[] = [];
      for (const [i, q] of iv.questions.entries()) {
        const answer = await ctx.ask(`${i + 1}. ${q.question}\n   (${q.why})`, q.suggestedAnswer);
        qa.push({ question: q.question, answer });
      }
      body = withClarifications(body, qa);
    } else {
      ctx.log("The request is clear; no questions.");
    }
  }

  const id = opts.id ?? (request.number ? `${request.number}-${slugify(request.title, 4)}` : slugify(request.title));
  const drafted = await withProgress(ctx, "Drafting the contract", () =>
    draftContract(
      {
        id,
        repo: slug,
        request: { title: request.title, body },
        repoLayout: layout,
        guidance: readGuidance(repo, "contracts"),
        ...(request.number ? { source: { kind: "github-issue" as const, ref: `${slug}#${request.number}` } } : {}),
      },
      ctx.llm,
    ),
  );
  add(drafted.usage);
  model = drafted.model;
  const text = serializeContract(drafted.contract);
  ctx.log(costLine(usage, model, resolveBackend(ctx.llm)));

  if (opts.dryRun) {
    ctx.out(text);
    return { contract: drafted.contract };
  }
  const path = repo.path(INTENTS_DIR, `${id}.md`);
  if (existsSync(path) && !opts.force) {
    throw new Error(`${INTENTS_DIR}/${id}.md already exists; pass --force to overwrite or --id to pick another name`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  cacheDraft(repo, id, text); // `vouch learn` later compares it with the committed contract
  ctx.out(text);
  ctx.log(`\nWrote ${INTENTS_DIR}/${id}.md. Review it, edit anything that's wrong, and commit it with the work.`);
  return { contract: drafted.contract, path };
}

async function readRequest(ctx: Ctx, opts: NewOptions): Promise<Request> {
  if (opts.issue) return fetchIssue(opts.issue, ctx.cwd);
  if (opts.title) return { title: opts.title, body: opts.body ?? "" };
  if (!ctx.ask) throw new Error("Pass --issue <number> or --title \"...\" (no terminal to ask in)");
  let title = "";
  for (let attempt = 0; attempt < 3 && !title; attempt++) {
    title = (
      await ctx.ask(
        attempt === 0
          ? 'What should change? One line, e.g. "Let support agents refund single items"'
          : "A short description of the change is needed to draft a contract. What should change?",
        "",
      )
    ).trim();
  }
  if (!title) throw new Error('No description given. Run vouch new again, or pass --title "..." or --issue <number>');
  // Details can run over several lines: keep reading until an empty line (at most 30 lines).
  const lines: string[] = [];
  let line = await ctx.ask("Any detail: why, constraints, examples? Press Enter on an empty line to finish (or to skip)", "");
  while (line.trim() && lines.length < 30) {
    lines.push(line);
    line = await ctx.ask("  (more, or Enter to finish)", "");
  }
  return { title, body: lines.join("\n") };
}

export type FailOn = "attention" | "fail" | "never";

export interface VerifyOptions {
  contract?: string;
  base?: string;
  testContextKb: number;
  json: boolean;
  out?: string;
  failOn: FailOn;
  /** Draft tests for unproven or weak criteria (one extra model call, only when there are gaps). */
  suggestTests?: boolean;
  /** Also write the drafted tests as new files (implies suggestTests). Never overwrites. */
  writeTests?: boolean;
  /** A contract that is new in the change raises the verdict to attention (the Action's default). */
  newContractNeedsReview?: boolean;
  /** JUnit XML file(s) or folder(s) from the CI run of this change. */
  testResults?: string[];
  /** Refuse diffs larger than this (KB) before any model call. Default 300. */
  maxDiffKb?: number;
  /**
   * Run the contract's named checks from policy.yml, and the tests against deliberate bugs in
   * the changed lines (mutation in policy.yml). Runs repository code: only where you trust it.
   */
  run?: boolean;
  /**
   * Re-run the verifier and only the specialists that found something blocking last time; carry
   * the clean ones over. For an agent's fix loop. The packet can't earn auto; CI runs in full.
   */
  recheck?: boolean;
  /**
   * The branch name to match contracts against. CI checks out a detached merge commit, where git
   * can't tell the branch, so the Action passes the PR's head branch here.
   */
  branch?: string;
  /** Extra facts for the verifier and the packet (e.g. lane checks against other open PRs). */
  signals?: string[];
  /**
   * The run record to write steps and the packet into (a Stop hook session, a `vouch run`
   * pipeline). Without one, verify starts its own record in .vouch/runs/.
   */
  record?: Run;
}

/** Read JUnit XML from files or folders (searched recursively for *.xml). */
export function loadTestResults(cwd: string, paths: string[]): TestRunSummary {
  const files: string[] = [];
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) for (const f of readdirSync(p)) walk(join(p, f));
    else if (p.endsWith(".xml")) files.push(p);
  };
  for (const p of paths) {
    const abs = resolve(cwd, p);
    if (!existsSync(abs)) throw new Error(`Test results not found: ${p}`);
    walk(abs);
  }
  if (!files.length) throw new Error(`No JUnit XML (*.xml) found in ${paths.join(", ")}`);
  return summarizeTestRuns(files.flatMap((f) => parseJUnit(readFileSync(f, "utf8"))));
}

/** `vouch verify`: check the branch's change against its contract. Returns the packet and the exit code. */
export async function verify(
  ctx: Ctx,
  opts: VerifyOptions,
): Promise<{ packet: ProofPacket; exitCode: number; usage: { inputTokens: number; outputTokens: number }; mergeBase: string }> {
  const repo = new LocalRepo(ctx.cwd);
  const base = opts.base ?? repo.defaultBase();
  // The working copy says *which* contract; the target branch says *what it says*. A change
  // can't loosen its own contract, conventions or ecosystem packs (they're read from `base`).
  const trusted = trustedConfig(repo, base);
  const { path } = pickContract(repo, opts.contract, opts.branch);
  const { contract, check } = trusted.contract(path);
  const { mergeBase, diff } = repo.changeSince(base);
  if (!diff.trim()) throw new Error(`No changes since ${base} (merge-base ${mergeBase.slice(0, 8)}) to verify`);
  // Cost and context guard: a huge diff is expensive and too big to judge well. Checked before any model call.
  const diffKb = Buffer.byteLength(diff) / 1024;
  const maxKb = opts.maxDiffKb ?? 300;
  if (diffKb > maxKb) {
    throw new Error(`The change is ${Math.round(diffKb)} KB of diff, over the ${maxKb} KB limit. Split it into smaller changes, or raise the limit with --max-diff-kb (each KB costs about 0.3k input tokens).`);
  }
  if (check.status === "changed") ctx.log(`  note: this change edits ${path}; judging against ${base}'s version (${check.edits.join("; ")})`);
  if (check.status === "new") ctx.log(`  note: ${path} is new in this change (not on ${base}), so nobody has reviewed it yet`);

  const eco = trusted.ecosystems();
  const testRun = opts.testResults?.length ? loadTestResults(ctx.cwd, opts.testResults) : undefined;
  if (testRun) ctx.log(`  test results: ${testRun.passed} passed, ${testRun.failed} failed, ${testRun.skipped} skipped`);
  const { tests } = findExistingTests(repo, mergeBase, contract, diff, opts.testContextKb, eco);
  // The target may have moved on since this branch started; check additions against its tip too.
  const targetTip = repo.resolve(base);
  const impact = analyzeImpact(repo, mergeBase, diff, 12, targetTip, eco);
  for (const s of opts.signals ?? []) if (!impact.signals.includes(s)) impact.signals.push(s);
  // The working copy: verify judges uncommitted edits too.
  const manifests = changedManifests(diff, (p) => (existsSync(repo.path(p)) ? readFileSync(repo.path(p), "utf8") : undefined), eco);
  ctx.log(`Verifying against ${path} (base ${base} @ ${mergeBase.slice(0, 8)}${targetTip !== mergeBase ? `, target tip ${targetTip.slice(0, 8)}` : ""})`);
  ctx.log(`  context: ${tests.length} existing test file(s)${tests.length ? `: ${tests.slice(0, 10).map((t) => t.path).join(", ")}` : ""}`);
  if (impact.signals.length || impact.symbols.some((s) => s.dependents)) {
    ctx.log(`  impact: ${impact.signals.length} signal(s), changed code used in up to ${Math.max(0, ...impact.symbols.map((s) => s.dependents))} other file(s)`);
  }
  const policy = trusted.policy();
  // How much checking this change gets, decided from the policy before any model call.
  const plan = reviewersFor(policy.policy, contract.risk, diffKb);
  ctx.log(`  checks: verifier${plan.roles.length ? ` + ${plan.roles.join(", ")}` : " only"} (${plan.reason})`);
  const reuse = opts.recheck ? reusableReviews(cachedPacket(repo, contract.id)?.reviews, plan.roles) : [];
  if (opts.recheck) {
    ctx.log(
      reuse.length
        ? `  recheck: reusing ${reuse.map((r) => r.role).join(", ")} (nothing blocking last time); re-running the rest`
        : "  recheck: nothing to reuse from the last run; checking in full",
    );
  }
  // The judged contract is reported on its own (new or changed); other .vouch/ edits are config changes.
  const vouchFiles = repo.vouchFilesChanged(mergeBase).filter((f) => f !== path);
  if (vouchFiles.includes(".vouch/policy.yml")) {
    ctx.log(`  note: this change edits .vouch/policy.yml; the policy from ${base} applies until it merges`);
  }
  const own = !opts.record;
  // A plain verify never fails because its record couldn't be written; recheck then just runs in full.
  const record = opts.record ?? Run.start(repo.root, { kind: "verify", contract: contract.id, bestEffort: true });
  const branch = opts.branch ?? repo.branch();
  if (own) record.update({ base, ...(branch ? { branch } : {}) });
  try {
    const ran = opts.run
      ? await record.step("checks", () => runChecks(ctx, repo, policy.policy, contract, diff, eco), (r) => [`${r.commands.filter((c) => c.ok).length}/${r.commands.length} check(s) passed`, r.mutation ? `${r.mutation.killed}/${r.mutation.total} deliberate bugs caught` : ""].filter(Boolean).join(", "))
      : undefined;
    const head = repo.head();
    const { packet, usage } = await record.step("verify", () => withProgress(ctx, "Verifying", () =>
      verifyChange(
        { contract, diff, subject: { repo: repo.slug(), ...(head ? { headSha: head } : {}) }, existingTests: tests, impact, manifests, guidance: readGuidance(repo, "verification", trusted), contractCheck: check, newContractNeedsReview: opts.newContractNeedsReview ?? false, policy, vouchFiles, reviewers: plan.roles, council: plan.council, reuse, budget: policy.policy.budget, ...(ran?.commands.length ? { commands: ran.commands } : {}), ...(ran?.mutation ? { mutation: ran.mutation } : {}), ...(ran?.testsRan ? { testsRan: true } : {}), ...(ran?.flags.length ? { flags: ran.flags } : {}), checks: { depth: plan.depth, reason: plan.reason }, ...(testRun ? { testRun } : {}) },
        ctx.llm,
      ),
    ), (r) => `verdict ${r.packet.verdict}${r.packet.outcome ? `, ${r.packet.outcome.decision}` : ""}${opts.recheck ? " (recheck)" : ""}`);
    ctx.log(costLine(usage, packet.verifier.model, resolveBackend(ctx.llm)));
    if (packet.budget?.overBudget) {
      ctx.log(`  budget: estimated ${Math.round(packet.budget.estimatedTokens / 1000)}k tokens, over the ${Math.round(packet.budget.maxTokens / 1000)}k limit; ran a triage check only (not fully verified)`);
    }
    const total = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };

    if ((opts.suggestTests || opts.writeTests) && packet.criteria.some((c) => c.status !== "proven")) {
      const s = await withProgress(ctx, "Drafting tests for the unproven criteria", () =>
        suggestMissingTests({ contract, packet, diff, existingTests: tests, guidance: readGuidance(repo, "tests", trusted) }, ctx.llm),
      );
      ctx.log(costLine(s.usage, packet.verifier.model, resolveBackend(ctx.llm)));
      total.inputTokens += s.usage.inputTokens;
      total.outputTokens += s.usage.outputTokens;
      if (s.tests.length) packet.suggestedTests = s.tests;
      if (s.manualChecks.length) packet.manualChecks = s.manualChecks;
      if (opts.writeTests) {
        const { lines, written } = writeSuggestedTests(repo, s.tests);
        for (const line of lines) ctx.log(line);
        recordWrittenTests(repo, contract.id, s.tests, written); // `vouch learn` checks later whether the team kept them
      }
    }

    const usd = estimateUsd(total, packet.verifier.model, resolveBackend(ctx.llm));
    packet.cost = { ...total, ...(usd !== undefined ? { usd: Math.round(usd * 10000) / 10000 } : {}) };
    record.writePacket(packet); // for recheck, `vouch feedback <finding-id>` and outcome tracking
    ctx.out(opts.json ? JSON.stringify(packet, null, 2) : renderPacketMarkdown(packet, contract));
    if (opts.out) {
      const outPath = isAbsolute(opts.out) ? opts.out : resolve(ctx.cwd, opts.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(packet, null, 2)}\n`);
    }
    const tripped =
      (opts.failOn === "fail" && packet.verdict === "fail") ||
      (opts.failOn === "attention" && packet.verdict !== "pass");
    return { packet, exitCode: tripped ? 1 : 0, usage: total, mergeBase };
  } catch (e) {
    if (own) record.finish("failed", (e as Error).message.split("\n")[0]);
    throw e;
  } finally {
    if (own) {
      if (record.record.status === "running") record.finish("done");
      try {
        pruneRuns(repo.root);
      } catch {
        // a read-only checkout: nothing to tidy
      }
    }
  }
}

/** The contract to verify: explicit path or id, else the only one, else the one named in the branch. */
export function pickContract(repo: LocalRepo, ref?: string, branchName?: string): { contract: IntentContract; path: string } {
  const all = repo.contracts();
  let path: string | undefined;
  if (ref) {
    const candidates = [ref, join(INTENTS_DIR, ref), join(INTENTS_DIR, `${ref}.md`)];
    // Only files inside this repository (an agent passing ../../etc/… gets nothing).
    const inside = (c: string) => {
      const abs = resolve(repo.root, c);
      return abs.startsWith(repo.root + "/") && existsSync(abs);
    };
    const found = candidates.find(inside);
    if (!found) throw new Error(missingContract(ref, all));
    path = relative(repo.root, resolve(repo.root, found));
  } else if (all.length === 1) {
    path = all[0];
  } else if (all.length === 0) {
    throw new Error(`No contracts in ${INTENTS_DIR}/. Create one with: vouch new`);
  } else {
    const branch = branchName ?? repo.branch() ?? "";
    const named = all.filter((p) => {
      const id = contractId(p);
      const num = /^(\d+)-/.exec(id)?.[1];
      return branch.includes(id) || (num !== undefined && new RegExp(`(^|\\D)${num}(\\D|$)`).test(branch));
    });
    if (named.length !== 1) {
      throw new Error(`Several contracts; name one: vouch verify <id>\n${all.map((p) => `  ${contractId(p)}  (${p})`).join("\n")}`);
    }
    path = named[0];
  }
  const abs = isAbsolute(path!) ? path! : repo.path(path!);
  return { contract: parseContract(readFileSync(abs, "utf8")), path: path! };
}

/** A contract's id: its file name in .vouch/intents without `.md`. */
export const contractId = (path: string) => path.split("/").pop()!.replace(/\.md$/, "");

/** Why `ref` named no contract: the likely intended id, else the ids there are. */
function missingContract(ref: string, all: string[]): string {
  const head = `No contract "${ref}" (looked in ${INTENTS_DIR}/)`;
  if (!all.length) return `${head}. Create one with: vouch new`;
  const ids = all.map(contractId);
  const guess = closest(contractId(ref), ids);
  if (guess) return `${head}. Did you mean "${guess}"?`;
  return `${head}. Contracts here: ${ids.join(", ")}`;
}

/** `vouch check`: validate contract files without any model calls. Returns the number of invalid files. */
export function check(ctx: Ctx, files: string[]): number {
  const repo = new LocalRepo(ctx.cwd);
  const targets = files.length ? files.map((f) => (isAbsolute(f) ? f : resolve(ctx.cwd, f))) : repo.contracts().map((p) => repo.path(p));
  if (!targets.length) {
    ctx.log(`No contracts in ${INTENTS_DIR}/`);
    return 0;
  }
  let bad = 0;
  let tracked: string[] | null;
  try {
    tracked = repo.trackedFiles();
  } catch (e) {
    tracked = null; // warnings are best-effort; never let them break validation
    ctx.log(`(skipping scope warnings: ${(e as Error).message})`);
  }
  for (const file of targets) {
    const shown = file.startsWith(repo.root) ? file.slice(repo.root.length + 1) : file;
    try {
      const c = parseContract(readFileSync(file, "utf8"));
      ctx.out(`ok    ${shown}  (${c.criteria.length} criteria, risk ${c.risk})`);
      // Warnings only: a glob may point at a folder the work will create.
      for (const u of tracked ? unmatchedScopeGlobs(c, tracked) : []) {
        ctx.out(`warn  ${shown}  scope.${u.list} "${u.glob}" matches no tracked file`);
      }
      const overlap = tracked ? overlappingLanes(c, tracked) : [];
      if (overlap.length) {
        ctx.out(
          `warn  ${shown}  lanes overlap on ${overlap.length} tracked file(s), e.g. ${overlap[0]!.file} (${overlap[0]!.lanes.join(", ")}); parallel work there would collide`,
        );
      }
    } catch (e) {
      bad++;
      const msg = e instanceof ContractParseError ? e.message : (e as Error).message;
      ctx.out(`error ${shown}\n      ${msg.replace(/\n/g, "\n      ")}`);
    }
  }
  return bad;
}

/** Write drafted tests as new files inside the repo. Skips anything that exists or escapes the repo. */
export function writeSuggestedTests(repo: LocalRepo, tests: { path: string; code: string }[]): { lines: string[]; written: string[] } {
  const lines: string[] = [];
  const written: string[] = [];
  for (const t of tests) {
    const abs = resolve(repo.root, t.path);
    if (!abs.startsWith(repo.root + "/")) {
      lines.push(`  skipped ${t.path}: outside the repository`);
    } else if (existsSync(abs)) {
      lines.push(`  skipped ${t.path}: already exists`);
    } else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, t.code.endsWith("\n") ? t.code : `${t.code}\n`);
      lines.push(`  wrote ${t.path} (review it, run it, then commit it)`);
      written.push(t.path);
    }
  }
  return { lines, written };
}

export interface RefineOptions {
  contract?: string;
  /** Apply without asking. */
  yes: boolean;
  /** Never write; exit 1 if refinements would be made. For CI. */
  check: boolean;
}

/**
 * `vouch refine`: propose deterministic improvements to a contract, show them as a diff,
 * and overwrite the file in place once confirmed. No model calls; git history is the record.
 * Returns the exit code.
 */
export async function refine(ctx: Ctx, opts: RefineOptions): Promise<number> {
  const repo = new LocalRepo(ctx.cwd);
  const { path } = pickContract(repo, opts.contract);
  const abs = isAbsolute(path) ? path : repo.path(path);
  const before = readFileSync(abs, "utf8");
  const r = refineContractText(before);

  for (const n of r.notes) ctx.log(`note: ${n}`);
  if (!r.proposed) {
    ctx.log(`${path}: already refined, nothing to change.`);
    return 0;
  }
  ctx.out(`${path}: ${r.changes.length} refinement(s)\n${r.changes.map((c) => `  - ${c}`).join("\n")}\n\n${lineDiff(before, r.proposed)}`);
  if (opts.check) {
    ctx.log(`Run 'vouch refine ${path}' to apply.`);
    return 1;
  }
  if (!opts.yes) {
    if (!ctx.ask) throw new Error("No terminal to confirm in; pass --yes to apply, or --check to only report");
    const answer = (await ctx.ask(`Apply these changes to ${path}? (y/N)`, "n")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      ctx.log("Left unchanged.");
      return 0;
    }
  }
  writeFileSync(abs, r.proposed);
  ctx.log(`Updated ${path}.`);
  return 0;
}

/**
 * `vouch verify --run`: the contract's named checks, then the tests against deliberate bugs.
 * Everything that runs comes from the target branch's policy; problems with the setup become
 * flags in the packet rather than errors, so a run always ends with a packet.
 */
async function runChecks(
  ctx: Ctx,
  repo: LocalRepo,
  policy: MergePolicy,
  contract: IntentContract,
  diff: string,
  eco: ReturnType<ReturnType<typeof trustedConfig>["ecosystems"]>,
): Promise<{ commands: CommandResult[]; mutation?: MutationResult; testsRan: boolean; flags: string[] }> {
  const commands: CommandResult[] = [];
  const flags: string[] = [];
  let testsRan = false;
  for (const name of contract.checks ?? []) {
    const check = policy.checks[name];
    if (!check) {
      flags.push(`the contract asks for check "${name}", which .vouch/policy.yml doesn't define`);
      continue;
    }
    const r = await withProgress(ctx, `Running ${name}`, () => runCommand(name, check.run, repo.root, check.timeoutSec));
    ctx.log(`  check ${name}: ${r.ok ? "passed" : r.timedOut ? "timed out" : `failed (exit ${r.exitCode})`} in ${Math.round(r.durationMs / 1000)}s`);
    if (r.ok && name === policy.mutation.test) testsRan = true;
    commands.push(r);
  }
  let mutation: MutationResult | undefined;
  const testName = policy.mutation.test;
  if (testName) {
    const test = policy.checks[testName];
    if (!test) flags.push(`mutation.test names check "${testName}", which .vouch/policy.yml doesn't define`);
    else {
      const mutants = mutantsFor(diff, (p) => (existsSync(repo.path(p)) ? readFileSync(repo.path(p), "utf8") : undefined), eco, policy.mutation.maxMutants);
      mutation = await withProgress(ctx, `Trying ${mutants.length} deliberate bug(s)`, () =>
        runMutation(repo.root, mutants, { test, timeBudgetSec: policy.mutation.timeBudgetSec }),
      );
      if (mutation.baseline === "passed") testsRan = true;
      ctx.log(
        mutation.baseline === "passed"
          ? `  deliberate bugs: the tests caught ${mutation.killed} of ${mutation.total - mutation.notRun}${mutation.survived.length ? `; missed ${mutation.survived.map((s) => `${s.file}:${s.line} ${s.from}→${s.to}`).join(", ")}` : ""}`
          : `  deliberate bugs: not tried (${mutation.reason})`,
      );
    }
  }
  if (!commands.length && !testName && !flags.length) ctx.log("  --run: nothing to run (no checks in this contract, and no mutation.test in .vouch/policy.yml)");
  return { commands, ...(mutation ? { mutation } : {}), testsRan, flags };
}
