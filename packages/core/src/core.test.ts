import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { parseContract } from "@vouchdev/spec";
import { changedFilesFromDiff, isTestFile, LlmError, renderPacketMarkdown, selectExistingTests, summarizeLayout, testSearchTerms, verifyChange } from "./index.ts";

const contract = parseContract(
  readFileSync(new URL("../../../examples/intents/142-refund-flow.md", import.meta.url), "utf8"),
);

const DIFF = `diff --git a/src/billing/refund.ts b/src/billing/refund.ts
index 1..2 100644
--- a/src/billing/refund.ts
+++ b/src/billing/refund.ts
@@ -1 +1,2 @@
+export function refundItems() {}
diff --git a/test/billing/refund.test.ts b/test/billing/refund.test.ts
new file mode 100644
--- /dev/null
+++ b/test/billing/refund.test.ts
@@ -0,0 +1 @@
+it("refunds a subset", () => {});
diff --git a/src/auth/session.ts b/src/auth/session.ts
--- a/src/auth/session.ts
+++ b/src/auth/session.ts
@@ -1 +1 @@
-a
+b
`;

/** Minimal stand-in for the SDK client: returns one canned parse() response. */
function fakeClient(response: Record<string, unknown>): Anthropic {
  return { beta: { messages: { parse: async () => response } } } as unknown as Anthropic;
}

function verifierResponse(parsed: unknown, extra: Record<string, unknown> = {}) {
  return {
    model: "claude-opus-5-5",
    stop_reason: "end_turn",
    stop_details: null,
    parsed_output: parsed,
    usage: { input_tokens: 1000, output_tokens: 200 },
    ...extra,
  };
}

const goodOutput = {
  criteria: [
    {
      id: "AC1",
      status: "proven",
      evidence: [{ file: "test/billing/refund.test.ts", test: "refunds a subset", note: "asserts amount" }],
      reasoning: "Test asserts the subset amount.",
    },
    { id: "AC2", status: "weak", evidence: [], reasoning: "Only happy path." },
    { id: "AC3", status: "unproven", evidence: [{ file: "src/billing/refund.ts", test: "", note: "impl only" }], reasoning: "No ledger assertion." },
  ],
  risk: { tier: "medium", blastRadius: ["checkout"], reasons: ["touches billing"] },
  summary: "Adds partial refunds. Check the ledger write.",
};

describe("diff helpers", () => {
  it("lists changed files", () => {
    expect(changedFilesFromDiff(DIFF)).toEqual([
      "src/billing/refund.ts",
      "test/billing/refund.test.ts",
      "src/auth/session.ts",
    ]);
  });

  it.each([
    ["test/billing/refund.test.ts", true],
    ["src/__tests__/a.ts", true],
    ["pkg/server_test.go", true],
    ["tests/test_api.py", true],
    ["crates/foo/tests/it.rs", true],
    ["src/billing/refund.ts", false],
    ["src/contest/winner.ts", false],
    ["docs/testing.md", false],
  ])("isTestFile(%s) = %s", (path, expected) => {
    expect(isTestFile(path)).toBe(expected);
  });
});

describe("verifyChange", () => {
  it("assembles a packet with deterministic scope and verdict", async () => {
    const { packet, usage } = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop", pr: 7 } },
      { client: fakeClient(verifierResponse(goodOutput)) },
    );
    expect(usage).toEqual({ inputTokens: 1000, outputTokens: 200 });
    expect(packet.criteria.map((c) => c.status)).toEqual(["proven", "weak", "unproven"]);
    expect(packet.criteria[2]!.evidence[0]).not.toHaveProperty("test");
    expect(packet.scope.outOfScope).toEqual(["src/auth/session.ts"]);
    // Contract declares high risk; verifier said medium → stricter one wins.
    expect(packet.risk.tier).toBe("high");
    // Unproven criterion on a high-risk change fails.
    expect(packet.verdict).toBe("fail");
    expect(packet.verdictReasons).toContain("unproven criteria: AC3");
  });

  it("rejects a verifier result that skips a criterion", async () => {
    const partial = { ...goodOutput, criteria: goodOutput.criteria.slice(0, 2) };
    await expect(
      verifyChange({ contract, diff: DIFF, subject: { repo: "acme/shop" } }, { client: fakeClient(verifierResponse(partial)) }),
    ).rejects.toThrow(/skipped criteria: AC3/);
  });

  it("surfaces refusals as LlmError", async () => {
    const refused = verifierResponse(null, { stop_reason: "refusal", stop_details: { category: "cyber" } });
    await expect(
      verifyChange({ contract, diff: DIFF, subject: { repo: "acme/shop" } }, { client: fakeClient(refused) }),
    ).rejects.toBeInstanceOf(LlmError);
  });
});

