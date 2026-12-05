import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import type { Ctx } from "./context.ts";
import { formatHookOutput, hookRunId, hookStop, parseHookInput, runStopHook } from "./hook.ts";
import { HOOK_COMMAND, installClaudeCode, installCursor } from "./hook-install.ts";
import { LocalRepo } from "./repo.ts";
import { existsSync, readFileSync } from "node:fs";
import { main } from "./cli.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
let root: string;
const git = (...a: string[]) => execFileSync("git", a, { cwd: root, env: ENV, encoding: "utf8" }).trim();
const write = (p: string, t: string) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), t);
};
const CONTRACT = `---\nvouch: "0.1"\nid: 7-refunds\ntitle: Partial refunds\nintent: Refund single items.\nrisk: low\nscope:\n  allow: [src/**]\n  deny: []\nlimits: {}\ncriteria:\n  - id: AC1\n    text: Refunding one item returns its price.\n---\n`;

/** A model that answers in order and counts its calls; `null` makes a call fail. */
function model(...outputs: (unknown | null)[]) {
  let calls = 0;
  const client = {
    beta: {
      messages: {
        parse: async () => {
          calls++;
          const out = outputs.shift();
          if (out === null) throw new Error("401 invalid x-api-key");
          if (out === undefined) throw new Error("unexpected model call");
          return { model: "claude-opus-5-5", stop_reason: "end_turn", stop_details: null, parsed_output: out, usage: { input_tokens: 1, output_tokens: 1 } };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, calls: () => calls };
}
const verdict = (status: string) => ({
  criteria: [{ id: "AC1", status, evidence: [], reasoning: "No test asserts the refunded amount." }],
  risk: { tier: "low", blastRadius: [], reasons: [] },
  summary: "s",
  intentMatch: { status: "no-request", note: "" },
});
const ctxFor = (client: Anthropic): Ctx => ({ cwd: root, llm: { client }, out: () => {}, log: () => {}, ask: null });
const hook = (client: Anthropic, session = "s1") => runStopHook(ctxFor(client), { cwd: root, session });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vouch-hook-"));
  git("init", "-q", "-b", "main");
  write("src/refund.ts", "export const refund = () => 0;\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
});

describe("the Stop hook", () => {
  it("does nothing outside a git repository or where Vouch isn't set up", async () => {
    const m = model();
    expect(await runStopHook(ctxFor(m.client), { cwd: mkdtempSync(join(tmpdir(), "not-git-")), session: "s" })).toEqual({ kind: "allow" });
    expect(await hook(m.client)).toEqual({ kind: "allow" });
    expect(m.calls()).toBe(0);
  });

  it("nudges once, and never blocks, when there's no contract", async () => {
    mkdirSync(join(root, ".vouch/intents"), { recursive: true });
    const m = model();
    const first = await hook(m.client);
    expect(first.kind).toBe("note");
    expect(first.kind === "note" && first.message).toContain("has no Intent Contract");
    expect(await hook(m.client)).toEqual({ kind: "allow" }); // once per session
    expect((await hook(m.client, "another session")).kind).toBe("note");
    // Several contracts, none named in the branch: say how to name one, not that there's none.
    write(".vouch/intents/1-a.md", CONTRACT.replace("7-refunds", "1-a"));
    write(".vouch/intents/2-b.md", CONTRACT.replace("7-refunds", "2-b"));
    const several = await hook(m.client, "third session");
    expect(several.kind === "note" && several.message).toContain("can't tell which Intent Contract this work is for. Put the contract's id");
    expect(m.calls()).toBe(0);
  });

  describe("with a contract", () => {
    beforeEach(() => {
      write(".vouch/intents/7-refunds.md", CONTRACT);
      git("add", ".");
      git("commit", "-q", "-m", "contract");
      git("checkout", "-q", "-b", "feat/7-refunds");
    });

    it("lets the agent stop when there's nothing to check", async () => {
      const m = model();
      expect(await hook(m.client)).toEqual({ kind: "allow" });
      expect(m.calls()).toBe(0);
    });

    it("sends the agent back with the open findings, checks again only when the diff changed, and stops after 3 rounds", async () => {
      write("src/refund.ts", "export const refund = (n = 1) => n;\n");
      const m = model(verdict("unproven"), verdict("weak"), verdict("unproven"));
      const first = await hook(m.client);
      expect(first.kind).toBe("block");
      const reason = first.kind === "block" ? first.reason : "";
      expect(reason).toContain("isn't vouched for yet (verdict: attention; round 1 of 3)");
      expect(reason).toContain("- AC1 is unproven: No test asserts the refunded amount. Add or fix a test in this change that would fail if AC1 were broken.");
      expect(reason).toContain("don't weaken the contract");

      // Stopping again without changing anything: no new model call, and no block.
      const same = await hook(m.client);
      expect(same.kind).toBe("note");
      expect(m.calls()).toBe(1);

      write("src/refund.ts", "export const refund = (n = 2) => n;\n");
      expect((await hook(m.client)).kind).toBe("block"); // round 2
      write("src/refund.ts", "export const refund = (n = 3) => n;\n");
      expect((await hook(m.client)).kind).toBe("block"); // round 3
      write("src/refund.ts", "export const refund = (n = 4) => n;\n");
      const fourth = await hook(m.client);
      expect(fourth.kind).toBe("note");
      expect(fourth.kind === "note" && fourth.message).toContain("still not vouched for after 3 rounds");
      expect(m.calls()).toBe(3);

      // The session is one run record: its rounds, each verify step and each packet.
      const record = JSON.parse(readFileSync(join(root, ".vouch/runs", hookRunId("s1"), "run.json"), "utf8"));
      expect(record).toMatchObject({ kind: "hook", status: "failed", packets: 3, hook: { session: "s1", rounds: 3, lastVerdict: "attention" } });
      expect(record.steps.map((s: { name: string }) => s.name)).toEqual(["verify", "verify", "verify"]);
    });

    it("lets the agent stop once the change is vouched for", async () => {
      write("src/refund.ts", "export const refund = (n = 1) => n;\n");
      const m = model(verdict("proven"));
      const r = await hook(m.client);
      expect(r).toEqual({ kind: "note", message: expect.stringMatching(/^Vouch: vouched for \(1\/1 criteria proven\); merge decision: \w+\.$/) });
    });

    it("never traps the agent when the check itself fails", async () => {
      write("src/refund.ts", "export const refund = (n = 1) => n;\n");
      const m = model(null);
      const r = await hook(m.client);
      expect(r.kind).toBe("note");
      expect(r.kind === "note" && r.message).toMatch(/^Vouch couldn't check this work: /);
      const record = JSON.parse(readFileSync(join(root, ".vouch/runs", hookRunId("s1"), "run.json"), "utf8"));
      expect(record).toMatchObject({ kind: "hook", status: "failed", error: expect.stringContaining("credentials") });
    });

    it("keeps the round count of a session started before run records existed", async () => {
      write(".vouch/.cache/hook-state.json", JSON.stringify({ sessions: { s1: { rounds: 3, lastVerdict: "attention", updated: "2026-12-05T00:00:00Z" } } }));
      write("src/refund.ts", "export const refund = (n = 1) => n;\n");
      const m = model();
      const r = await hook(m.client);
      expect(r.kind === "note" && r.message).toContain("still not vouched for after 3 rounds");
      expect(m.calls()).toBe(0);
    });
  });
});

describe("agent adapters", () => {
  it("read each agent's stop input", () => {
    expect(parseHookInput("claude-code", JSON.stringify({ session_id: "abc", cwd: "/repo", stop_hook_active: true }), "/fallback")).toEqual({ cwd: "/repo", session: "abc", skip: false });
    expect(parseHookInput("cursor", JSON.stringify({ conversation_id: "c1", workspace_roots: ["/w"], status: "completed", loop_count: 0 }), "/f")).toEqual({ cwd: "/w", session: "c1", skip: false });
    expect(parseHookInput("cursor", JSON.stringify({ status: "aborted" }), "/f").skip).toBe(true); // the person stopped it: leave it alone
    expect(parseHookInput("claude-code", "not json", "/f")).toEqual({ cwd: "/f", session: "claude-code", skip: false });
  });

  it("answer in each agent's format", () => {
    expect(JSON.parse(formatHookOutput("claude-code", { kind: "block", reason: "fix AC1" }))).toEqual({ decision: "block", reason: "fix AC1" });
    expect(JSON.parse(formatHookOutput("claude-code", { kind: "note", message: "vouched" }))).toEqual({ systemMessage: "vouched" });
    expect(formatHookOutput("claude-code", { kind: "allow" })).toBe("{}");
    expect(JSON.parse(formatHookOutput("cursor", { kind: "block", reason: "fix AC1" }))).toEqual({ followup_message: "fix AC1" });
    expect(formatHookOutput("cursor", { kind: "note", message: "x" })).toBe("{}");
  });

  it("run end to end from the agent's JSON, with nothing but the answer on stdout", async () => {
    write(".vouch/intents/7-refunds.md", CONTRACT);
    git("add", ".");
    git("commit", "-q", "-m", "contract");
    git("checkout", "-q", "-b", "feat/7-refunds");
    write("src/refund.ts", "export const refund = (n = 1) => n;\n");
    const m = model(verdict("unproven"));
    const out: string[] = [];
    const answer = await hookStop((cwd) => ({ ...ctxFor(m.client), cwd, out: (t) => out.push(t) }), "claude-code", JSON.stringify({ session_id: "s", cwd: root }), "/elsewhere");
    expect(JSON.parse(answer)).toMatchObject({ decision: "block", reason: expect.stringContaining("AC1 is unproven") });
    const cursor = await hookStop((cwd) => ({ ...ctxFor(model().client), cwd }), "cursor", JSON.stringify({ conversation_id: "c", workspace_roots: [root], status: "error" }), "/x");
    expect(cursor).toBe("{}");
  });
});

describe("vouch hook install", () => {
  it("adds the Claude Code Stop hook and skill, keeping existing settings and hooks, and only once", () => {
    write(".claude/settings.json", JSON.stringify({ permissions: { allow: ["Bash(pnpm test)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "./mine.sh" }] }], PreToolUse: [] } }));
    const repo = new LocalRepo(root);
    expect(installClaudeCode(repo)).toEqual([".claude/settings.json (Stop hook)", ".claude/skills/vouch/SKILL.md"]);
    const settings = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    expect(settings.permissions).toEqual({ allow: ["Bash(pnpm test)"] });
    expect(settings.hooks.PreToolUse).toEqual([]);
    expect(settings.hooks.Stop).toEqual([
      { hooks: [{ type: "command", command: "./mine.sh" }] },
      { hooks: [{ type: "command", command: HOOK_COMMAND["claude-code"], timeout: 600 }] },
    ]);
    const skill = readFileSync(join(root, ".claude/skills/vouch/SKILL.md"), "utf8");
    expect(skill.startsWith("---\nname: vouch\ndescription: ")).toBe(true);
    expect(installClaudeCode(repo)).toEqual([]); // nothing twice
  });

  it("adds Cursor's stop hook and rule", () => {
    const repo = new LocalRepo(root);
    expect(installCursor(repo)).toEqual([".cursor/hooks.json (stop hook)", ".cursor/rules/vouch.mdc"]);
    expect(JSON.parse(readFileSync(join(root, ".cursor/hooks.json"), "utf8"))).toEqual({ version: 1, hooks: { stop: [{ command: HOOK_COMMAND.cursor }] } });
    expect(readFileSync(join(root, ".cursor/rules/vouch.mdc"), "utf8")).toMatch(/^---\ndescription: .+\nalwaysApply: true\n---\n\n# Working with Vouch/);
    expect(installCursor(repo)).toEqual([]);
  });

  it("never overwrites a settings file it can't read, and installs for one agent when asked", async () => {
    write(".claude/settings.json", "{ not json");
    expect(() => installClaudeCode(new LocalRepo(root))).toThrow(/isn't valid JSON; fix or remove it/);
    expect(readFileSync(join(root, ".claude/settings.json"), "utf8")).toBe("{ not json");
    const log: string[] = [];
    const ctx = (llm: Ctx["llm"]): Ctx => ({ cwd: root, llm, out: () => {}, log: (t) => log.push(t), ask: null });
    expect(await main(["hook", "install", "--agent", "cursor"], ctx)).toBe(0);
    expect(existsSync(join(root, ".cursor/hooks.json"))).toBe(true);
    expect(log.join("\n")).toContain("needs the API backend (ANTHROPIC_API_KEY)");
    expect(await main(["hook", "install", "--agent", "vim"], ctx)).toBe(2);
  });
});

describe("vouch hook in the CLI's own lists", () => {
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const log: string[] = [];
    const code = await main(argv, (llm) => ({ cwd: root, llm, out: (t) => out.push(t), log: (t) => log.push(t), ask: null }));
    return { code, out: out.join("\n"), log: log.join("\n") };
  };

  it("shows both hook commands in its help, with the model options", async () => {
    const { code, out } = await run("hook", "--help");
    expect(code).toBe(0);
    expect(out).toContain("  vouch hook install [--agent claude-code|cursor]");
    expect(out).toContain("  vouch hook stop --agent claude-code|cursor");
    expect(out).toContain("Model options (new, verify, run, rank, learn, hook, mcp)");
  });

  it("checks --agent before running, and suggests what was meant", async () => {
    const { code, log } = await run("hook", "install", "--agent", "cursr");
    expect(code).toBe(2);
    expect(log).toContain(`--agent "cursr" is not one of claude-code, cursor. Did you mean '--agent cursor'?`);
    expect((await run("hok")).log).toContain('Did you mean "vouch hook"?');
  });

  it("completes the hook commands and the agents", async () => {
    const { completionSpec } = await import("./cli.ts");
    const spec = completionSpec();
    expect(spec.commands.find((c) => c.name === "hook")?.options).toEqual(["agent", "model", "effort", "backend"]);
    expect(spec.values.agent).toEqual(["claude-code", "cursor"]);
    expect(spec.positionals.hook).toEqual({ kinds: ["hook"] });
  });
});
