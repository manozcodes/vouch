import { z } from "zod";
import { serializeContract, type IntentContract, type ProofPacket, type SuggestedTest } from "@vouchdev/spec";
import type { ExistingTest } from "./context.ts";
import { FENCE_RULE, fence } from "./injection.ts";
import { structuredCall, type LlmOptions } from "./llm.ts";

const SuggestOutput = z.object({
  tests: z.array(
    z.object({
      criterionIds: z.array(z.string()),
      path: z.string().describe("Repo-relative path for a NEW test file, next to similar tests"),
      code: z.string().describe("The complete test file"),
      note: z.string().describe("One line: what the test asserts and why it would fail if the criterion broke"),
    }),
  ),
  manualChecks: z.array(z.object({ criterionId: z.string(), steps: z.string() })),
});

const SYSTEM = `You write the tests that are missing. A verifier judged a code change against acceptance criteria; some criteria are unproven or only weakly proven. For each of those, write the test that WOULD prove it.

Rules:
- Each test must fail if the criterion were violated. Assert the observable behaviour the criterion states, not implementation details.
- Match the repository's test framework, file naming, imports and style, as shown in the diff and the existing tests. Import from the real modules the change touches; never invent APIs the diff doesn't show.
- Put each test in a NEW file path next to similar tests (never an existing file). Group criteria into one file when they test the same unit.
- Prefer real objects over mocks; mock only what can't run in a unit test (network, clock, filesystem outside a temp dir).
- If a criterion can't reasonably be tested automatically (visual layout, third-party service), add a manual check with short numbered steps instead of a fake test.
- Cover only the criteria you are given. Return complete, runnable files.

${FENCE_RULE}`;

/** Draft tests (or manual checks) for the criteria a Proof Packet left unproven or weak. */
export async function suggestMissingTests(
  input: { contract: IntentContract; packet: ProofPacket; diff: string; existingTests?: ExistingTest[]; guidance?: string },
  opts?: LlmOptions,
): Promise<{ tests: SuggestedTest[]; manualChecks: { criterionId: string; steps: string }[]; usage: { inputTokens: number; outputTokens: number } }> {
  const gaps = input.packet.criteria.filter((c) => c.status !== "proven");
  if (!gaps.length) return { tests: [], manualChecks: [], usage: { inputTokens: 0, outputTokens: 0 } };
  const textById = new Map(input.contract.criteria.map((c) => [c.id, c.text]));
  const user = [
    `## Intent Contract\n\n${serializeContract(input.contract)}`,
    `## Criteria that need a test\n\n${gaps.map((c) => `- ${c.id} (${c.status}): ${textById.get(c.id)}\n  Verifier: ${c.reasoning}`).join("\n")}`,
    `## Diff\n\n${fence("diff", `\`\`\`diff\n${input.diff}\n\`\`\``).text}`,
    ...(input.existingTests?.length
      ? [`## Existing tests (for framework and style)\n\n${input.existingTests.map((t) => `### ${t.path}\n\n\`\`\`\n${t.content}\n\`\`\``).join("\n\n")}`]
      : []),
    ...(input.guidance ? [input.guidance] : []),
  ].join("\n\n");
  const { data, usage } = await structuredCall(SuggestOutput, { system: SYSTEM, user }, opts);
  const wanted = new Set(gaps.map((c) => c.id));
  return {
    tests: data.tests
      .map((t) => ({ ...t, criterionIds: t.criterionIds.filter((id) => wanted.has(id)) }))
      .filter((t) => t.criterionIds.length && t.code.trim()),
    manualChecks: data.manualChecks.filter((m) => wanted.has(m.criterionId)),
    usage,
  };
}