describe("renderPacketMarkdown", () => {
  it("renders verdict, criteria table and scope", async () => {
    const { packet } = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop", pr: 7 } },
      { client: fakeClient(verifierResponse(goodOutput)) },
    );
    const md = renderPacketMarkdown(packet, contract);
    expect(md).toContain("⛔ Not vouched — Partial refunds from the order page");
    expect(md).toContain("| ✅ proven | **AC1**");
    expect(md).toContain("`test/billing/refund.test.ts` › refunds a subset");
    expect(md).toContain("1 outside scope");
    expect(md).toContain("- `src/auth/session.ts`");
    // risk comes before the criteria table
    expect(md.indexOf("**Risk: high**")).toBeGreaterThan(0);
    expect(md.indexOf("**Risk: high**")).toBeLessThan(md.indexOf("| ✅ proven"));
  });

  it("leads with the decision and one line of why, and folds the rest, opening what holds the problem", async () => {
    const { packet } = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop", pr: 7 } },
      { client: fakeClient(verifierResponse(goodOutput)) },
    );
    packet.cost = { inputTokens: 12000, outputTokens: 800, usd: 0.064 };
    packet.outcome = { decision: "needs-you", mode: "live", reasons: ["verdict is fail", "high-risk change"], overrides: [{ rule: "ci", reason: "our CI files are generated" }], source: "target-branch" };
    const md = renderPacketMarkdown(packet, contract);
    const [title, , facts, , why] = md.split("\n");
    expect(title).toBe("## 🔴 Needs you — Partial refunds from the order page");
    expect(facts).toMatch(/^\*\*⛔ Not vouched\*\* · High risk · \d\/\d criteria proven · \d+ files? · ~\$0\.06$/);
    // "high-risk change" is one of the verdict's own reasons, so it isn't repeated after them.
    expect(why).toMatch(/^\*\*Why a person:\*\* verdict is fail \(.*high-risk change\)$/);
    expect(why!.match(/high-risk change/g)).toHaveLength(1);
    expect(md).toContain("**⚠ Rules turned off by this repo's policy:** `ci` (our CI files are generated)");
    expect(md).not.toContain("Shadow mode");
    // Problems open by themselves: high risk, the out-of-scope file, and the weak and unproven criteria.
    expect(md).toContain("<details open><summary><b>What could break</b>");
    expect(md).toContain("<details open><summary><b>Scope</b>: ");
    expect(md).toContain("<details open><summary><b>Criteria</b>: 1 proven · 1 weak · 1 unproven</summary>");
    expect(md).toContain("12,000 in / 800 out tokens");
    // The summary sits under the headline, before any fold.
    expect(md.indexOf(packet.summary)).toBeLessThan(md.indexOf("<details"));
  });

  it("says why an auto decision is safe, and falls back to the verdict without a policy", async () => {
    const { packet } = await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop", pr: 7 } },
      { client: fakeClient(verifierResponse(goodOutput)) },
    );
    expect(renderPacketMarkdown(packet, contract).split("\n")[0]).toBe(`## ${packet.verdict === "fail" ? "⛔ Not vouched" : packet.verdict === "attention" ? "⚠️ Needs attention" : "✅ Vouched"} — Partial refunds from the order page`);
    packet.outcome = { decision: "auto", mode: "shadow", reasons: [], overrides: [], source: "defaults" };
    const md = renderPacketMarkdown(packet, contract);
    expect(md.split("\n")[0]).toBe("## 🟢 Auto-merge OK — Partial refunds from the order page");
    expect(md).toContain("**Why:** every criterion is proven by tests that ran and passed");
  });
});

describe("summarizeLayout", () => {
  const t = (path: string) => ({ path, type: "tree" });
  const entries = [
    t("packages"), t("packages/a"), t("packages/a/src"), t("packages/a/src/x"),
    t("test"), t("test/e2e"), t("test/e2e/fixtures"), t("test/e2e/fixtures/deep"),
    { path: "package.json", type: "blob" }, { path: "packages/a/index.ts", type: "blob" },
  ];
  it("goes as deep as the budget allows and drops fixture folders", () => {
    expect(summarizeLayout(entries, 100)).toEqual([
      "packages/", "packages/a/", "packages/a/src/", "packages/a/src/x/", "test/", "test/e2e/", "package.json",
    ]);
  });
  it("stops at a shallower depth when the next level would exceed the budget", () => {
    expect(summarizeLayout(entries, 4)).toEqual(["packages/", "packages/a/", "test/", "test/e2e/", "package.json"]);
  });
});

