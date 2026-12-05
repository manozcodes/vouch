import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import type { Ctx } from "./context.ts";
import { agentInvocation, runPipeline, type PipelineOptions } from "./pipeline.ts";
import { listRuns } from "./runs.ts";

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
  if (mode === "hang") { setTimeout(() => {}, 60000); return; }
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

  it("stops the agent and records the run as stopped when interrupted", async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 500);
    const r = await pipeline(model("proven").client, { signal: abort.signal }, "hang");
    expect(r.exitCode).toBe(130);
    expect(r.record.status).toBe("stopped");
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

describe("agent adapters", () => {
  it("start each agent's own CLI non-interactively with the prompt on stdin", () => {
    expect(agentInvocation({ agent: "claude-code", timeoutSec: 1, maxFixRounds: 0 })).toMatchObject({ command: "claude", args: ["-p", "--permission-mode", "acceptEdits"], shell: false });
    expect(agentInvocation({ agent: "codex", timeoutSec: 1, maxFixRounds: 0 })).toMatchObject({ command: "codex", args: ["exec", "--full-auto", "-"], shell: false });
    expect(agentInvocation({ agent: "command", command: "./agent.sh --fast", timeoutSec: 1, maxFixRounds: 0 })).toMatchObject({ command: "./agent.sh --fast", shell: true });
  });
});
