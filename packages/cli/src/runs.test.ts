import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { ProofPacket } from "@vouchdev/spec";
import { main } from "./cli.ts";
import type { Ctx } from "./context.ts";
import { findRun, latestPacket, listRuns, newRunId, pruneRuns, renderRun, renderRunList, Run, runsDir } from "./runs.ts";

let root: string;
const packet = (contractId: string, verdict = "pass") => ({ contractId, verdict, criteria: [] }) as unknown as ProofPacket;
let t = Date.parse("2026-12-05T10:00:00Z");
const clock = () => new Date((t += 1000));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vouch-runs-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
});

describe("run records", () => {
  it("write a record, an event log and packets as files, in a folder git ignores", async () => {
    const run = Run.start(root, { kind: "verify", contract: "7-refunds", now: clock });
    await run.step("verify", () => "ok", () => "verdict pass");
    run.writePacket(packet("7-refunds"));
    run.finish("done");

    const record = JSON.parse(readFileSync(join(run.dir, "run.json"), "utf8"));
    expect(record).toMatchObject({ version: 1, kind: "verify", status: "done", contract: "7-refunds", verdict: "pass", packets: 1 });
    expect(record.steps).toEqual([expect.objectContaining({ name: "verify", status: "done", note: "verdict pass" })]);
    const events = readFileSync(join(run.dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).type);
    expect(events).toEqual(["start", "step", "step", "packet", "finish"]);
    expect(existsSync(join(run.dir, "packet-1.json"))).toBe(true);
    // The folder ignores itself: nothing shows up in git status, and no tracked file was edited.
    expect(readFileSync(join(runsDir(root), ".gitignore"), "utf8")).toContain("*");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" })).toBe("");
  });

  it("record a failed step with its error and rethrow it", async () => {
    const run = Run.start(root, { kind: "pipeline", now: clock });
    await expect(run.step("build", () => Promise.reject(new Error("agent exited with 3\nmore")))).rejects.toThrow("agent exited");
    expect(run.record.steps[0]).toMatchObject({ name: "build", status: "failed", note: "agent exited with 3" });
  });

  it("reopen a fixed id, so a Stop hook session keeps its rounds", () => {
    const a = Run.start(root, { kind: "hook", id: "hook-abc", now: clock });
    a.update({ hook: { session: "s1", rounds: 2 } });
    expect(Run.start(root, { kind: "hook", id: "hook-abc", now: clock }).record.hook).toEqual({ session: "s1", rounds: 2 });
  });

  it("find the newest packet for a contract, falling back to the old .cache/packets", () => {
    mkdirSync(join(root, ".vouch/.cache/packets"), { recursive: true });
    writeFileSync(join(root, ".vouch/.cache/packets/old.json"), JSON.stringify(packet("old", "fail")));
    expect(latestPacket(root, "old")?.verdict).toBe("fail");
    Run.start(root, { kind: "verify", now: clock }).writePacket(packet("7-refunds", "attention"));
    Run.start(root, { kind: "verify", now: clock }).writePacket(packet("7-refunds", "pass"));
    Run.start(root, { kind: "verify", now: clock }).writePacket(packet("8-other", "fail"));
    expect(latestPacket(root, "7-refunds")?.verdict).toBe("pass");
    expect(latestPacket(root)?.contractId).toBe("8-other");
    expect(latestPacket(root, "9-none")).toBeUndefined();
  });

  it("find a run by id, unique prefix or 'latest'", () => {
    const a = Run.start(root, { kind: "verify", id: "20261205-100000-aaaa", now: clock });
    Run.start(root, { kind: "verify", id: "20261205-100000-aabb", now: clock });
    const c = Run.start(root, { kind: "pipeline", id: "20261205-110000-cccc", now: clock });
    expect(findRun(root, "latest").id).toBe(c.id);
    expect(findRun(root, "20261205-11").id).toBe(c.id);
    expect(findRun(root, a.id).id).toBe(a.id);
    expect(() => findRun(root, "20261205-100000-a")).toThrow(/matches 2 runs/);
    expect(() => findRun(root, "nope")).toThrow(/No run "nope"/);
  });

  it("forget hook sessions after a week and verify runs past the newest 50, but keep pipeline runs", () => {
    t = Date.parse("2026-11-01T00:00:00Z");
    Run.start(root, { kind: "hook", id: "hook-old", now: clock });
    Run.start(root, { kind: "pipeline", id: "pipe-old", now: clock }).finish("done");
    for (let i = 0; i < 52; i++) Run.start(root, { kind: "verify", now: clock }).finish("done");
    const removed = pruneRuns(root, new Date("2026-12-05T00:00:00Z"));
    expect(removed).toContain("hook-old");
    expect(removed).toHaveLength(3);
    expect(listRuns(root).some((r) => r.id === "pipe-old")).toBe(true);
    expect(listRuns(root).filter((r) => r.kind === "verify")).toHaveLength(50);
  });

  it("render a list and one run's steps", async () => {
    const run = Run.start(root, { kind: "pipeline", contract: "7-refunds", now: clock });
    run.update({ worktree: "/w/7", branch: "vouch/7-refunds-ab12", agent: "codex" });
    await run.step("build", () => 1, () => "exit 0 in 4s");
    run.finish("done");
    const now = new Date(t + 120_000);
    expect(renderRunList(listRuns(root), now)).toMatch(/✓ \S+\s+pipeline\s+7-refunds\s+done\s+2m ago/);
    const one = renderRun(root, run.record, now);
    expect(one).toContain("worktree:  /w/7 (branch vouch/7-refunds-ab12)");
    expect(one).toContain("agent:     codex");
    expect(one).toMatch(/✓ build\s+\d+s\s+exit 0 in 4s/);
    expect(renderRunList([])).toMatch(/No runs yet/);
  });

  it("make sortable ids", () => {
    expect(newRunId(new Date("2026-12-05T22:45:01Z"))).toMatch(/^20261205-224501-[0-9a-f]{4}$/);
  });
});

