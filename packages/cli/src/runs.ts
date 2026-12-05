import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProofPacket } from "@vouchdev/spec";
import { VOUCH_DIR } from "./repo.ts";

/**
 * Run records: everything Vouch does is written down as files, one folder per run.
 *
 *   .vouch/runs/<id>/run.json       what the run is, its steps and where it stands
 *   .vouch/runs/<id>/events.jsonl   an append-only log of what happened, in order
 *   .vouch/runs/<id>/packet-<n>.json  each Proof Packet the run produced (packet.json is the last)
 *   .vouch/runs/<id>/*.log, *.md    agent output, prompts, rendered packets
 *
 * A `vouch verify`, a Stop hook session and a `vouch run` pipeline each get a record. Nothing
 * reads state from anywhere else, so `vouch run status` (or `cat`) shows exactly what happened.
 * The folder ignores itself in git: no tracked file changes when it is created.
 */
export const RUNS = "runs";
const RECORD_VERSION = 1;

export type RunKind = "verify" | "hook" | "pipeline";
export type RunStatus = "running" | "done" | "failed" | "stopped";
export type StepStatus = "running" | "done" | "failed" | "skipped";

export interface RunStep {
  name: string;
  status: StepStatus;
  startedAt: string;
  endedAt?: string;
  note?: string;
}

/** What a Stop hook session remembers between the agent's attempts to stop. */
export interface HookState {
  session: string;
  rounds: number;
  lastDiffHash?: string;
  lastVerdict?: string;
  nudged?: boolean;
}

export interface RunRecord {
  version: typeof RECORD_VERSION;
  id: string;
  kind: RunKind;
  status: RunStatus;
  startedAt: string;
  updatedAt: string;
  contract?: string;
  base?: string;
  branch?: string;
  /** The git worktree the run works in, when it isn't the repository itself. */
  worktree?: string;
  /** Agent CLI the pipeline hands work to. */
  agent?: string;
  /** Packets written so far. */
  packets: number;
  verdict?: string;
  outcome?: string;
  error?: string;
  steps: RunStep[];
  hook?: HookState;
}

export const runsDir = (root: string) => join(root, VOUCH_DIR, RUNS);

function ensureRunsDir(root: string): string {
  const dir = runsDir(root);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "# Vouch run records: local working state, never committed.\n*\n");
  return dir;
}

