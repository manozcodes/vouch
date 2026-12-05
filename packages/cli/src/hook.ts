import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ProofPacket } from "@vouchdev/spec";
import { pickContract, verify } from "./commands.ts";
import type { Ctx } from "./context.ts";
import { LocalRepo, VOUCH_DIR } from "./repo.ts";
import { pruneRuns, Run, type HookState } from "./runs.ts";

/**
 * The Stop hook: when a coding agent says it's done, check its work against the contract
 * before letting it stop. If the change isn't vouched for yet, send the agent back with the
 * findings, for at most a few rounds. Rules agreed in docs/ROADMAP.md:
 * - only when the diff changed since the last check (no re-checking an unchanged change)
 * - at most `maxRounds` blocks per session, then let it stop and say what's unresolved
 * - no contract: nudge once, never block
 * - any error: let the agent stop and say why. The hook must never trap an agent.
 */
export type HookResult =
  | { kind: "allow" }
  | { kind: "note"; message: string }
  | { kind: "block"; reason: string };

export const MAX_ROUNDS = 3;

/** Each agent session is one run record (`.vouch/runs/hook-…`); its rounds are the record's steps. */
export const hookRunId = (session: string) => `hook-${createHash("sha256").update(session).digest("hex").slice(0, 12)}`;

export interface StopHookInput {
  /** Where the agent works. */
  cwd: string;
  /** The agent's session or conversation id: rounds are counted per session. */
  session: string;
  maxRounds?: number;
  now?: Date;
}

/** A session started before run records existed keeps its round count (from .vouch/.cache/hook-state.json). */
function legacyHookState(repo: LocalRepo, session: string): HookState | undefined {
  try {
    const old = JSON.parse(readFileSync(repo.path(VOUCH_DIR, ".cache", "hook-state.json"), "utf8")) as { sessions?: Record<string, Omit<HookState, "session"> & { updated?: string }> };
    const s = old.sessions?.[session];
    if (!s) return undefined;
    const { updated: _u, ...rest } = s;
    return { ...rest, session };
  } catch {
    return undefined;
  }
}

export async function runStopHook(ctx: Ctx, input: StopHookInput): Promise<HookResult> {
  const now = input.now ?? new Date();
  const maxRounds = input.maxRounds ?? MAX_ROUNDS;
  let repo: LocalRepo;
  try {
    repo = new LocalRepo(input.cwd);
  } catch {
    return { kind: "allow" }; // not a git repository: nothing for Vouch to do
  }
  if (!existsSync(repo.path(VOUCH_DIR))) return { kind: "allow" }; // Vouch isn't set up here

  const run = Run.start(repo.root, { kind: "hook", id: hookRunId(input.session), now: () => now });
  const s: HookState = (run.record.hook ??= legacyHookState(repo, input.session) ?? { session: input.session, rounds: 0 });
  let error: string | undefined;

  try {
    try {
      pickContract(repo);
    } catch (e) {
      if (s.nudged) return { kind: "allow" };
      s.nudged = true;
      const msg = (e as Error).message;
      return {
        kind: "note",
        message: /Several contracts/.test(msg)
          ? "Vouch: can't tell which Intent Contract this work is for. Put the contract's id (or issue number) in the branch name, so the next change can be vouched for."
          : "Vouch: this work has no Intent Contract to check it against. Draft one with `vouch new` or the vouch_draft_contract tool, so the next change can be vouched for.",
      };
    }

    let diff: string;
    try {
      diff = repo.changeSince(repo.defaultBase()).diff;
    } catch {
      return { kind: "allow" }; // no base branch to compare with yet
    }
    if (!diff.trim()) return { kind: "allow" };
    const hash = createHash("sha256").update(diff).digest("hex");

    if (s.lastDiffHash === hash) {
      // Nothing changed since the last check: don't spend another run on it.
      return s.lastVerdict && s.lastVerdict !== "pass"
        ? { kind: "note", message: `Vouch: nothing changed since the last check (verdict ${s.lastVerdict}); stopping without re-checking. A person should look at the open findings.` }
        : { kind: "allow" };
    }
    if (s.rounds >= maxRounds) {
      return {
        kind: "note",
        message: `Vouch: still not vouched for after ${maxRounds} rounds (last verdict ${s.lastVerdict ?? "unknown"}). Letting the agent stop; a person should look. Run \`vouch verify\` for the full packet.`,
      };
    }

    run.update({ status: "running" });
    const { packet } = await verify(ctx, { testContextKb: 24, json: false, failOn: "never", recheck: s.rounds > 0, record: run });
    s.rounds++;
    s.lastDiffHash = hash;
    s.lastVerdict = packet.verdict;

    if (packet.verdict === "pass") {
      return { kind: "note", message: `Vouch: vouched for (${packet.criteria.length}/${packet.criteria.length} criteria proven)${packet.outcome ? `; merge decision: ${packet.outcome.decision}` : ""}.` };
    }
    return { kind: "block", reason: blockReason(packet, s.rounds, maxRounds) };
  } catch (e) {
    // Credentials, a nested session, a network error: report it, never trap the agent.
    error = (e as Error).message.split("\n")[0];
    return { kind: "note", message: `Vouch couldn't check this work: ${error}` };
  } finally {
    // The session can come back (the agent tries to stop again), so the record stays reopenable.
    if (error) run.event("error", { error });
    const status = error ? "failed" : s.lastVerdict === "pass" || !s.lastVerdict ? "done" : s.rounds >= maxRounds ? "failed" : "running";
    run.update({ status, ...(error ? { error } : {}) });
    pruneRuns(repo.root, now);
  }
}