describe("vouch run status", () => {
  const cli = async (...argv: string[]) => {
    const out: string[] = [];
    const log: string[] = [];
    const ctx: Ctx = { cwd: root, llm: {}, out: (s) => out.push(s), log: (s) => log.push(s), ask: null };
    const code = await main(argv, () => ctx);
    return { code, out: out.join("\n"), log: log.join("\n") };
  };

  it("lists runs, shows one, and prints JSON", async () => {
    expect((await cli("run", "status")).out).toMatch(/No runs yet\. Start one with: vouch run <contract>/);
    // "latest" before any run: the same answer, not an error.
    const none = await cli("run", "status", "latest");
    expect(none.code).toBe(0);
    expect(none.out).toMatch(/No runs yet/);
    expect((await cli("run", "status", "latest", "--json")).out).toBe("null");
    const run = Run.start(root, { kind: "verify", contract: "7-refunds", now: clock });
    run.finish("done");
    expect((await cli("run", "status")).out).toContain(run.id);
    expect((await cli("run", "status", "latest")).out).toContain(`Run ${run.id} (verify) · done`);
    expect(JSON.parse((await cli("run", "status", run.id, "--json")).out).id).toBe(run.id);
    expect((await cli("run", "status", run.id.slice(0, 12))).out).toContain(`Run ${run.id}`);
    expect(JSON.parse((await cli("run", "status", "--json")).out).map((r: { id: string }) => r.id)).toEqual([run.id]);
    const missing = await cli("run", "status", "nope");
    expect(missing.code).toBe(2);
    expect(missing.log).toMatch(/No run "nope"/);
  });

  it("has its own help", async () => {
    const help = await cli("run", "--help");
    expect(help.out).toContain("vouch run <contract> [--base main] [--in-place]");
    expect(help.out).toContain("vouch run status [id] [--json]");
  });
});
