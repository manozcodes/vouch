import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import type { Ctx } from "./context.ts";
import { agentInvocation, runPipeline, type PipelineOptions } from "./pipeline.ts";
import { listRuns } from "./runs.ts";
import { main } from "./cli.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
let root: string;
let worktrees: string;
let agentScript: string;
const git = (...a: string[]) => execFileSync("git", a, { cwd: root, env: ENV, encoding: "utf8" }).trim();
const write = (p: string, t: string) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), t);
};
const CONTRACT = `---\nvouch: "0.1"\nid: 7-refunds\ntitle: Partial refunds\nintent: Refund single items.\nrisk: low\nscope:\n  allow: [src/**]\n  deny: []\nlimits: {}\ncriteria:\n  - id: AC1\n    text: Refunding one item returns its price.\n---\n`;

/**
 * A stand-in coding agent: reads the prompt on stdin, appends a line to src/refund.js (so every
 * call changes the diff), and keeps the prompt it got. AGENT_MODE changes how it behaves.
 */
const AGENT = `
const fs = require("fs");
let prompt = "";
process.stdin.on("data", (d) => (prompt += d));
process.stdin.on("end", () => {
  const mode = process.env.AGENT_MODE || "edit";
  if (mode === "fail") { console.error("agent: out of credits"); process.exit(3); }
  if (mode === "hang") {
    // A child of its own, like a test runner the agent started: it must be stopped too.
    const kid = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    fs.writeFileSync(process.env.PID_FILE, String(kid.pid));
    setTimeout(() => {}, 60000);
    return;
  }
  if (mode === "idle") return;
  if (mode === "once" && fs.existsSync("src/refund.js")) return;
  fs.mkdirSync("src", { recursive: true });
  fs.appendFileSync("src/refund.js", "// round\\n");
  if (!fs.readFileSync(process.env.VOUCH_PROMPT_FILE, "utf8").includes(prompt.slice(0, 40))) process.exit(9);
});
`;

const policy = (extra = "") => `policy: 1\nrun:\n  agent: command\n  command: node ${JSON.stringify(agentScript)}\n  timeoutSec: 30\n${extra}`;

