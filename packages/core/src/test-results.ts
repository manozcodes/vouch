import { isTestFile } from "@vouchdev/spec";
import { parseDiff } from "./impact.ts";

/**
 * "Proven" means a test in the change asserts the criterion. On its own that can't tell whether
 * the test runs or passes, so two checks are deterministic, made by rule and not by the model:
 *  - skipped or focused tests added in the diff are flagged (they prove nothing, or hide others);
 *  - with CI test results (JUnit XML), failures raise the verdict and evidence that points at a
 *    failed or skipped test is downgraded.
 */

/** Markers that skip, disable or focus a test, across common test frameworks. */
const SKIP_MARKERS: [RegExp, string][] = [
  [/\b(?:it|test|describe|context|suite)\.(skip|only|todo|fixme)\s*\(/, "$&"],
  [/\b(?:xit|xtest|xdescribe|xcontext|fit|fdescribe|ftest)\s*\(/, "$&"],
  [/^\s*(?:xit|xdescribe|xcontext|xspecify|fit|fdescribe|fcontext)\b(?=\s+['"])/, "$&"], // RSpec: xit 'does x' do
  [/@pytest\.mark\.(?:skip|skipif|xfail)\b|@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b|\bpytest\.skip\s*\(|\bself\.skipTest\s*\(/, "$&"],
  [/\bt\.Skip(?:f|Now)?\s*\(/, "$&"],
  [/@(?:Disabled|Ignore)\b/, "$&"],
  [/#\[ignore\]/, "$&"],
  [/\[(?:Ignore|Fact\s*\(\s*Skip\s*=|Theory\s*\(\s*Skip\s*=)/, "$&"],
  [/\bmarkTest(?:Skipped|Incomplete)\s*\(/, "$&"],
  [/\bXCTSkip(?:If|Unless)?\b/, "$&"],
  [/@tag\s+(?::skip|skip:)/, "$&"],
  [/^\s*(?:skip|pending)\b(?:\s|\(|$)/, "$&"],
];

/** Added lines in test files that skip or focus tests. */
export function skippedOrFocusedTests(diff: string): string[] {
  const out: string[] = [];
  for (const f of parseDiff(diff)) {
    if (!isTestFile(f.file)) continue;
    const hits = new Set<string>();
    for (const line of f.added) {
      for (const [re] of SKIP_MARKERS) {
        const m = re.exec(line);
        if (m) hits.add(m[0].trim());
      }
    }
    if (hits.size) out.push(`${f.file}: adds skipped or focused tests (${[...hits].slice(0, 3).map((h) => `\`${h}\``).join(", ")}); a skipped test proves nothing and a focused one hides the rest`);
  }
  return out;
}

export interface TestCaseResult {
  name: string;
  classname: string;
  file: string;
  status: "passed" | "failed" | "skipped";
}

export interface TestRunSummary {
  passed: number;
  failed: number;
  skipped: number;
  /** "classname › name" of failed and skipped cases (capped). */
  failing: string[];
  skippedNames: string[];
  cases: TestCaseResult[];
}

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const attr = (attrs: string, name: string) => unescape(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(attrs)?.[1] ?? "");

/** Parse JUnit XML (the format most test runners can write). Tolerant: unknown structure is skipped. */
export function parseJUnit(xml: string): TestCaseResult[] {
  const cases: TestCaseResult[] = [];
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const attrs = m[1] ?? "";
    const body = m[2] ?? "";
    const status = /<(?:failure|error)\b/.test(body) ? "failed" : /<skipped\b/.test(body) ? "skipped" : "passed";
    cases.push({ name: attr(attrs, "name"), classname: attr(attrs, "classname"), file: attr(attrs, "file"), status });
  }
  return cases;
}

export function summarizeTestRuns(cases: TestCaseResult[]): TestRunSummary {
  const label = (c: TestCaseResult) => [c.classname || c.file, c.name].filter(Boolean).join(" › ");
  return {
    passed: cases.filter((c) => c.status === "passed").length,
    failed: cases.filter((c) => c.status === "failed").length,
    skipped: cases.filter((c) => c.status === "skipped").length,
    failing: cases.filter((c) => c.status === "failed").map(label).slice(0, 50),
    skippedNames: cases.filter((c) => c.status === "skipped").map(label).slice(0, 50),
    cases,
  };
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** The run status of the test a piece of evidence cites, if the results contain it. */
export function statusOfEvidence(summary: TestRunSummary, evidence: { file: string; test?: string }): TestCaseResult["status"] | undefined {
  if (!evidence.test) return undefined;
  const want = norm(evidence.test);
  const last = norm(evidence.test.split(/›|>/).pop() ?? evidence.test);
  const hit = summary.cases.find((c) => {
    const name = norm(c.name);
    return name === want || name === last || want.endsWith(name) || (name.length > 8 && name.endsWith(last));
  });
  return hit?.status;
}

/** Test-results section of the verifier prompt. */
export function renderTestRunForPrompt(s: TestRunSummary): string {
  return [
    `## Test results from CI (facts: ${s.passed} passed, ${s.failed} failed, ${s.skipped} skipped)`,
    "A test that failed or was skipped proves nothing, even if it asserts the right thing.",
    ...(s.failing.length ? ["Failed:", ...s.failing.slice(0, 20).map((n) => `- ${n}`)] : []),
    ...(s.skippedNames.length ? ["Skipped:", ...s.skippedNames.slice(0, 20).map((n) => `- ${n}`)] : []),
  ].join("\n");
}