describe("existing test context", () => {
  it("derives search terms from changed source files and backticked identifiers", () => {
    const terms = testSearchTerms(
      { title: "t", intent: "Make `toHaveProperty` judge own props", criteria: [{ id: "AC1", text: "`vi.mock(\"x\")` works; see `a`" }] },
      ["packages/expect/src/jest-expect.ts", "packages/vitest/src/index.ts", "test/core/test/jest-expect.test.ts"],
    );
    expect(terms).toEqual(["jest-expect", "toHaveProperty", "vi.mock"]);
  });

  it("weights rare terms, drops ubiquitous ones, skips non-test and touched files, and respects the budget", () => {
    const files: Record<string, string> = {
      "test/core/a.test.ts": "x".repeat(3000),
      "packages/expect/test/b.test.ts": "y".repeat(3000),
      "test/other/c.test.ts": "z".repeat(3000),
    };
    const common = Array.from({ length: 20 }, (_, i) => ({ path: `test/n${i}.test.ts`, matched: ["vitest"] }));
    const picked = selectExistingTests({
      matches: [
        ...common,
        { path: "test/other/c.test.ts", matched: ["vitest", "toHaveProperty"] },
        { path: "packages/expect/test/b.test.ts", matched: ["toHaveProperty"] },
        { path: "test/core/a.test.ts", matched: ["toHaveProperty", "jest-expect"] },
        { path: "test/core/touched.test.ts", matched: ["toHaveProperty", "jest-expect"] },
        { path: "test/core/__snapshots__/a.test.ts.snap", matched: ["toHaveProperty", "jest-expect"] },
        { path: "test/core/fixtures/x.test.ts", matched: ["toHaveProperty", "jest-expect"] },
      ],
      changedFiles: ["packages/expect/src/x.ts", "test/core/touched.test.ts"],
      read: (p) => files[p]!,
      totalTests: 100,
      budgetBytes: 2000,
    });
    // b and c match only toHaveProperty: under half of a's score, so dropped as noise.
    expect(picked.map((t) => [t.path, t.truncated, t.matched])).toEqual([
      ["test/core/a.test.ts", true, ["toHaveProperty", "jest-expect"]],
    ]);
    expect(picked[0]!.content.length).toBe(2000);
  });

  it("counts file-name matches double and drops files under half the best score", () => {
    const picked = selectExistingTests({
      matches: [
        { path: "test/core/jest-expect.test.ts", matched: ["jest-expect", "toThrow"] },
        { path: "test/core/a.test.ts", matched: ["toThrow"] },
        { path: "test/core/b.test.ts", matched: ["undefined"] },
      ],
      changedFiles: ["packages/expect/src/jest-expect.ts"],
      read: () => "t",
      totalTests: 10,
      budgetBytes: 50_000,
    });
    expect(picked.map((t) => t.path)).toEqual(["test/core/jest-expect.test.ts"]);
  });

  it("puts existing tests in the verifier prompt, labelled as pre-existing", async () => {
    let prompt = "";
    const client = {
      beta: {
        messages: {
          parse: async (req: { messages: { content: string }[] }) => {
            prompt = req.messages[0]!.content;
            return verifierResponse({
              criteria: contract.criteria.map((c) => ({ id: c.id, status: "weak", evidence: [], reasoning: "r" })),
              risk: { tier: "high", blastRadius: [], reasons: [] },
              summary: "s",
            });
          },
        },
      },
    } as unknown as Anthropic;
    await verifyChange(
      { contract, diff: DIFF, subject: { repo: "acme/shop" }, existingTests: [{ path: "test/old.test.ts", content: "it('old')", matched: ["refund"], truncated: false }] },
      { client },
    );
    expect(prompt).toContain("## Existing tests at the base commit (1; NOT part of this change");
    expect(prompt).toContain("### test/old.test.ts");
  });
});

describe("friendly API errors", () => {
  it("turns common failures into next steps", async () => {
    const failing = (err: unknown) => ({ beta: { messages: { parse: async () => { throw err; } } } }) as unknown as Anthropic;
    const call = (err: unknown) => verifyChange({ contract, diff: DIFF, subject: { repo: "a/b" } }, { client: failing(err) });
    await expect(call(Object.assign(new Error("401 invalid x-api-key"), { status: 401 }))).rejects.toThrow(/ANTHROPIC_API_KEY.*ant auth login.*--backend claude-code.*vouch doctor/);
    await expect(call(Object.assign(new Error('400 {"message":"Your credit balance is too low to access the Anthropic API."}'), { status: 400 }))).rejects.toThrow(/Add credits at console\.anthropic\.com/);
    await expect(call(Object.assign(new Error("429"), { status: 429 }))).rejects.toThrow(/Rate limited/);
    await expect(call(Object.assign(new Error("404 not_found_error"), { status: 404 }))).rejects.toThrow(/isn't available to your account/);
    await expect(call(new Error("socket hang up"))).rejects.toThrow("socket hang up");
  });
});
