import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import type { MergePolicy, ProofPacket } from "@vouchdev/spec";
import { pickContract, verify } from "./commands.ts";
import type { Ctx } from "./context.ts";
import { blockReason } from "./hook.ts";
import { LocalRepo } from "./repo.ts";
import { Run } from "./runs.ts";
import { trustedConfig } from "./trusted.ts";

/**
 * `vouch run <contract>`: the sequential pipeline. One agent, one contract, fixed steps:
 *
 *   contract → worktree → build → verify --run → (fix → verify --recheck) × up to maxFixRounds → decision
 *
 * Every step is written to the run record as it happens. Steps advance mechanically: no model
 * decides what happens next, nothing runs in parallel, and the run stops at the merge decision.
 * Vouch never commits, pushes or merges the work; a person takes it from the worktree.
 */
export type RunAgent = MergePolicy["run"];

export interface AgentInvocation {
  /** Shown in the run record and logs. */
  label: string;
  command: string;
  args: string[];
  shell: boolean;
}

/**
 * How each agent's own CLI is started, non-interactively, with the prompt on stdin. Kept small
 * on purpose: agent CLIs change often, and `agent: command` covers anything not listed.
 */
export function agentInvocation(agent: RunAgent): AgentInvocation {
  switch (agent.agent) {
    case "claude-code":
      // Print mode; file edits are allowed, anything else follows the user's Claude Code permissions.
      return { label: "claude-code", command: "claude", args: ["-p", "--permission-mode", "acceptEdits"], shell: false };
    case "codex":
      // Non-interactive; --full-auto lets it edit the workspace inside Codex's sandbox. "-" reads the prompt from stdin.
      return { label: "codex", command: "codex", args: ["exec", "--full-auto", "-"], shell: false };
    case "command":
      return { label: `command: ${agent.command}`, command: agent.command!, args: [], shell: true };
  }
}

export interface AgentResult {
  exitCode: number | null;
  timedOut: boolean;
  stopped: boolean;
  durationMs: number;
}