/** What the agent is told when it can't stop yet: the open problems, concretely, in priority order. */
export function blockReason(packet: ProofPacket, round: number, maxRounds: number): string {
  const open = packet.criteria.filter((c) => c.status !== "proven");
  const blocking = (packet.reviews ?? []).flatMap((r) => r.findings.filter((f) => f.severity === "blocking"));
  const lines = [
    `Vouch checked your change against contract ${packet.contractId} and it isn't vouched for yet (verdict: ${packet.verdict}; round ${round} of ${maxRounds}). Fix these, then finish again:`,
    ...open.map((c) => `- ${c.id} is ${c.status}: ${c.reasoning} Add or fix a test in this change that would fail if ${c.id} were broken.`),
    ...blocking.map((f) => `- ${f.id}: ${f.text}`),
    ...(packet.scope.outOfScope.length ? [`- files outside the contract's scope: ${packet.scope.outOfScope.join(", ")}. Revert them or ask the person to widen the scope.`] : []),
    ...(packet.scope.denied.length ? [`- files the contract forbids: ${packet.scope.denied.join(", ")}. Revert them.`] : []),
    ...(packet.intentMatch?.status === "diverges" ? [`- the change diverges from what the person asked: ${packet.intentMatch.note}`] : []),
  ];
  // Anything the specific lines don't cover (risk, a new contract…) is in the verdict's reasons.
  if (lines.length === 1) lines.push(...packet.verdictReasons.map((r) => `- ${r}`));
  lines.push("Don't mark criteria as met yourself, and don't weaken the contract to pass: Vouch reads it from the target branch.");
  return lines.join("\n");
}

export type HookAgent = "claude-code" | "cursor";

/**
 * What each agent sends a stop hook on stdin, reduced to what Vouch needs.
 * Claude Code: { session_id, cwd, stop_hook_active, … }.
 * Cursor (unconfirmed against Cursor's own docs): { conversation_id, workspace_roots, status, loop_count, … };
 * a stop that wasn't a normal finish (aborted, error) is left alone.
 */
export function parseHookInput(agent: HookAgent, text: string, fallbackCwd: string): { cwd: string; session: string; skip: boolean } {
  let data: Record<string, unknown> = {};
  try {
    const v = JSON.parse(text || "{}") as unknown;
    if (v && typeof v === "object") data = v as Record<string, unknown>;
  } catch {
    // no or bad input: work from the current directory
  }
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  if (agent === "cursor") {
    const roots = Array.isArray(data.workspace_roots) ? data.workspace_roots : [];
    return {
      cwd: str(roots[0]) ?? fallbackCwd,
      session: str(data.conversation_id) ?? "cursor",
      skip: data.status !== undefined && data.status !== "completed",
    };
  }
  return { cwd: str(data.cwd) ?? fallbackCwd, session: str(data.session_id) ?? "claude-code", skip: false };
}

/**
 * The hook's answer in each agent's format, printed as the only thing on stdout.
 * Claude Code: {"decision":"block","reason"} sends Claude back to work; {"systemMessage"} shows a
 * note without blocking; {} lets it stop. Cursor: {"followup_message"} is submitted to the agent as
 * its next message; it has no way to show a note, so a note becomes nothing.
 */
export function formatHookOutput(agent: HookAgent, result: HookResult): string {
  if (agent === "cursor") return JSON.stringify(result.kind === "block" ? { followup_message: result.reason } : {});
  if (result.kind === "block") return JSON.stringify({ decision: "block", reason: result.reason });
  if (result.kind === "note") return JSON.stringify({ systemMessage: result.message });
  return "{}";
}

/** `vouch hook stop --agent …`: read the agent's input, decide, answer. Never fails the agent. */
export async function hookStop(makeCtx: (cwd: string) => Ctx, agent: HookAgent, stdin: string, fallbackCwd: string): Promise<string> {
  const input = parseHookInput(agent, stdin, fallbackCwd);
  if (input.skip) return formatHookOutput(agent, { kind: "allow" });
  try {
    return formatHookOutput(agent, await runStopHook(makeCtx(input.cwd), { cwd: input.cwd, session: input.session }));
  } catch (e) {
    return formatHookOutput(agent, { kind: "note", message: `Vouch couldn't check this work: ${(e as Error).message.split("\n")[0]}` });
  }
}
