import { describe, expect, it } from "vitest";
import { detectAgent, judge, ledgerFile, ledgerStats, parseLedger, type DecisionEvent, type LedgerEvent, type OutcomeEvent } from "./ledger.ts";

const decision = (pr: number, decision: DecisionEvent["decision"], over: Partial<DecisionEvent> = {}): DecisionEvent => ({
  ledger: 1,
  type: "decision",
  at: "2026-12-04T10:00:00Z",
  pr,
  headSha: `a${pr}`.padEnd(7, "0"),
  contract: "c",
  decision,
  mode: "shadow",
  verdict: "pass",
  risk: "low",
  agent: { agent: "claude-code", via: "trailer" },
  ...over,
});
const outcome = (pr: number, result: OutcomeEvent["result"], over: Partial<OutcomeEvent> = {}): OutcomeEvent => ({
  ledger: 1,
  type: "outcome",
  at: "2026-12-12T00:00:00Z",
  pr,
  headSha: `a${pr}`.padEnd(7, "0"),
  result,
  ...over,
});

describe("ledger file", () => {
  it("is one file per month, and skips lines it can't read", () => {
    expect(ledgerFile("2026-12-04T10:00:00Z")).toBe("2026-12.jsonl");
    const text = [JSON.stringify(decision(1, "auto")), "not json", JSON.stringify({ ledger: 2, type: "decision" }), ""].join("\n");
    const { events, skipped } = parseLedger(text);
    expect(events).toHaveLength(1);
    expect(skipped).toBe(2);
  });
});

describe("detectAgent", () => {
  it("reads Co-Authored-By trailers first, with the model name", () => {
    expect(detectAgent({ commitMessages: ["Fix it\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"] })).toEqual({
      agent: "claude-code",
      model: "Claude Opus 5.5",
      via: "trailer",
    });
    expect(detectAgent({ commitMessages: ["x\n\nCo-authored-by: Cursor Agent <cursoragent@cursor.com>"] })).toEqual({ agent: "cursor", via: "trailer" });
    expect(detectAgent({ commitMessages: ["x\n\nCo-authored-by: Maya <maya@acme.dev>"] })).toEqual({ agent: "none", via: "none" });
  });

  it("falls back to a bot author, then the branch name", () => {
    expect(detectAgent({ commitMessages: [], author: { login: "Copilot", type: "Bot" } })).toEqual({ agent: "copilot", via: "author" });
    expect(detectAgent({ commitMessages: [], author: { login: "devin-ai-integration[bot]", type: "Bot" } }).agent).toBe("devin");
    expect(detectAgent({ commitMessages: [], author: { login: "claudia", type: "User" }, headRef: "codex/fix-tax" })).toEqual({ agent: "codex", via: "branch" });
    expect(detectAgent({ commitMessages: [], headRef: "feature/claude-docs" })).toEqual({ agent: "none", via: "none" });
  });
});

describe("judging decisions against what happened", () => {
  it("judges only may-merge decisions about the commit that merged", () => {
    const events: LedgerEvent[] = [
      decision(1, "auto"),
      outcome(1, "merged"),
      decision(2, "sample"),
      outcome(2, "reverted", { detail: "revert commit 9f8e" }),
      decision(3, "needs-you"),
      outcome(3, "merged"),
      decision(4, "auto"),
      outcome(4, "closed"),
      decision(5, "auto", { headSha: "0ld0000" }), // decided an older commit; the merged one was never decided
      outcome(5, "merged", { headSha: "f1na100" }),
    ];
    const j = judge(events);
    expect(ledgerStats(events).unscored).toBe(1); // PR 5: merged a commit Vouch never decided
    expect(j.map((x) => [x.decision.pr, x.right])).toEqual([
      [1, true],
      [2, false],
      [3, undefined],
      [4, undefined],
    ]);
  });

  it("uses the latest decision for a commit, and the first outcome for a PR", () => {
    const events: LedgerEvent[] = [decision(1, "needs-you"), decision(1, "auto"), outcome(1, "hot-fixed"), outcome(1, "merged")];
    expect(judge(events)).toMatchObject([{ right: false, outcome: { result: "hot-fixed" } }]);
  });

  it("suggests going live after 20 judged decisions at 95% agreement", () => {
    const events: LedgerEvent[] = [];
    for (let pr = 1; pr <= 20; pr++) events.push(decision(pr, "auto"), outcome(pr, "merged"));
    expect(ledgerStats(events)).toMatchObject({ decisions: 20, judged: 20, right: 20, agreement: 1, readyForLive: true });
    events.push(decision(21, "auto", { agent: { agent: "cursor", via: "trailer" } }), outcome(21, "reverted"));
    const s = ledgerStats(events);
    expect(s.agreement).toBeCloseTo(20 / 21);
    expect(s.readyForLive).toBe(true);
    expect(s.byAgent).toEqual({ "claude-code": { judged: 20, right: 20 }, cursor: { judged: 1, right: 0 } });
    events.push(decision(22, "sample"), outcome(22, "changes-requested"));
    expect(ledgerStats(events).readyForLive).toBe(false); // 20/22 < 95%
    expect(ledgerStats([]).readyForLive).toBe(false);
  });
});
