import { readFileSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_POLICY, parseContract, type IntentContract } from "@vouchdev/spec";
import { describe, expect, it } from "vitest";
import { findingById, mergeSeatLists, renderPacketMarkdown, reusableReviews, verifyChange } from "./index.ts";

const contract: IntentContract = {
  ...parseContract(readFileSync(new URL("../../../examples/intents/142-refund-flow.md", import.meta.url), "utf8")),
  risk: "low",
};
const DIFF = `diff --git a/src/billing/refund.ts b/src/billing/refund.ts
--- a/src/billing/refund.ts
+++ b/src/billing/refund.ts
@@ -1 +1,2 @@
+export function refundItems() {}
diff --git a/test/billing/refund.test.ts b/test/billing/refund.test.ts
new file mode 100644
--- /dev/null
+++ b/test/billing/refund.test.ts
@@ -0,0 +1 @@
+it("refunds a subset", () => { expect(true).toBe(true); });
`;

/** Fake client: returns outputs in call order and records each call's system prompt and user message. */
function fake(...outputs: unknown[]) {
  const calls: { system: string; user: string; model: string }[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (req: { model: string; system: string | { text: string }[]; messages: { content: string }[] }) => {
          const system = typeof req.system === "string" ? req.system : req.system.map((s) => s.text).join("");
          calls.push({ system, user: req.messages[0]!.content, model: req.model });
          return { model: req.model, stop_reason: "end_turn", stop_details: null, parsed_output: outputs.shift(), usage: { input_tokens: 10, output_tokens: 5 } };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

const verifier = (status = "proven") => ({
  criteria: contract.criteria.map((c) => ({ id: c.id, status, evidence: [{ file: "test/billing/refund.test.ts", test: "refunds a subset", note: "" }], reasoning: "asserts it" })),
  risk: { tier: "low", blastRadius: ["refunds"], reasons: ["touches billing"] },
  summary: "Adds partial refunds.",
  intentMatch: { status: "no-request", note: "" },
});
const security = (severity: "blocking" | "note") => ({ findings: [{ severity, file: "src/billing/refund.ts", text: "refund amount isn't checked against the captured amount" }] });
const sideEffects = { tier: "high", reasons: ["changes how refunds are booked", "touches billing"], blastRadius: ["ledger"] };
const strength = { criteria: [{ id: "AC1", provesIt: false, why: "expect(true).toBe(true) asserts nothing about refunds" }, { id: "AC2", provesIt: true, why: "ok" }] };

describe("specialist reviewers", () => {
  it("make no extra calls unless asked for", async () => {
    const { client, calls } = fake(verifier());
    const { packet } = await verifyChange({ contract, diff: DIFF, subject: { repo: "acme/shop" } }, { client });
    expect(calls).toHaveLength(1);
    expect(packet.reviews).toBeUndefined();
  });

  it("each read the same change with their own job, and their findings feed fixed rules", async () => {
    const { client, calls } = fake(verifier(), security("blocking"), sideEffects, strength);
    const { packet, usage } = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop" }, reviewers: ["security", "side-effects", "test-strength"] },
      { client },
    );
    // Four calls: verifier, then the two parallel specialists, then test strength (it needs the claims).
    expect(calls).toHaveLength(4);
    expect(new Set(calls.map((c) => c.system)).size).toBe(4);
    expect(calls[1]!.system).toMatch(/^You are a security reviewer/);
    expect(calls[2]!.system).toMatch(/^You are a side-effects reviewer/);
    expect(calls[3]!.system).toMatch(/^You are a test-strength reviewer/);
    expect(calls[1]!.user).toBe(calls[0]!.user); // same change, same context
    expect(calls[3]!.user).toContain("## Claims to check");
    expect(usage).toEqual({ inputTokens: 40, outputTokens: 20 });

    // Side effects: the strictest risk wins, and its worries join the verifier's (no duplicates).
    expect(packet.risk.tier).toBe("high");
    expect(packet.risk.reasons).toEqual(["touches billing", "changes how refunds are booked"]);
    expect(packet.risk.blastRadius).toEqual(["refunds", "ledger"]);
    // Test strength: a claim it rejects is downgraded; one it accepts stands.
    expect(packet.criteria.find((c) => c.id === "AC1")).toMatchObject({ status: "weak", reasoning: expect.stringContaining("expect(true).toBe(true) asserts nothing") });
    expect(packet.criteria.find((c) => c.id === "AC2")!.status).toBe("proven");
    // Security: a blocking finding needs a person.
    expect(packet.verdictReasons).toContain("security finding X1: src/billing/refund.ts: refund amount isn't checked against the captured amount");
    expect(packet.verdict).not.toBe("pass");

    expect(packet.reviews!.map((r) => [r.role, r.findings.map((f) => f.id)])).toEqual([
      ["security", ["X1"]],
      ["side-effects", ["E1", "E2"]],
      ["test-strength", ["W1"]],
    ]);
    expect(findingById(packet, "W1")).toEqual({ kind: "review", text: "AC1: expect(true).toBe(true) asserts nothing about refunds" });
    const md = renderPacketMarkdown(packet, contract);
    expect(md).toContain("<details open><summary><b>Specialist reviews</b>: Security (1) · Side effects (2) · Test strength (1) · 2 blocking</summary>");
    expect(md).toContain("- `X1` ⛔ src/billing/refund.ts: refund amount");
  });

  it("note-only findings inform but don't block, and test strength is skipped with nothing to challenge", async () => {
    const { client, calls } = fake(verifier("unproven"), security("note"));
    const { packet } = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop" }, reviewers: ["security", "test-strength"] },
      { client },
    );
    expect(calls).toHaveLength(2); // no proven claims, so no test-strength call
    expect(packet.verdictReasons.join(" ")).not.toContain("security finding");
    expect(packet.reviews!.map((r) => r.role)).toEqual(["security"]);
  });

  it("make the side-effects risk call by independent seats, and the strictest call wins", async () => {
    const seat = (tier: string, reason: string) => ({ tier, reasons: [reason], blastRadius: [] });
    const { client, calls } = fake(verifier(), seat("low", "a"), seat("high", "b"), seat("medium", "a"));
    const { packet, usage } = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop" }, reviewers: ["side-effects"], council: { seats: 3, models: ["claude-opus-5-5", "claude-sonnet-5-5"] } },
      { client },
    );
    // Same question to every seat; models cycle across seats.
    expect(calls.slice(1).map((c) => c.model)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]);
    expect(new Set(calls.slice(1).map((c) => c.user)).size).toBe(1);
    expect(usage).toEqual({ inputTokens: 40, outputTokens: 20 });
    const review = packet.reviews!.find((r) => r.role === "side-effects")!;
    expect(review.votes).toEqual([
      { seat: 1, model: "claude-opus-5-5", tier: "low" },
      { seat: 2, model: "claude-sonnet-5-5", tier: "high" },
      { seat: 3, model: "claude-opus-5-5", tier: "medium" },
    ]);
    expect(packet.risk.tier).toBe("high");
    expect(review.findings.map((f) => f.text)).toEqual(["a", "b"]); // one seat's worry is enough to list it, once
    expect(renderPacketMarkdown(packet, contract)).toContain("risk calls from 3 independent seats: low, high, medium → **high** (strictest)");
  });

  it("with one seat, record no votes", async () => {
    const { client } = fake(verifier(), { tier: "low", reasons: [], blastRadius: [] });
    const { packet } = await verifyChange({ contract, diff: DIFF, subject: { repo: "acme/shop" }, reviewers: ["side-effects"] }, { client });
    expect(packet.reviews![0]!.votes).toBeUndefined();
  });

  it("on a recheck, carry over clean reviews and re-run the rest; a reused review can't earn auto", async () => {
    const previous = [
      { role: "security" as const, model: "m", findings: [{ id: "X1", severity: "blocking" as const, text: "was blocking" }] },
      { role: "side-effects" as const, model: "m", tier: "medium" as const, findings: [{ id: "E1", severity: "note" as const, text: "touches ledger" }] },
      { role: "test-strength" as const, model: "m", findings: [] },
    ];
    expect(reusableReviews(previous, ["security", "side-effects", "test-strength"]).map((r) => r.role)).toEqual(["side-effects"]);
    expect(reusableReviews(previous, ["security"])).toEqual([]); // not asked for this time

    // Security had a blocking finding: it runs again. Side effects was clean: reused. Test strength always runs.
    const { client, calls } = fake(verifier(), { findings: [] }, strength);
    const { packet } = await verifyChange(
      {
        contract,
        diff: DIFF,
        subject: { repo: "acme/shop" },
        reviewers: ["security", "side-effects", "test-strength"],
        reuse: reusableReviews(previous, ["security", "side-effects", "test-strength"]),
        testRun: { passed: 1, failed: 0, skipped: 0, failing: [], skippedNames: [], cases: [] },
        policy: { policy: DEFAULT_POLICY, source: "defaults" },
      },
      { client },
    );
    expect(calls.map((c) => c.system.slice(0, 30))).toEqual([expect.stringMatching(/^You are Vouch's independent/), expect.stringMatching(/^You are a security reviewer/), expect.stringMatching(/^You are a test-strength/)]);
    expect(packet.reviews!.map((r) => [r.role, r.reused ?? false])).toEqual([
      ["security", false],
      ["side-effects", true],
      ["test-strength", false],
    ]);
    expect(packet.risk.tier).toBe("medium"); // the reused risk call still counts
    expect(packet.risk.reasons).toContain("touches ledger");
    expect(packet.outcome!.decision).not.toBe("auto");
    expect(renderPacketMarkdown(packet, contract)).toContain("**Side effects** (reused from the previous run; nothing blocking then)");
  });

  it("merge the seats' worries into a short list: each seat's top ones first, repeats once, capped", () => {
    expect(mergeSeatLists([["a1", "a2", "a3"], ["b1", "a1"], ["c1"]], 4)).toEqual({ shown: ["a1", "b1", "c1", "a2"], more: 1 });
    expect(mergeSeatLists([[" x ", "x"], []])).toEqual({ shown: ["x"], more: 0 });
  });

  it("keep a council's side effects readable however much the seats say", async () => {
    const seat = (s: number) => ({ tier: "medium", reasons: Array.from({ length: 9 }, (_, i) => `seat ${s} worry ${i + 1}`), blastRadius: [] });
    const { client } = fake(verifier(), seat(1), seat(2), seat(3));
    const { packet } = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop" }, reviewers: ["side-effects"], council: { seats: 3, models: [] } },
      { client },
    );
    const texts = packet.reviews![0]!.findings.map((f) => f.text);
    // Each seat's top worries first, 8 in all; the rest (5 per seat, so 15 distinct, minus 8) counted, not listed.
    expect(texts.slice(0, 3)).toEqual(["seat 1 worry 1", "seat 2 worry 1", "seat 3 worry 1"]);
    expect(texts).toHaveLength(9);
    expect(texts[8]).toBe("7 more worries from individual seats not listed; each seat's top ones are above");
    expect(packet.risk.reasons).not.toContain(texts[8]); // the note isn't a risk reason
    expect(packet.risk.reasons.filter((r) => r.startsWith("seat "))).toHaveLength(8);
  });

  it("over the cost budget, run only a triage check on the cheaper model, and never auto", async () => {
    const all = ["security", "side-effects", "test-strength"] as const;
    // Under budget: the full team, on the default model.
    const ok = fake(verifier(), { findings: [] }, ...[1, 2, 3].map(() => ({ tier: "low", reasons: [], blastRadius: [] })), strength);
    const full = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop" }, reviewers: [...all], council: { seats: 3, models: [] }, budget: { maxTokens: 1_000_000, triageModel: "claude-haiku-5-5" } },
      { client: ok.client },
    );
    expect(ok.calls).toHaveLength(6);
    expect(full.packet.budget).toMatchObject({ overBudget: false, maxTokens: 1_000_000 });
    expect(full.packet.budget!.estimatedTokens).toBeGreaterThan(6 * 4_000); // six calls estimated

    // Over budget: one call, on the triage model; no specialists; needs a person.
    const tight = fake(verifier());
    const { packet } = await verifyChange(
      {
        contract,
        diff: DIFF,
        subject: { repo: "acme/shop" },
        reviewers: [...all],
        council: { seats: 3, models: [] },
        budget: { maxTokens: 5_000, triageModel: "claude-haiku-5-5" },
        testRun: { passed: 1, failed: 0, skipped: 0, failing: [], skippedNames: [], cases: [] },
        policy: { policy: DEFAULT_POLICY, source: "defaults" },
      },
      { client: tight.client },
    );
    expect(tight.calls.map((c) => c.model)).toEqual(["claude-haiku-5-5"]);
    expect(packet.reviews).toBeUndefined();
    expect(packet.budget).toMatchObject({ overBudget: true, maxTokens: 5_000, triageModel: "claude-haiku-5-5" });
    expect(packet.outcome!.decision).toBe("needs-you");
    expect(packet.outcome!.reasons.join(" ")).toMatch(/over the cost budget \(about \d+k tokens estimated, limit 5k\)/);
    expect(renderPacketMarkdown(packet, contract)).toContain("**⚠ Not fully verified: over the cost budget.**");
  });

  it("count reused reviews as free when estimating a recheck", async () => {
    const previous = [{ role: "side-effects" as const, model: "m", tier: "low" as const, findings: [] }];
    const a = fake(verifier(), { findings: [] });
    const { packet } = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop" }, reviewers: ["security", "side-effects"], council: { seats: 3, models: [] }, reuse: previous, budget: { maxTokens: 1_000_000, triageModel: "h" } },
      { client: a.client },
    );
    const b = fake(verifier(), { findings: [] }, ...[1, 2, 3].map(() => ({ tier: "low", reasons: [], blastRadius: [] })));
    const fullRun = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop" }, reviewers: ["security", "side-effects"], council: { seats: 3, models: [] }, budget: { maxTokens: 1_000_000, triageModel: "h" } },
      { client: b.client },
    );
    // 2 calls (verifier + security) against 5 (verifier + security + 3 seats).
    expect(fullRun.packet.budget!.estimatedTokens / packet.budget!.estimatedTokens).toBeCloseTo(5 / 2, 0);
  });
});
