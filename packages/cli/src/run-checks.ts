import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Mutant } from "@vouchdev/core";
import type { ProofPacket } from "@vouchdev/spec";

/**
 * Running the repository's own commands for `vouch verify --run`: named checks from the policy,
 * and the tests against deliberate bugs. Commands come only from the target branch's policy.
 * Every run has a timeout that kills the whole process group, and files changed for a deliberate
 * bug are always put back, even if Vouch is stopped half way.
 */
export type CommandResult = NonNullable<ProofPacket["commands"]>[number];
export type MutationResult = NonNullable<ProofPacket["mutation"]>;

const TAIL = 4_000;

export function runCommand(name: string, run: string, cwd: string, timeoutSec: number): Promise<CommandResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    // Its own process group, so a timeout stops the test runner's children too.
    const child = spawn(run, { cwd, shell: true, detached: true, env: { ...process.env, CI: "1", FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (d: Buffer) => {
      output = (output + d.toString("utf8")).slice(-TAIL);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutSec * 1000);
    const done = (exitCode: number | null) => {
      clearTimeout(timer);
      resolve({ name, run, ok: !timedOut && exitCode === 0, exitCode, timedOut, durationMs: Date.now() - started, outputTail: output });
    };
    child.on("error", (e) => {
      output += String(e);
      done(null);
    });
    child.on("close", (code) => done(code));
  });
}

/** Where the original of a file is kept while it holds a deliberate bug. */
function recoveryPath(root: string): string {
  return join(root, ".vouch", ".cache", "mutation-restore.json");
}

/** Put back any file a previous, interrupted run left with a deliberate bug in it. */
export function restoreInterrupted(root: string): string | undefined {
  const p = recoveryPath(root);
  if (!existsSync(p)) return undefined;
  const { file, original } = JSON.parse(readFileSync(p, "utf8")) as { file: string; original: string };
  writeFileSync(join(root, file), original);
  rmSync(p);
  return file;
}

export interface MutationOptions {
  /** The test command and its timeout per run. */
  test: { run: string; timeoutSec: number };
  /** Stop starting new runs after this long. */
  timeBudgetSec: number;
  now?: () => number;
}

/**
 * Run the tests once as they are, then once per deliberate bug. A bug counts as caught when the
 * tests fail or time out with it in. Tests that already fail tell us nothing, so then no bugs
 * are tried.
 */
export async function runMutation(root: string, mutants: Mutant[], opts: MutationOptions): Promise<MutationResult> {
  const now = opts.now ?? Date.now;
  const empty = { total: mutants.length, killed: 0, survived: [], notRun: mutants.length };
  if (!mutants.length) return { baseline: "skipped", reason: "no changed lines Vouch can put a deliberate bug in", ...empty };
  restoreInterrupted(root);
  const started = now();
  const baseline = await runCommand("test", opts.test.run, root, opts.test.timeoutSec);
  if (!baseline.ok) {
    return { baseline: "failed", reason: `the tests ${baseline.timedOut ? "time out" : "fail"} before any deliberate bug, so they can't show anything`, ...empty };
  }

  const recovery = recoveryPath(root);
  mkdirSync(dirname(recovery), { recursive: true });
  let current: { file: string; original: string } | undefined;
  const restore = () => {
    if (!current) return;
    writeFileSync(join(root, current.file), current.original);
    rmSync(recovery, { force: true });
    current = undefined;
  };
  // Stopped with Ctrl+C or killed: put the file back before exiting.
  const onSignal = (sig: NodeJS.Signals) => {
    restore();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let killed = 0;
  let notRun = 0;
  const survived: MutationResult["survived"] = [];
  try {
    for (const m of mutants) {
      if ((now() - started) / 1000 >= opts.timeBudgetSec) {
        notRun++;
        continue;
      }
      const path = join(root, m.file);
      current = { file: m.file, original: readFileSync(path, "utf8") };
      writeFileSync(recovery, JSON.stringify(current));
      writeFileSync(path, m.content);
      try {
        const r = await runCommand("test", opts.test.run, root, opts.test.timeoutSec);
        if (r.ok) survived.push({ file: m.file, line: m.line, from: m.from, to: m.to });
        else killed++;
      } finally {
        restore();
      }
    }
  } finally {
    restore();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  return { baseline: "passed", total: mutants.length, killed, survived, notRun };
}
