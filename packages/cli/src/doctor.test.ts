import { describe, expect, it } from "vitest";
import { diagnose, doctor, type Probe } from "./doctor.ts";
import type { Ctx } from "./context.ts";

/** A fake machine: `cmds` maps "cmd args" to output; anything missing counts as not installed. */
function probe(over: Partial<Probe> & { cmds?: Record<string, string> } = {}): Probe {
  const cmds: Record<string, string> = {
    "git --version": "git version 2.45.0",
    "git rev-parse --show-toplevel": "/work/shop",
    "git symbolic-ref --short refs/remotes/origin/HEAD": "origin/main",
    "gh auth status": "Logged in",
    "claude --version": "2.1.335 (Claude Code)",
    ...over.cmds,
  };
  return {
    node: "22.11.0",
    env: { ANTHROPIC_API_KEY: "sk-test" },
    cwd: "/work/shop",
    home: "/home/dev",
    run: (cmd, args) => cmds[[cmd, ...args].join(" ")] ?? null,
    exists: (p) => p === "/work/shop/.vouch/intents",
    list: (d) => (d === "/work/shop/.vouch/intents" ? ["1-refunds.md", "notes.txt"] : []),
    ...over,
  };
}

const line = (r: ReturnType<typeof diagnose>, label: string) => r.checks.find((c) => c.label === label)!;

describe("vouch doctor", () => {
  it("is ready on a set-up machine and says which backend it will use", () => {
    const r = diagnose(probe());
    expect(r.ready).toBe(true);
    expect(r.checks.every((c) => c.level === "ok")).toBe(true);
    expect(line(r, "Repository").detail).toContain("1 contract(s)");
  });

  it("explains missing credentials with the exact fix, and offers the Claude plan route", () => {
    const r = diagnose(probe({ env: {} }));
    expect(r.ready).toBe(false);
    expect(line(r, "Anthropic API")).toMatchObject({ level: "fail", fix: expect.stringContaining("--backend claude-code") });
  });

  it("is ready on the Claude plan without an API key, but not with an old claude CLI or inside Claude Code", () => {
    expect(diagnose(probe({ env: { VOUCH_BACKEND: "claude-code" } })).ready).toBe(true);
    const old = diagnose(probe({ env: { VOUCH_BACKEND: "claude-code" }, cmds: { "claude --version": "2.1.61 (Claude Code)" } }));
    expect(old.ready).toBe(false);
    expect(line(old, "Claude Code")).toMatchObject({ level: "fail", fix: expect.stringContaining("claude update") });
    const nested = diagnose(probe({ env: { VOUCH_BACKEND: "claude-code", CLAUDECODE: "1" } }));
    expect(line(nested, "Claude Code session").level).toBe("fail");
    expect(nested.ready).toBe(false);
  });

  it("flags old Node, outside-a-repo and missing base branch, without blocking on optional tools", () => {
    const r = diagnose(probe({ node: "18.19.0", cmds: { "gh auth status": undefined as never, "git rev-parse --show-toplevel": undefined as never } }));
    expect(line(r, "Node.js").level).toBe("fail");
    expect(line(r, "Repository")).toMatchObject({ level: "info", fix: expect.stringContaining("cd into the project") });
    expect(line(r, "GitHub").level).toBe("info");
    const noBase = diagnose(probe({ cmds: { "git symbolic-ref --short refs/remotes/origin/HEAD": undefined as never } }));
    expect(line(noBase, "Base branch").level).toBe("warn");
  });

  it("checks the backend chosen with --backend over VOUCH_BACKEND, and flags an unknown backend", () => {
    const plan = diagnose(probe({ env: { VOUCH_BACKEND: "api" } }), "claude-code");
    expect(plan.backend).toBe("claude-code");
    expect(diagnose(probe({ env: { VOUCH_BACKEND: "api" }, cmds: { "claude --version": "2.1.61 (Claude Code)" } }), "claude-code").ready).toBe(false);
    expect(diagnose(probe({ env: {} }), "claude-code").ready).toBe(true);
    const typo = diagnose(probe(), "claude");
    expect(typo.ready).toBe(false);
    expect(line(typo, "Backend")).toMatchObject({ level: "fail", detail: expect.stringContaining("--backend"), fix: expect.stringContaining("claude-code") });
    const env = diagnose(probe({ env: { ANTHROPIC_API_KEY: "sk", VOUCH_BACKEND: "claud-code" } }));
    expect(line(env, "Backend")).toMatchObject({ level: "fail", detail: expect.stringContaining("VOUCH_BACKEND") });
  });

  it("uses the --backend from the CLI context", () => {
    const out: string[] = [];
    const ctx = { cwd: "/work/shop", llm: { backend: "claude-code" }, out: (t: string) => out.push(t), log: () => {}, ask: null } as Ctx;
    expect(doctor(ctx, probe({ env: {} }))).toBe(0);
    expect(out.join("\n")).toContain("Claude Code CLI (your Claude plan)");
  });

  it("prints fixes under failing lines and exits 1 when not ready", () => {
    const out: string[] = [];
    const ctx = { cwd: "/work/shop", llm: {}, out: (t: string) => out.push(t), log: () => {}, ask: null } as Ctx;
    expect(doctor(ctx, probe({ env: {} }))).toBe(1);
    expect(out.join("\n")).toMatch(/✗ Anthropic API +no API key/);
    expect(out.join("\n")).toMatch(/→ export ANTHROPIC_API_KEY/);
  });
});