/** Start the agent in `cwd` in its own process group; stops it on timeout or abort. Output goes to `logFile`. */
export function startAgent(
  inv: AgentInvocation,
  prompt: string,
  opts: { cwd: string; timeoutSec: number; logFile: string; env?: Record<string, string>; signal?: AbortSignal },
): Promise<AgentResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const log = createWriteStream(opts.logFile, { flags: "a" });
    const child = spawn(inv.command, inv.args, {
      cwd: opts.cwd,
      shell: inv.shell,
      detached: true,
      env: { ...process.env, ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.stdin.on("error", () => {}); // an agent that never reads stdin
    child.stdin.end(prompt);
    let timedOut = false;
    let stopped = false;
    const kill = () => {
      try {
        process.kill(-child.pid!, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutSec * 1000);
    const onAbort = () => {
      stopped = true;
      kill();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let finished = false;
    const done = (exitCode: number | null, error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (error) log.write(`\n[vouch] could not start ${inv.label}: ${error.message}\n`);
      // Resolve once the output is on disk, so the caller can read the log's last lines.
      log.end(() => resolve({ exitCode, timedOut, stopped, durationMs: Date.now() - started }));
    };
    child.on("error", (e) => done(null, e));
    child.on("close", (code) => done(code));
  });
}

/** What the agent is asked to do first. */
export function buildPrompt(contractPath: string, contractText: string): string {
  return [
    `Implement the change described by this Intent Contract (${contractPath}). It says what to build, the`,
    "criteria for done, and which files you may touch.",
    "",
    contractText.trim(),
    "",
    "Rules:",
    "- Stay inside the contract's scope. Don't edit anything under .vouch/.",
    "- For every criterion, add or update a test in this change that would fail if the criterion were broken.",
    "- Run the tests if you can. Leave your work in the working tree; don't commit, push or open a pull request.",
    "- When you're done, stop. Vouch checks the result against the contract and sends back anything left open.",
  ].join("\n");
}

/** What the agent is asked in a fix round: the open findings from the last packet. */
export function fixPrompt(contractPath: string, packet: ProofPacket, round: number, maxRounds: number): string {
  return [
    blockReason(packet, round, maxRounds),
    "",
    `The contract is ${contractPath}. Fix the change in place; don't commit, push or edit .vouch/. Stop when you're done.`,
  ].join("\n");
}

export interface PipelineOptions {
  contract?: string;
  base?: string;
  /** Work in this checkout instead of a new git worktree. */
  inPlace?: boolean;
  /** Where worktrees go. Default: a folder next to the repository, `<repo>-runs/`. */
  worktreeRoot?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface PipelineResult {
  run: Run;
  packet?: ProofPacket;
  exitCode: number;
}

/** A run that ends early, with the step's reason. */
class Stop extends Error {}

/** `vouch run <contract>`. Exit code: 0 vouched for (verdict pass), 1 not vouched for after the fix rounds, 2 couldn't run. */
export async function runPipeline(ctx: Ctx, opts: PipelineOptions): Promise<PipelineResult> {
  const env = opts.env ?? process.env;
  const repo = new LocalRepo(ctx.cwd);
  const base = opts.base ?? repo.defaultBase();
  const { contract, path } = pickContract(repo, opts.contract);
  // The agent and its limits come from the target branch, like the rest of the policy.
  const agent = trustedConfig(repo, base).policy().policy.run;
  const inv = agentInvocation(agent);
  if (agent.agent === "claude-code" && env.CLAUDECODE) {
    throw new Error("vouch run can't start Claude Code from inside a Claude Code session. Run it from your own terminal or CI, or set run.agent in .vouch/policy.yml.");
  }

  const run = Run.start(repo.root, { kind: "pipeline", contract: contract.id });
  run.update({ base, agent: inv.label });
  ctx.log(`Run ${run.id}: ${contract.id} with ${inv.label} (record: ${relative(ctx.cwd, run.dir) || "."})`);
  const say = (line: string) => ctx.log(`  ${line}`);
  let packet: ProofPacket | undefined;

  try {
    // 1. The contract must be valid (it parsed above) and the base must exist.
    await run.step("contract", () => {
      repo.resolve(base);
      return path;
    }, () => `${path}, ${contract.criteria.length} criteria, base ${base}`);

    // 2. Its own worktree on a new branch, so the agent never touches this checkout.
    const workDir = await run.step("worktree", () => {
      if (opts.inPlace) return repo.root;
      const branch = `vouch/${contract.id}-${run.id.slice(-4)}`;
      const dir = join(opts.worktreeRoot ?? join(dirname(repo.root), `${basename(repo.root)}-runs`), run.id);
      mkdirSync(dirname(dir), { recursive: true });
      repo.run("worktree", "add", "-q", "-b", branch, dir, "HEAD");
      // A contract not committed yet still goes with the work.
      const there = join(dir, path);
      if (!existsSync(there)) {
        mkdirSync(dirname(there), { recursive: true });
        writeFileSync(there, readFileSync(repo.path(path)));
      }
      run.update({ worktree: dir, branch });
      return dir;
    }, (dir) => (opts.inPlace ? "in place" : dir));
    if (!opts.worktreeRoot && !opts.inPlace) say(`worktree: ${workDir}`);
    const work = new LocalRepo(workDir);
    const contractText = readFileSync(work.path(path), "utf8");
    const workCtx: Ctx = { ...ctx, cwd: workDir, ask: null, out: () => {} };
    const change = () => work.changeSince(base).diff;

    const callAgent = async (name: string, prompt: string) => {
      const promptFile = run.file(`${name}.prompt.md`, prompt);
      const logFile = run.file(`${name}.log`, "");
      say(`${name}: ${inv.label} is working (output: ${relative(ctx.cwd, logFile)})`);
      const result = await run.step(name, async (step) => {
        const r = await startAgent(inv, prompt, {
          cwd: workDir,
          timeoutSec: agent.timeoutSec,
          logFile,
          env: { VOUCH_PROMPT_FILE: promptFile, VOUCH_RUN_ID: run.id, VOUCH_CONTRACT: contract.id },
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        const took = `${Math.round(r.durationMs / 1000)}s`;
        if (r.stopped) throw new Stop("stopped");
        if (r.timedOut) throw new Stop(`${inv.label} ran past ${agent.timeoutSec}s and was stopped (run.timeoutSec)`);
        if (r.exitCode !== 0) {
          const tail = readFileSync(logFile, "utf8").trim().split("\n").slice(-3).join(" | ");
          throw new Stop(`${inv.label} exited with ${r.exitCode ?? "an error"} after ${took}${tail ? `: ${tail.slice(0, 300)}` : ""}`);
        }
        run.endStep(step, "done", `exit 0 in ${took}`);
        return r;
      });
      return result;
    };

    const check = async (round: number) => {
      const outText: string[] = [];
      const { packet: p } = await verify(
        { ...workCtx, out: (t) => outText.push(t) },
        { contract: path, base, run: true, recheck: round > 1, record: run, testContextKb: 24, json: false, failOn: "never" },
      );
      run.file(`packet-${run.record.packets}.md`, outText.join("\n"));
      say(`round ${round}: verdict ${p.verdict}${p.outcome ? ` · merge decision ${p.outcome.decision}` : ""} (${p.criteria.filter((c) => c.status === "proven").length}/${p.criteria.length} criteria proven)`);
      return p;
    };

    // 3. Build.
    await callAgent("build", buildPrompt(path, contractText));
    if (!change().trim()) throw new Stop(`${inv.label} finished without changing anything`);

    // 4. Verify, then fix until vouched for or out of rounds.
    let round = 1;
    packet = await check(round);
    while (packet.verdict !== "pass" && round <= agent.maxFixRounds) {
      if (packet.budget?.overBudget) {
        say("over the token budget: only a triage check ran, so there are no detailed findings to fix");
        break;
      }
      const before = change();
      await callAgent(`fix-${round}`, fixPrompt(path, packet, round, agent.maxFixRounds));
      if (change() === before) {
        say(`fix ${round}: ${inv.label} changed nothing; stopping the fix loop`);
        break;
      }
      round++;
      packet = await check(round);
    }

    // 5. Stop at the merge decision. Vouch doesn't merge: a person takes it from here.
    await run.step("decision", () => packet!, (p) => `${p.verdict}${p.outcome ? ` · ${p.outcome.decision}` : ""} after ${round} round(s)`);
    run.finish("done");
    ctx.out(readFileSync(join(run.dir, `packet-${run.record.packets}.md`), "utf8"));
    const next = opts.inPlace
      ? ["Review the change here (git diff), then commit and open a pull request as usual."]
      : [`cd ${workDir}`, `git diff ${base}...    # review it`, `git add -A && git commit && git push -u origin ${run.record.branch}`, `When you're done with it: git worktree remove ${workDir}`];
    ctx.log(`\n${packet.verdict === "pass" ? "Vouched for." : `Not vouched for after ${round} round(s); a person should look at the open findings.`} Vouch doesn't commit, push or merge. Next:\n${next.map((l) => `  ${l}`).join("\n")}`);
    return { run, packet, exitCode: packet.verdict === "pass" ? 0 : 1 };
  } catch (e) {
    const msg = (e as Error).message.split("\n")[0]!;
    const stopped = msg === "stopped";
    run.finish(stopped ? "stopped" : "failed", stopped ? undefined : msg);
    ctx.log(`${stopped ? "Stopped" : "Run failed"}: ${stopped ? `run ${run.id} was interrupted` : msg}. See: vouch run status ${run.id}`);
    return { run, ...(packet ? { packet } : {}), exitCode: stopped ? 130 : 2 };
  }
}
