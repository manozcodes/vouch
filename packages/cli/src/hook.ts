import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ProofPacket } from "@vouchdev/spec";
import { pickContract, verify } from "./commands.ts";
import type { Ctx } from "./context.ts";
import { LocalRepo, VOUCH_DIR } from "./repo.ts";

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

interface SessionState {
  rounds: number;
  lastDiffHash?: string;
  lastVerdict?: string;
  nudged?: boolean;
  updated: string;
}
interface HookState {
  sessions: Record<string, SessionState>;
}

export const MAX_ROUNDS = 3;
const WEEK = 7 * 86_400_000;

function statePath(repo: LocalRepo): string {
  return repo.path(VOUCH_DIR, ".cache", "hook-state.json");
}

function readState(repo: LocalRepo): HookState {
  try {
    return JSON.parse(readFileSync(statePath(repo), "utf8")) as HookState;
  } catch {
    return { sessions: {} };
  }
}

function writeState(repo: LocalRepo, state: HookState, now: Date): void {
  // Forget sessions untouched for a week so the file stays small.
  for (const [k, s] of Object.entries(state.sessions)) if (now.getTime() - Date.parse(s.updated) > WEEK) delete state.sessions[k];
  const p = statePath(repo);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(state, null, 2)}\n`);
}

export interface StopHookInput {
  /** Where the agent works. */
  cwd: string;
  /** The agent's session or conversation id: rounds are counted per session. */
  session: string;
  maxRounds?: number;
  now?: Date;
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

  const state = readState(repo);
  const s: SessionState = (state.sessions[input.session] ??= { rounds: 0, updated: now.toISOString() });
  s.updated = now.toISOString();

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

    const { packet } = await verify(ctx, { testContextKb: 24, json: false, failOn: "never", recheck: s.rounds > 0 });
    s.rounds++;
    s.lastDiffHash = hash;
    s.lastVerdict = packet.verdict;

    if (packet.verdict === "pass") {
      return { kind: "note", message: `Vouch: vouched for (${packet.criteria.length}/${packet.criteria.length} criteria proven)${packet.outcome ? `; merge decision: ${packet.outcome.decision}` : ""}.` };
    }
    return { kind: "block", reason: blockReason(packet, s.rounds, maxRounds) };
  } catch (e) {
    // Credentials, a nested session, a network error: report it, never trap the agent.
    return { kind: "note", message: `Vouch couldn't check this work: ${(e as Error).message.split("\n")[0]}` };
  } finally {
    writeState(repo, state, now);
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
