import { z } from "zod";
import { IntentContract, RiskTier, SPEC_VERSION, type ContractSource } from "@vouchdev/spec";
import { structuredCall, type LlmOptions } from "./llm.ts";

const DraftOutput = z.object({
  title: z.string(),
  intent: z.string(),
  risk: RiskTier,
  riskReason: z.string(),
  scopeAllow: z.array(z.string()),
  criteria: z.array(z.string()),
  context: z.string(),
});

const SYSTEM = `You turn a human's request (usually a GitHub issue) into an Intent Contract: the precise statement of what must be true when the work is done.

Rules:
- Criteria are observable and testable. Each describes behaviour a test could assert ("Refunding item B alone returns 12.00"), never implementation ("add a refundItems function").
- 1 to 6 criteria. Prefer fewer, sharper criteria over exhaustive ones. Include an edge case or invariant only if the request implies it. When the requester says some existing behaviour must keep working, make that a criterion too.
- Do not invent requirements the request does not state or clearly imply. If the request is vague, write the narrowest reasonable reading.
- scopeAllow: glob patterns for the source code the change is expected to touch, chosen from the repository layout you are given (e.g. "packages/foo/src/bar/**"). Tests, fixtures, examples and docs outside these globs are tolerated, so focus on shipped code. Use an empty list if you genuinely cannot tell.
- risk: high if the change touches money, auth, security, data migrations or deletion, concurrency, or public API contracts; low for docs, copy, tests, or isolated UI; otherwise medium.
- context: short markdown with background a reviewer needs (links, constraints). No restating the criteria.`;

export interface DraftInput {
  id: string;
  repo: string;
  request: { title: string; body: string };
  /** Condensed directory map of the repository (see summarizeLayout), to ground scope globs. */
  repoLayout?: string[];
  /** Repository profile and approved team conventions (see repoGuidance). */
  guidance?: string;
  source?: z.infer<typeof ContractSource>;
}

export async function draftContract(input: DraftInput, opts?: LlmOptions) {
  const user = [
    `Repository: ${input.repo}`,
    input.repoLayout?.length ? `Repository layout:\n${input.repoLayout.map((p) => `- ${p}`).join("\n")}` : "",
    `Request title: ${input.request.title}`,
    `Request body:\n${input.request.body.trim() || "(empty)"}`,
    input.guidance ?? "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const { data, model, usage } = await structuredCall(DraftOutput, { system: SYSTEM, user }, opts);
  const contract = IntentContract.parse({
    vouch: SPEC_VERSION,
    id: input.id,
    title: data.title,
    intent: data.intent,
    risk: data.risk,
    scope: { allow: data.scopeAllow, deny: [] },
    limits: {},
    criteria: data.criteria.map((text, i) => ({ id: `AC${i + 1}`, text })),
    source: input.source,
    context: data.context,
  });
  return { contract, riskReason: data.riskReason, model, usage };
}
