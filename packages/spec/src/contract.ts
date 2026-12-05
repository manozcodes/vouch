import { z } from "zod";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export const SPEC_VERSION = "0.1";

export const RiskTier = z.enum(["low", "medium", "high"]);
export type RiskTier = z.infer<typeof RiskTier>;

export const Criterion = z.object({
  /** Stable id, e.g. "AC1". Referenced by Proof Packets. */
  id: z.string().regex(/^[A-Za-z][\w-]*$/),
  /** One observable, testable statement of "done". */
  text: z.string().min(1),
});
export type Criterion = z.infer<typeof Criterion>;

/**
 * A lane: one part of the work with its own files and criteria, so parallel agents (or people)
 * can each take one without touching the others' files.
 */
export const Lane = z.object({
  id: z.string().regex(/^[A-Za-z][\w-]*$/),
  /** Globs this lane's work may touch. Lanes shouldn't overlap: shared files are where parallel work collides. */
  allow: z.array(z.string()).min(1),
  /** The criteria this lane is responsible for (ids from the contract). */
  criteria: z.array(z.string()).default([]),
});
export type Lane = z.infer<typeof Lane>;

export const ContractSource = z.object({
  kind: z.enum(["github-issue", "github-pr", "linear", "manual"]),
  /** e.g. "owner/repo#123" */
  ref: z.string().optional(),
});

/**
 * Intent Contract: what the human wants, what "done" means, and the limits
 * the executing agent must stay inside. Stored as `.vouch/intents/<id>.md`:
 * YAML frontmatter (machine-readable) + markdown body (free-form context).
 */
/** Safe contract ids: one path segment, no traversal. */
export const CONTRACT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export function isSafeContractId(id: string): boolean {
  return CONTRACT_ID.test(id) && !id.includes("..");
}

export const IntentContract = z.object({
  vouch: z.literal(SPEC_VERSION),
  /** Also the file name (.vouch/intents/<id>.md), so it must be a safe single path segment. */
  id: z
    .string()
    .regex(CONTRACT_ID, "use letters, digits, '.', '_' or '-' (it becomes a file name), starting with a letter or digit")
    .refine((id) => !id.includes(".."), "can't contain '..'"),
  title: z.string().min(1),
  intent: z.string().min(1),
  risk: RiskTier,
  scope: z.object({
    /** Globs the change may touch. Empty = no scope declared (check skipped). */
    allow: z.array(z.string()).default([]),
    /** Globs the change must never touch, even if allowed above. */
    deny: z.array(z.string()).default([]),
  }),
  limits: z
    .object({
      maxFilesChanged: z.number().int().positive().optional(),
    })
    .default({}),
  criteria: z.array(Criterion).min(1),
  source: ContractSource.optional(),
  /**
   * The person's own words, exactly as they asked (title, body and their answers to the
   * interview). Criteria are a paraphrase; this is what they paraphrase. Passed verbatim to the
   * verifier and to coding agents, so nothing is lost between the person and the work.
   */
  request: z.string().max(20_000).optional(),
  /**
   * The least review this work gets, whatever the merge policy allows: "always" means a person
   * approves every change, "sample" rules out auto-merge. It can only make the policy stricter.
   */
  review: z.enum(["always", "sample"]).optional(),
  /** Named checks from policy.yml that prove this work (e.g. [test, smoke]); run by `vouch verify --run`. */
  checks: z.array(z.string()).optional(),
  /** Optional split of the work into lanes (see Lane). Two or more when given. */
  lanes: z.array(Lane).min(2).optional(),
  /** Markdown body: background, constraints, links. Not in frontmatter. */
  context: z.string().default(""),
});
export type IntentContract = z.infer<typeof IntentContract>;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export class ContractParseError extends Error {
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(issues.length ? `${message}\n- ${issues.join("\n- ")}` : message);
    this.name = "ContractParseError";
  }
}

export function parseContract(markdown: string): IntentContract {
  const match = FRONTMATTER.exec(markdown);
  if (!match) throw new ContractParseError("Contract must start with a YAML frontmatter block (---).");
  const [, yamlText = "", body = ""] = match;
  let data: unknown;
  try {
    data = parseYaml(yamlText);
  } catch (e) {
    throw new ContractParseError(`Invalid YAML frontmatter: ${(e as Error).message}`);
  }
  if (typeof data !== "object" || data === null) {
    throw new ContractParseError("Frontmatter must be a YAML mapping.");
  }
  const result = IntentContract.safeParse({ ...data, context: body.trim() });
  if (!result.success) {
    throw new ContractParseError(
      "Invalid Intent Contract.",
      result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    );
  }
  const ids = result.data.criteria.map((c) => c.id);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupes.length) throw new ContractParseError(`Duplicate criterion ids: ${[...new Set(dupes)].join(", ")}`);
  if (result.data.lanes) {
    const laneIds = result.data.lanes.map((l) => l.id);
    const dupLanes = laneIds.filter((id, i) => laneIds.indexOf(id) !== i);
    if (dupLanes.length) throw new ContractParseError(`Duplicate lane ids: ${[...new Set(dupLanes)].join(", ")}`);
    const unknown = result.data.lanes.flatMap((l) => l.criteria.filter((c) => !ids.includes(c)).map((c) => `${l.id}: ${c}`));
    if (unknown.length) throw new ContractParseError(`Lanes name criteria that don't exist: ${unknown.join(", ")}`);
  }
  return result.data;
}

export function serializeContract(contract: IntentContract): string {
  const { context, ...front } = IntentContract.parse(contract);
  const yamlText = stringifyYaml(front, { lineWidth: 100 }).trimEnd();
  return `---\n${yamlText}\n---\n\n${context ? `${context}\n` : ""}`;
}
