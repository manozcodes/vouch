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
export const IntentContract = z.object({
  vouch: z.literal(SPEC_VERSION),
  id: z.string().min(1),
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
  return result.data;
}

export function serializeContract(contract: IntentContract): string {
  const { context, ...front } = IntentContract.parse(contract);
  const yamlText = stringifyYaml(front, { lineWidth: 100 }).trimEnd();
  return `---\n${yamlText}\n---\n\n${context ? `${context}\n` : ""}`;
}