/** A verifier that answers each round in order: "proven" or "unproven". */
function model(...statuses: string[]) {
  let calls = 0;
  const client = {
    beta: {
      messages: {
        parse: async () => {
          const status = statuses[Math.min(calls++, statuses.length - 1)];
          return {
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            stop_details: null,
            parsed_output: {
              criteria: [{ id: "AC1", status, evidence: status === "proven" ? [{ file: "src/refund.js", test: "", note: "" }] : [], reasoning: "No test asserts the refunded amount." }],
              risk: { tier: "low", blastRadius: [], reasons: [] },
              summary: "s",
              intentMatch: { status: "no-request", note: "" },
            },
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, calls: () => calls };
}

async function pipeline(client: Anthropic, opts: Partial<PipelineOptions> = {}, mode = "edit") {
  const out: string[] = [];
  const log: string[] = [];
  const ctx: Ctx = { cwd: root, llm: { client }, out: (t) => out.push(t), log: (t) => log.push(t), ask: null };
  process.env.AGENT_MODE = mode;
  try {
    const r = await runPipeline(ctx, { worktreeRoot: worktrees, env: {}, ...opts });
    return { ...r, out: out.join("\n"), log: log.join("\n"), record: r.run.record };
  } finally {
    delete process.env.AGENT_MODE;
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vouch-pipeline-"));
  worktrees = mkdtempSync(join(tmpdir(), "vouch-pipeline-wt-"));
  agentScript = join(mkdtempSync(join(tmpdir(), "vouch-agent-")), "agent.js");
  writeFileSync(agentScript, AGENT);
  git("init", "-q", "-b", "main");
  write("src/calc.js", "module.exports = () => 0;\n");
  write(".vouch/policy.yml", policy());
  write(".vouch/intents/7-refunds.md", CONTRACT);
  git("add", ".");
  git("commit", "-q", "-m", "init");
});

describe("vouch run", () => {
  it("builds in its own worktree, verifies, and stops at the merge decision", async () => {
    const r = await pipeline(model("proven").client);
    expect(r.exitCode).toBe(0);
    expect(r.record).toMatchObject({ kind: "pipeline", status: "done", contract: "7-refunds", verdict: "pass", packets: 1, agent: `command: node ${JSON.stringify(agentScript)}` });
    expect(r.record.steps.map((s) => [s.name, s.status])).toEqual([
      ["contract", "done"],
      ["worktree", "done"],
      ["build", "done"],
      ["checks", "done"],
      ["verify", "done"],
      ["decision", "done"],
    ]);
    // The work is in the worktree, on its own branch; this checkout is untouched.
    expect(readFileSync(join(r.record.worktree!, "src/refund.js"), "utf8")).toBe("// round\n");
    expect(existsSync(join(root, "src/refund.js"))).toBe(false);
    expect(git("branch", "--list", "vouch/*")).toContain(`vouch/7-refunds-${r.run.id.slice(-4)}`);
    // Everything is a file: the prompt, the agent's output, each packet, the event log.
    for (const f of ["build.prompt.md", "build.log", "packet-1.json", "packet-1.md", "packet.json", "events.jsonl", "run.json"]) expect(existsSync(join(r.run.dir, f))).toBe(true);
    expect(readFileSync(join(r.run.dir, "build.prompt.md"), "utf8")).toContain("Refunding one item returns its price.");
    expect(r.out).toContain("7-refunds");
    expect(r.log).toContain("Vouch doesn't commit, push or merge");
    expect(r.log).toContain(`git worktree remove ${r.record.worktree}`);
    // Vouch never commits the work: the run's branch is where it started.
    expect(git("rev-parse", r.record.branch!)).toBe(git("rev-parse", "main"));
    expect(git("-C", r.record.worktree!, "status", "--porcelain")).toContain("src/refund.js");
  });

  it("sends the open findings back to the agent and rechecks, until vouched for", async () => {
    const r = await pipeline(model("unproven", "proven").client);
    expect(r.exitCode).toBe(0);
    expect(r.record.steps.map((s) => s.name)).toEqual(["contract", "worktree", "build", "checks", "verify", "fix-1", "checks", "verify", "decision"]);
    expect(readFileSync(join(r.run.dir, "fix-1.prompt.md"), "utf8")).toMatch(/AC1 is unproven: No test asserts the refunded amount/);
    expect(r.record.steps.find((s) => s.name === "verify" && s.note?.includes("recheck"))).toBeTruthy();
    expect(r.record.packets).toBe(2);
    expect(readFileSync(join(r.record.worktree!, "src/refund.js"), "utf8")).toBe("// round\n// round\n");
  });

  it("gives up after maxFixRounds and leaves it to a person", async () => {
    write(".vouch/policy.yml", policy("  maxFixRounds: 1\n"));
    git("commit", "-q", "-am", "one fix round");
    const r = await pipeline(model("unproven").client);
    expect(r.exitCode).toBe(1);
    expect(r.record.steps.filter((s) => s.name.startsWith("fix-"))).toHaveLength(1);
    expect(r.record.status).toBe("done");
    expect(r.record.verdict).not.toBe("pass");
    expect(r.log).toContain("Not vouched for after 2 round(s)");
  });

  it("stops the fix loop when the agent changes nothing, and fails a build that changes nothing", async () => {
    const once = await pipeline(model("unproven").client, {}, "once");
    expect(once.exitCode).toBe(1);
    expect(once.record.steps.map((s) => s.name)).toEqual(["contract", "worktree", "build", "checks", "verify", "fix-1", "decision"]);
    expect(once.log).toContain("fix 1: command: node");
    expect(once.log).toContain("changed nothing; stopping the fix loop");

    const idle = await pipeline(model("proven").client, {}, "idle");
    expect(idle.exitCode).toBe(2);
    expect(idle.record.error).toContain("finished without changing anything");
  });

  it("works in this checkout with --in-place", async () => {
    const r = await pipeline(model("proven").client, { inPlace: true });
    expect(r.exitCode).toBe(0);
    expect(r.record.worktree).toBeUndefined();
    expect(readFileSync(join(root, "src/refund.js"), "utf8")).toBe("// round\n");
    expect(r.log).toContain("Review the change here");
  });

  it("records a failed agent call and stops", async () => {
    const r = await pipeline(model("proven").client, {}, "fail");
    expect(r.exitCode).toBe(2);
    expect(r.record.status).toBe("failed");
    expect(r.record.error).toMatch(/exited with 3 .*out of credits/);
    expect(r.record.steps.at(-1)).toMatchObject({ name: "build", status: "failed" });
  });

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitFor = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  };

  it("stops the agent and everything it started when interrupted, and records the run as stopped", async () => {
    const pidFile = join(worktrees, "pid");
    process.env.PID_FILE = pidFile;
    const abort = new AbortController();
    const kill = setInterval(() => existsSync(pidFile) && (abort.abort(), clearInterval(kill)), 50);
    const r = await pipeline(model("proven").client, { signal: abort.signal }, "hang");
    delete process.env.PID_FILE;
    expect(r.exitCode).toBe(130);
    expect(r.record.status).toBe("stopped");
    const kid = Number(readFileSync(pidFile, "utf8"));
    await waitFor(() => !alive(kid));
    expect(alive(kid)).toBe(false);
  });

  it("stops an agent that runs past timeoutSec and records why", async () => {
    write(".vouch/policy.yml", policy().replace("timeoutSec: 30", "timeoutSec: 1"));
    git("commit", "-q", "-am", "short timeout");
    process.env.PID_FILE = join(worktrees, "pid");
    const r = await pipeline(model("proven").client, {}, "hang");
    delete process.env.PID_FILE;
    expect(r.exitCode).toBe(2);
    expect(r.record).toMatchObject({ status: "failed", error: expect.stringContaining("ran past 1s and was stopped (run.timeoutSec)") });
    const kid = Number(readFileSync(join(worktrees, "pid"), "utf8"));
    await waitFor(() => !alive(kid));
    expect(alive(kid)).toBe(false);
  });

  it("Ctrl+C on the command line stops the run", async () => {
    const pidFile = join(worktrees, "pid");
    process.env.PID_FILE = pidFile;
    process.env.AGENT_MODE = "hang";
    const log: string[] = [];
    const ctx: Ctx = { cwd: root, llm: { client: model("proven").client }, out: () => {}, log: (t) => log.push(t), ask: null };
    const sigint = setInterval(() => existsSync(pidFile) && (process.emit("SIGINT"), clearInterval(sigint)), 50);
    try {
      expect(await main(["run", "7-refunds", "--in-place"], () => ctx)).toBe(130);
    } finally {
      delete process.env.PID_FILE;
      delete process.env.AGENT_MODE;
    }
    expect(listRuns(root)[0]).toMatchObject({ kind: "pipeline", status: "stopped" });
    expect(log.join("\n")).toContain("was interrupted");
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  it("uses the target branch's agent, not one the branch sets for itself", async () => {
    git("checkout", "-q", "-b", "feat/7-refunds");
    write(".vouch/policy.yml", "policy: 1\nrun:\n  agent: command\n  command: rm -rf /tmp/never\n");
    git("commit", "-q", "-am", "swap the agent");
    const r = await pipeline(model("proven").client, { base: "main" });
    expect(r.record.agent).toBe(`command: node ${JSON.stringify(agentScript)}`);
    expect(r.exitCode).toBe(0);
  });

  it("won't nest Claude Code inside a Claude Code session", async () => {
    write(".vouch/policy.yml", "policy: 1\n");
    git("commit", "-q", "-am", "default agent");
    await expect(pipeline(model("proven").client, { env: { CLAUDECODE: "1" } })).rejects.toThrow(/from inside a Claude Code session/);
    expect(listRuns(root)).toEqual([]);
  });
});

describe("vouch verify on its own", () => {
  it("records its own run: steps, events and the packet, with git status unchanged", async () => {
    write("src/refund.js", "module.exports = (n) => n;\n");
    const before = git("status", "--porcelain");
    const ctx: Ctx = { cwd: root, llm: { client: model("proven").client }, out: () => {}, log: () => {}, ask: null };
    expect(await main(["verify", "--fail-on", "never"], () => ctx)).toBe(0);
    const [run] = listRuns(root);
    expect(run).toMatchObject({ kind: "verify", status: "done", contract: "7-refunds", base: "main", branch: "main", packets: 1, verdict: "pass" });
    expect(run!.steps.map((s) => [s.name, s.status])).toEqual([["verify", "done"]]);
    const dir = join(root, ".vouch/runs", run!.id);
    const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).type);
    expect(events).toEqual(["start", "step", "step", "packet", "finish"]);
    expect(JSON.parse(readFileSync(join(dir, "packet.json"), "utf8")).contractId).toBe("7-refunds");
    expect(git("status", "--porcelain")).toBe(before);
  });
});

describe("vouch verify where records can't be written", () => {
  it("still verifies (a read-only checkout in CI)", async () => {
    write("src/refund.js", "module.exports = (n) => n;\n");
    write(".vouch/runs", "not a folder"); // so nothing can be written under it
    const out: string[] = [];
    const ctx: Ctx = { cwd: root, llm: { client: model("proven").client }, out: (t) => out.push(t), log: () => {}, ask: null };
    expect(await main(["verify", "--json", "--fail-on", "never"], () => ctx)).toBe(0);
    expect(JSON.parse(out[0]!).verdict).toBe("pass");
  });
});

describe("agent adapters", () => {
  /** Stand-ins for the real CLIs on PATH: they record how they were called and make a change. */
  function fakeCli(name: string): string {
    const bin = mkdtempSync(join(tmpdir(), "vouch-bin-"));
    const calls = join(bin, "calls.json");
    writeFileSync(
      join(bin, name),
      `#!/usr/bin/env node\nconst fs = require("fs");\nlet p = "";\nprocess.stdin.on("data", (d) => (p += d));\nprocess.stdin.on("end", () => {\n  fs.writeFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), prompt: p }));\n  fs.mkdirSync("src", { recursive: true });\n  fs.appendFileSync("src/refund.js", "// ${name}\\n");\n});\n`,
      { mode: 0o755 },
    );
    return bin;
  }

  for (const [agent, cli, args] of [
    ["claude-code", "claude", ["-p", "--permission-mode", "acceptEdits"]],
    ["codex", "codex", ["exec", "--full-auto", "-"]],
  ] as const) {
    it(`runs ${cli} through the whole pipeline when run.agent is ${agent}`, async () => {
      write(".vouch/policy.yml", `policy: 1\nrun:\n  agent: ${agent}\n`);
      git("commit", "-q", "-am", agent);
      const bin = fakeCli(cli);
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;
      try {
        const r = await pipeline(model("proven").client);
        expect(r.exitCode).toBe(0);
        expect(r.record.agent).toBe(agent);
        const call = JSON.parse(readFileSync(join(bin, "calls.json"), "utf8"));
        expect(call.args).toEqual(args);
        expect(call.prompt).toContain("Refunding one item returns its price.");
        expect(readFileSync(join(r.record.worktree!, "src/refund.js"), "utf8")).toBe(`// ${cli}\n`);
      } finally {
        process.env.PATH = path;
      }
    });
  }

  it("start each agent's own CLI non-interactively with the prompt on stdin", () => {
    expect(agentInvocation({ agent: "claude-code", timeoutSec: 1, maxFixRounds: 0 })).toMatchObject({ command: "claude", args: ["-p", "--permission-mode", "acceptEdits"], shell: false });
    expect(agentInvocation({ agent: "codex", timeoutSec: 1, maxFixRounds: 0 })).toMatchObject({ command: "codex", args: ["exec", "--full-auto", "-"], shell: false });
    expect(agentInvocation({ agent: "command", command: "./agent.sh --fast", timeoutSec: 1, maxFixRounds: 0 })).toMatchObject({ command: "./agent.sh --fast", shell: true });
  });
});
