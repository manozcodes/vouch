import type Anthropic from "@anthropic-ai/sdk";
import { parseContract } from "@vouchdev/spec";
import { describe, expect, it } from "vitest";
import { parseJUnit, skippedOrFocusedTests, statusOfEvidence, summarizeTestRuns, verifyChange } from "./index.ts";

const d = (path: string, added: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${added.split("\n").map((l) => `+${l}`).join("\n")}\n`;

describe("skipped or focused tests (loophole 7)", () => {
  it("are caught across frameworks, only in test files", () => {
    const diff =
      d("src/refund.test.ts", "it.skip('refunds', () => {});\nit.only('other', () => {});") +
      d("tests/test_refund.py", "@pytest.mark.skip(reason='later')\ndef test_refund(): pass") +
      d("refund_test.go", "func TestRefund(t *testing.T) {\n\tt.Skip(\"flaky\")") +
      d("src/test/java/RefundTest.java", "@Disabled\n@Test void refunds() {}") +
      d("tests/refund.rs", "#[ignore]\n#[test]\nfn refunds() {}") +
      d("Tests/RefundTests.swift", "throw XCTSkip(\"later\")") +
      d("spec/refund_spec.rb", "xit 'refunds' do") +
      d("src/refund.ts", "const skipped = items.skip(1);") + // not a test file
      d("src/ok.test.ts", "it('refunds', () => {});"); // a real test, no marker
    const flagged = skippedOrFocusedTests(diff).map((f) => f.split(":")[0]);
    expect(flagged).toEqual([
      "src/refund.test.ts",
      "tests/test_refund.py",
      "refund_test.go",
      "src/test/java/RefundTest.java",
      "tests/refund.rs",
      "Tests/RefundTests.swift",
      "spec/refund_spec.rb",
    ]);
  });
});

const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="refunds" tests="4">
    <testcase classname="refund.test.ts" name="refunds one item &amp; returns its price" time="0.01"/>
    <testcase classname="refund.test.ts" name="rejects refunds over the total"><failure message="expected 0">AssertionError</failure></testcase>
    <testcase classname="tests.test_refund" name="test_partial" file="tests/test_refund.py"><skipped message="later"/></testcase>
    <testcase classname="refund.test.ts" name="crashes"><error message="boom"/></testcase>
  </testsuite>
</testsuites>`;

describe("JUnit results", () => {
  it("parse the common shapes and summarise", () => {
    const s = summarizeTestRuns(parseJUnit(JUNIT));
    expect([s.passed, s.failed, s.skipped]).toEqual([1, 2, 1]);
    expect(s.failing).toEqual(["refund.test.ts › rejects refunds over the total", "refund.test.ts › crashes"]);
    expect(s.cases[0]!.name).toBe("refunds one item & returns its price");
    expect(statusOfEvidence(s, { file: "refund.test.ts", test: "refunds › rejects refunds over the total" })).toBe("failed");
    expect(statusOfEvidence(s, { file: "x", test: "test_partial" })).toBe("skipped");
    expect(statusOfEvidence(s, { file: "x", test: "something else entirely" })).toBeUndefined();
  });

  it("downgrade evidence that failed or was skipped, and raise the verdict on failures", async () => {
    const contract = parseContract(`---\nvouch: "0.1"\nid: r\ntitle: R\nintent: I\nrisk: low\nscope:\n  allow: []\n  deny: []\nlimits: {}\ncriteria:\n  - id: AC1\n    text: a\n  - id: AC2\n    text: b\n---\n`);
    const client = {
      beta: {
        messages: {
          parse: async () => ({
            model: "m",
            stop_reason: "end_turn",
            stop_details: null,
            usage: { input_tokens: 1, output_tokens: 1 },
            parsed_output: {
              criteria: [
                { id: "AC1", status: "proven", evidence: [{ file: "refund.test.ts", test: "rejects refunds over the total", note: "" }], reasoning: "asserts it" },
                { id: "AC2", status: "proven", evidence: [{ file: "refund.test.ts", test: "refunds one item & returns its price", note: "" }], reasoning: "asserts it" },
              ],
              risk: { tier: "low", blastRadius: [], reasons: [] },
              summary: "s",
            },
          }),
        },
      },
    } as unknown as Anthropic;
    const { packet } = await verifyChange(
      { contract, diff: d("src/refund.ts", "x"), subject: { repo: "a/b" }, testRun: summarizeTestRuns(parseJUnit(JUNIT)) },
      { client },
    );
    expect(packet.criteria.map((c) => c.status)).toEqual(["weak", "proven"]); // AC1's test failed in CI
    expect(packet.criteria[0]!.reasoning).toContain("downgraded from proven");
    expect(packet.verdict).toBe("attention");
    expect(packet.verdictReasons.join(" ")).toContain("2 test(s) failed in the CI results");
    expect(packet.testRun).toMatchObject({ passed: 1, failed: 2, skipped: 1 });
  });
});