/** Sortable and unique: 20261205-224501-a3f9. */
export function newRunId(now = new Date()): string {
  const t = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${t}-${randomBytes(2).toString("hex")}`;
}

export class Run {
  private constructor(
    readonly root: string,
    readonly record: RunRecord,
    private readonly now: () => Date,
    /** Never fail the work because the record couldn't be written (a read-only checkout in CI). */
    private readonly bestEffort = false,
  ) {}

  private write(work: () => void): void {
    try {
      work();
    } catch (e) {
      if (!this.bestEffort) throw e;
    }
  }

  get id(): string {
    return this.record.id;
  }

  get dir(): string {
    return join(runsDir(this.root), this.record.id);
  }

  /** Start a new record (or, for a fixed id like a hook session's, reopen it). */
  static start(root: string, init: { kind: RunKind; id?: string; contract?: string; now?: () => Date; bestEffort?: boolean }): Run {
    const now = init.now ?? (() => new Date());
    if (init.id) {
      const existing = Run.open(root, init.id, now);
      if (existing) return existing;
    }
    const at = now().toISOString();
    const run = new Run(
      root,
      {
        version: RECORD_VERSION,
        id: init.id ?? newRunId(now()),
        kind: init.kind,
        status: "running",
        startedAt: at,
        updatedAt: at,
        ...(init.contract ? { contract: init.contract } : {}),
        packets: 0,
        steps: [],
      },
      now,
      init.bestEffort,
    );
    run.save();
    run.event("start", { kind: init.kind, ...(init.contract ? { contract: init.contract } : {}) });
    return run;
  }

  static open(root: string, id: string, now: () => Date = () => new Date()): Run | undefined {
    const record = readRecord(join(runsDir(root), id));
    return record ? new Run(root, record, now) : undefined;
  }

  /** Merge fields into the record and save it. */
  update(fields: Partial<Omit<RunRecord, "version" | "id" | "steps">>): void {
    Object.assign(this.record, fields);
    this.save();
  }

  save(): void {
    this.record.updatedAt = this.now().toISOString();
    this.write(() => {
      ensureRunsDir(this.root);
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, "run.json"), `${JSON.stringify(this.record, null, 2)}\n`);
    });
  }

  event(type: string, data: Record<string, unknown> = {}): void {
    this.write(() => {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(join(this.dir, "events.jsonl"), `${JSON.stringify({ at: this.now().toISOString(), type, ...data })}\n`);
    });
  }

  /** A file in the run's folder (agent output, a prompt, a rendered packet). */
  file(name: string, text?: string): string {
    const p = join(this.dir, name);
    this.write(() => {
      mkdirSync(this.dir, { recursive: true });
      if (text !== undefined) writeFileSync(p, text);
    });
    return p;
  }

  beginStep(name: string): RunStep {
    const step: RunStep = { name, status: "running", startedAt: this.now().toISOString() };
    this.record.steps.push(step);
    this.event("step", { step: name, status: "running" });
    this.save();
    return step;
  }

  endStep(step: RunStep, status: Exclude<StepStatus, "running">, note?: string): void {
    step.status = status;
    step.endedAt = this.now().toISOString();
    if (note) step.note = note;
    this.event("step", { step: step.name, status, ...(note ? { note } : {}) });
    this.save();
  }

  /** Run `work` as a named step: recorded as done, or failed with the error, which is rethrown. */
  async step<T>(name: string, work: (step: RunStep) => Promise<T> | T, note?: (result: T) => string | undefined): Promise<T> {
    const step = this.beginStep(name);
    try {
      const result = await work(step);
      if (step.status === "running") this.endStep(step, "done", note?.(result));
      return result;
    } catch (e) {
      if (step.status === "running") this.endStep(step, "failed", (e as Error).message.split("\n")[0]);
      throw e;
    }
  }

  writePacket(packet: ProofPacket): string {
    this.record.packets++;
    const text = `${JSON.stringify(packet, null, 2)}\n`;
    this.file(`packet-${this.record.packets}.json`, text);
    this.file("packet.json", text);
    this.update({ contract: packet.contractId, verdict: packet.verdict, ...(packet.outcome ? { outcome: packet.outcome.decision } : {}) });
    this.event("packet", { n: this.record.packets, verdict: packet.verdict, ...(packet.outcome ? { outcome: packet.outcome.decision } : {}) });
    return join(this.dir, `packet-${this.record.packets}.json`);
  }

  /** The last packet this run wrote. */
  packet(): ProofPacket | undefined {
    return readJson<ProofPacket>(join(this.dir, "packet.json"));
  }

  finish(status: Exclude<RunStatus, "running">, error?: string): void {
    for (const s of this.record.steps) if (s.status === "running") this.endStep(s, status === "done" ? "done" : "failed");
    this.update({ status, ...(error ? { error } : {}) });
    this.event("finish", { status, ...(error ? { error } : {}) });
  }
}

function readJson<T>(p: string): T | undefined {
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function readRecord(dir: string): RunRecord | undefined {
  const r = readJson<RunRecord>(join(dir, "run.json"));
  return r && r.version === RECORD_VERSION && typeof r.id === "string" ? r : undefined;
}

/** Every readable run record, most recently updated first. */
export function listRuns(root: string): RunRecord[] {
  const dir = runsDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((d) => !d.startsWith("."))
    .map((d) => readRecord(join(dir, d)))
    .filter((r): r is RunRecord => Boolean(r))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
}

/** A run by id, unique id prefix, or "latest". */
export function findRun(root: string, ref: string): RunRecord {
  const all = listRuns(root);
  if (ref === "latest") {
    if (!all[0]) throw new Error("No runs yet. Start one with: vouch run <contract> (vouch verify and the Stop hook record runs too).");
    return all[0];
  }
  const hits = all.filter((r) => r.id === ref || r.id.startsWith(ref));
  const exact = hits.find((r) => r.id === ref);
  if (exact) return exact;
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) throw new Error(`"${ref}" matches ${hits.length} runs: ${hits.slice(0, 5).map((r) => r.id).join(", ")}. Give more of the id.`);
  throw new Error(`No run "${ref}" in ${VOUCH_DIR}/${RUNS}/. See them with: vouch run status`);
}

/**
 * The newest packet Vouch wrote, for one contract or any. From the run records; repositories
 * that verified before run records existed still have theirs in .vouch/.cache/packets.
 */
export function latestPacket(root: string, contractId?: string): ProofPacket | undefined {
  for (const r of listRuns(root)) {
    if (!r.packets || (contractId && r.contract !== contractId)) continue;
    const p = readJson<ProofPacket>(join(runsDir(root), r.id, "packet.json"));
    if (p && (!contractId || p.contractId === contractId)) return p;
  }
  const legacy = join(root, VOUCH_DIR, ".cache", "packets");
  if (!existsSync(legacy)) return undefined;
  const files = readdirSync(legacy)
    .filter((f) => f.endsWith(".json") && (!contractId || f === `${contractId}.json`))
    .sort((a, b) => statSync(join(legacy, b)).mtimeMs - statSync(join(legacy, a)).mtimeMs);
  return files[0] ? readJson<ProofPacket>(join(legacy, files[0])) : undefined;
}

const DAY = 86_400_000;

/**
 * Keep the folder small: forget hook sessions untouched for a week and finished verify runs
 * past the newest 50. Pipeline runs are kept until removed by hand: they point at a worktree.
 */
export function pruneRuns(root: string, now = new Date()): string[] {
  const removed: string[] = [];
  let verifies = 0;
  for (const r of listRuns(root)) {
    const age = now.getTime() - Date.parse(r.updatedAt);
    const drop = (r.kind === "hook" && age > 7 * DAY) || (r.kind === "verify" && r.status !== "running" && ++verifies > 50);
    if (!drop) continue;
    rmSync(join(runsDir(root), r.id), { recursive: true, force: true });
    removed.push(r.id);
  }
  return removed;
}

// ---- vouch run status ---------------------------------------------------------------------------

const ICON: Record<string, string> = { running: "…", done: "✓", failed: "✗", skipped: "–", stopped: "■" };

function ago(iso: string, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

function took(step: RunStep): string {
  if (!step.endedAt) return "";
  const s = Math.round((Date.parse(step.endedAt) - Date.parse(step.startedAt)) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** The newest runs, one line each. */
export function renderRunList(runs: RunRecord[], now = new Date(), limit = 15): string {
  if (!runs.length) return "No runs yet. Start one with: vouch run <contract> (vouch verify and the Stop hook record runs too).";
  const rows = runs.slice(0, limit).map((r) => {
    const result = [r.verdict, r.outcome].filter(Boolean).join(" → ");
    return `${ICON[r.status] ?? "?"} ${r.id.padEnd(22)} ${r.kind.padEnd(8)} ${(r.contract ?? "").padEnd(24)} ${r.status.padEnd(7)} ${result.padEnd(20)} ${ago(r.updatedAt, now)}`;
  });
  const more = runs.length > limit ? `\n(${runs.length - limit} older; vouch run status <id> shows any one)` : "";
  return `  ${"id".padEnd(22)} ${"kind".padEnd(8)} ${"contract".padEnd(24)} ${"status".padEnd(7)} ${"verdict → outcome".padEnd(20)} updated\n${rows.join("\n")}${more}`;
}

/** One run in full: where it is, each step, and what to do next. */
export function renderRun(root: string, r: RunRecord, now = new Date()): string {
  const lines = [
    `Run ${r.id} (${r.kind}) · ${r.status}${r.error ? `: ${r.error}` : ""} · started ${ago(r.startedAt, now)}`,
    ...(r.contract ? [`  contract:  ${r.contract}`] : []),
    ...(r.agent ? [`  agent:     ${r.agent}`] : []),
    ...(r.worktree ? [`  worktree:  ${r.worktree}${r.branch ? ` (branch ${r.branch})` : ""}`] : r.branch ? [`  branch:    ${r.branch}`] : []),
    ...(r.verdict ? [`  verdict:   ${r.verdict}${r.outcome ? ` · merge decision: ${r.outcome}` : ""}`] : []),
    ...(r.hook ? [`  hook:      session ${r.hook.session}, ${r.hook.rounds} round(s)${r.hook.lastVerdict ? `, last verdict ${r.hook.lastVerdict}` : ""}`] : []),
    `  record:    ${join(runsDir(root), r.id)}`,
    "",
    "Steps:",
    ...(r.steps.length ? r.steps.map((s) => `  ${ICON[s.status] ?? "?"} ${s.name.padEnd(18)} ${took(s).padStart(6)}  ${s.note ?? ""}`.trimEnd()) : ["  (none yet)"]),
  ];
  if (r.packets) lines.push("", `Last packet: ${join(runsDir(root), r.id, "packet.json")}`);
  return lines.join("\n");
}
