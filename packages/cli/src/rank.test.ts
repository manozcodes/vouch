import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { ProofPacket } from "@vouchdev/spec";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "./cli.ts";
import type { Ctx } from "./context.ts";
import { rankAttempts, type Ranked } from "./rank.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
let root: string;
const git = (...a: string[]) => execFileSync("git", a, { cwd: root, env: ENV, encoding: "utf8" }).trim();
const write = (p: string, t: string) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), t);
};
const CONTRACT = `---\nvouch: "0.1"\nid: 7-refunds\ntitle: Partial refunds\nintent: Refund single items.\nrisk: low\nscope:\n  allow:\n    - src/billing/**\n  deny: []\nlimits: {}\ncriteria:\n  - id: AC1\n    text: Refunding one item returns its price.\n  - id: AC2\n    text: A refund never exceeds the amount paid.\n---\n`;

function fakeModel(...outputs: unknown[]) {
  const prompts: string[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (req: { messages: { content: string }[] }) => {
          prompts.push(req.messages[0]!.content);
          const parsed = outputs.shift();
          if (parsed === undefined) throw new Error("unexpected model call");
          return { model: "claude-opus-5-5", stop_reason: "end_turn", stop_details: null, parsed_output: parsed, usage: { input_tokens: 100, output_tokens: 10 } };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, prompts };
}
const verdict = (statuses: string[], tier = "low") => ({
  criteria: statuses.map((status, i) => ({ id: `AC${i + 1}`, status, evidence: [], reasoning: "r" })),
  risk: { tier, blastRadius: [], reasons: [] },
  summary: "s",
  intentMatch: { status: "no-request", note: "" },
});
/** One attempt per branch, each on its own commit off main. */
const attempt = (branch: string, files: Record<string, string>) => {
  git("checkout", "-q", "-b", branch, "main");
  for (const [p, t] of Object.entries(files)) write(p, t);
  git("add", ".");
  git("commit", "-q", "-m", branch);
  git("checkout", "-q", "main");
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vouch-rank-"));
  git("init", "-q", "-b", "main");
  write("src/billing/refund.ts", "export const refund = () => 0;\n");
  write(".vouch/intents/7-refunds.md", CONTRACT);
  git("add", ".");
  git("commit", "-q", "-m", "init");
  attempt("try-a", { "src/billing/refund.ts": "export const refund = (n = 1) => n;\n", "test/refund.test.ts": "it('a', () => {});\n" });
  attempt("try-b", { "src/billing/refund.ts": "export const refund = (n = 2) => n;\n", "src/other/hack.ts": "export const x = 1;\n" });
  attempt("try-c", { "src/billing/refund.ts": "export const refund = (n = 3) => n;\n" });
});

describe("vouch rank", () => {
  it("verifies each attempt the same way and ranks them, best first", async () => {
    const { client, prompts } = fakeModel(verdict(["proven", "weak"]), verdict(["proven", "proven"]), verdict(["unproven", "unproven"]));
    const out: string[] = [];
    const log: string[] = [];
    const ctx = (llm: Ctx["llm"]): Ctx => ({ cwd: root, llm: { ...llm, client }, out: (t) => out.push(t), log: (t) => log.push(t), ask: null });
    expect(await main(["rank", "7-refunds", "try-a", "try-b", "try-c", "missing", "--base", "main"], ctx)).toBe(0);

    expect(prompts).toHaveLength(3); // the missing branch makes no model call
    expect(prompts[0]).toContain("export const refund = (n = 1) => n;");
    expect(prompts[1]).toContain("export const refund = (n = 2) => n;");
    const md = out.join("\n");
    // Both try-a (one criterion only weakly proven) and try-b (a file outside scope) get "attention";
    // try-b proves more, so it ranks first. try-c proves nothing.
    const rows = md.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Rank"));
    expect(rows.map((r) => r.split("|")[2]!.trim())).toEqual(["`try-b`", "`try-a`", "`try-c`", "`missing`"]);
    expect(rows[0]).toContain("| attention |");
    expect(rows[0]).toMatch(/\| 2\/2 \| low \| 1 \|$/);
    expect(rows[3]).toContain('skipped: no branch or commit named "missing"');
    expect(md).toContain("**Winner: `try-b`.**");
    expect(log.join("\n")).toContain("try-b:");
  });

  it("needs at least two attempts", async () => {
    const ctx = (llm: Ctx["llm"]): Ctx => ({ cwd: root, llm, out: () => {}, log: () => {}, ask: null });
    expect(await main(["rank", "7-refunds", "try-a", "--base", "main"], ctx)).toBe(2);
  });
});

describe("rankAttempts", () => {
  const packet = (over: Partial<ProofPacket>): ProofPacket =>
    ({
      verdict: "pass",
      criteria: [{ id: "AC1", status: "proven", evidence: [], reasoning: "" }],
      risk: { tier: "low", blastRadius: [], reasons: [] },
      scope: { checked: true, filesChanged: 1, outOfScope: [], outOfScopeSupport: [], denied: [], overFileLimit: false },
      ...over,
    }) as ProofPacket;
  const r = (branch: string, over: Partial<ProofPacket>, diffKb = 1): Ranked => ({ branch, diffKb, packet: packet(over) });

  it("orders by verdict, then decision, proof, risk, scope, and finally the smaller diff", () => {
    const order = rankAttempts([
      r("fail", { verdict: "fail" }),
      r("big", {}, 9),
      r("small", {}, 2),
      r("risky", { risk: { tier: "high", blastRadius: [], reasons: [] } }),
      r("needs-you", { outcome: { decision: "needs-you", mode: "shadow", reasons: [], overrides: [], source: "defaults" } }),
      r("auto", { outcome: { decision: "auto", mode: "shadow", reasons: [], overrides: [], source: "defaults" } }),
      { branch: "skipped", diffKb: 0, skipped: "no changes" },
    ]).map((x) => x.branch);
    expect(order).toEqual(["auto", "small", "big", "risky", "needs-you", "fail", "skipped"]);
  });
});
