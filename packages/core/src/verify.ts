import { z } from "zod";
import {
  checkScope,
  computeVerdict,
  CriterionStatus,
  RiskTier,
  serializeContract,
  SPEC_VERSION,
  type IntentContract,
  type ProofPacket,
} from "@vouchdev/spec";
import type { ExistingTest } from "./context.ts";
import { changedFilesFromDiff, isTestFile } from "./diff.ts";
import { LlmError, structuredCall, type LlmOptions } from "./llm.ts";

const VerifierOutput = z.object({
  criteria: z.array(
    z.object({
      id: z.string(),
      status: CriterionStatus,
      evidence: z.array(
        z.object({
          file: z.string(),
          test: z.string().describe("Test name, or empty string if this evidence is not a test"),
          note: z.string(),
        }),
      ),
      reasoning: z.string(),
    }),
  ),
  risk: z.object({
    tier: RiskTier,
    blastRadius: z.array(z.string()),
    reasons: z.array(z.string()),
  }),
  summary: z.string(),
});

const SYSTEM = `You are Vouch's independent verifier. You did not write this change and you have no stake in it passing. Your job is to decide, for each acceptance criterion in an Intent Contract, whether the change PROVES it holds.

Evidence standard:
- proven: a test added or modified in this diff asserts the behaviour the criterion describes, specifically enough that the test would fail if the criterion were violated. Cite the file and test name.
- weak: there is related evidence but it falls short: the test checks something adjacent, asserts too loosely, only covers the happy path of a criterion about an edge case, or the behaviour is plausibly covered by existing tests you cannot see (say so explicitly).
- unproven: no test in the diff exercises the criterion. Implementation code alone is NEVER proof, however correct it looks.
- Existing tests (from the base commit, before this change) are context, not part of the diff. They passed BEFORE the change, so they can never prove new behaviour the change introduces or a bug it fixes. They can prove a criterion only when it is about behaviour that must keep working (e.g. "existing X still does Y") and a listed test asserts exactly that. If a diff edits an existing test, judge the edited version from the diff. A criterion about new behaviour with only existing-test coverage is at most weak.
- When unsure between two levels, choose the lower one. A false "proven" is the worst mistake you can make; a false "weak" only costs a reviewer a minute.

Also assess risk independently of the contract's declared tier:
- tier: high if the change touches money, auth, security, data migration/deletion, concurrency, or public API contracts; low for docs, tests, copy, isolated UI; else medium.
- blastRadius: the modules, features, or callers that could break if this change is wrong (from what the diff shows).

summary: two sentences a busy reviewer reads first — what the change does and the single most important thing to check.

Return exactly one result per criterion id in the contract, in the same order.`;

export interface VerifyInput {
  contract: IntentContract;
  diff: string;
  subject: ProofPacket["subject"];
  /** Related tests that already existed before the change (see selectExistingTests). */
  existingTests?: ExistingTest[];
}

export async function verifyChange(input: VerifyInput, opts?: LlmOptions) {
  const changedFiles = changedFilesFromDiff(input.diff);
  const testFiles = changedFiles.filter(isTestFile);
  const user = [
    `## Intent Contract\n\n${serializeContract(input.contract)}`,
    `## Changed files (${changedFiles.length}; ${testFiles.length} look like tests)\n${changedFiles.map((f) => `- ${f}${isTestFile(f) ? "  [test]" : ""}`).join("\n")}`,
    `## Diff\n\n\`\`\`diff\n${input.diff}\n\`\`\``,
    ...(input.existingTests?.length
      ? [
          `## Existing tests at the base commit (${input.existingTests.length}; NOT part of this change, they passed before it)\n\n` +
            input.existingTests
              .map((t) => `### ${t.path}${t.truncated ? " (truncated)" : ""}\n\n\`\`\`\n${t.content}\n\`\`\``)
              .join("\n\n"),
        ]
      : []),
  ].join("\n\n");

  const { data, model, usage } = await structuredCall(VerifierOutput, { system: SYSTEM, user }, opts);

  const byId = new Map(data.criteria.map((c) => [c.id, c]));
  const missing = input.contract.criteria.filter((c) => !byId.has(c.id)).map((c) => c.id);
  if (missing.length) throw new LlmError(`Verifier skipped criteria: ${missing.join(", ")}`);

  const criteria = input.contract.criteria.map((c) => {
    const r = byId.get(c.id)!;
    return {
      id: c.id,
      status: r.status,
      reasoning: r.reasoning,
      evidence: r.evidence.map((e) => ({ file: e.file, note: e.note, ...(e.test ? { test: e.test } : {}) })),
    };
  });
  const scope = checkScope(input.contract, changedFiles);
  // The stricter of the declared and assessed risk wins: a contract can't talk its way out of review.
  const order = { low: 0, medium: 1, high: 2 } as const;
  const tier = order[data.risk.tier] >= order[input.contract.risk] ? data.risk.tier : input.contract.risk;
  const risk = { ...data.risk, tier };
  const { verdict, reasons } = computeVerdict({ criteria, scope, risk });

  const packet: ProofPacket = {
    vouch: SPEC_VERSION,
    contractId: input.contract.id,
    subject: input.subject,
    generatedAt: new Date().toISOString(),
    verifier: { model },
    criteria,
    scope,
    risk,
    verdict,
    verdictReasons: reasons,
    summary: data.summary,
  };
  return { packet, usage };
}
