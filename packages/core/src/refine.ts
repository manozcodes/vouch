import { parseContract, serializeContract, type IntentContract } from "@vouchdev/spec";

/**
 * `vouch refine`: deterministic improvements to an Intent Contract.
 *
 * Every rule is a pure function of the contract, and applying the rules twice gives the
 * same result as applying them once. That is what makes `--check` meaningful in CI and
 * keeps a refined file stable. Judgement calls (a criterion that is too vague to test)
 * are reported as notes for a human, never rewritten.
 */
export interface RefineResult {
  contract: IntentContract;
  /** What was changed, one line each. Empty means the contract is already refined. */
  changes: string[];
  /** Advice that needs a human; never applied automatically. */
  notes: string[];
}

const SENSITIVE = /(^|\/|\*)(auth|security|payments?|billing|migrations?|crypto|secrets?)(\/|\*|$|[._-])/i;
const VAGUE =
  /\b(properly|correctly|appropriately|appropriate|as expected|should work|works well|user[- ]friendly|fast|quickly|robust|intuitive|seamless(?:ly)?|easy|nice|various|etc\.?|and\/or|handles? (?:it|this|errors) (?:gracefully|well))\b/i;

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Repeat a tidy step until its output stops changing. This makes every rule idempotent by
 * construction (refine twice = refine once), which `--check` after `--yes` depends on.
 */
function settle(step: (s: string) => string): (s: string) => string {
  return (s) => {
    let cur = s;
    for (let i = 0; i < 10; i++) {
      const next = step(cur);
      if (next === cur) return cur;
      cur = next;
    }
    return cur;
  };
}

const tidyTitle = settle((t) => squash(t).replace(/[\s.]+$/, ""));

const tidyCriterion = settle((text) => {
  let t = squash(text);
  if (/^[a-z]/.test(t)) t = t[0]!.toUpperCase() + t.slice(1);
  if (t && !/[.!?]$/.test(t)) t += ".";
  return t;
});

const tidyGlob = settle((glob) => {
  let g = glob.trim().replace(/^\.\//, "").trim();
  if (g.endsWith("/")) g += "**"; // "src/" matches no file; "src/**" is what was meant
  return g;
});

function tidyGlobs(globs: string[], list: string, changes: string[]): string[] {
  const out: string[] = [];
  for (const raw of globs) {
    const g = tidyGlob(raw);
    if (g !== raw) changes.push(`scope.${list}: "${raw}" → "${g}"${raw.trim().endsWith("/") ? " (a trailing slash matches no file)" : ""}`);
    if (!g) continue;
    if (out.includes(g)) {
      changes.push(`scope.${list}: removed duplicate "${g}"`);
      continue;
    }
    out.push(g);
  }
  return out;
}

/** Apply the refinement rules to a parsed contract. */
export function refineContract(c: IntentContract): RefineResult {
  const changes: string[] = [];
  const notes: string[] = [];

  // Strip trailing dots and spaces together: squashing first would leave "checkout ." as "checkout ",
  // which the next run would change again.
  let title = tidyTitle(c.title);
  if (!title) {
    title = c.title;
    notes.push("title is empty once tidied; give the contract a real title");
  } else if (title !== c.title) changes.push("title: tidied whitespace and trailing period");
  const intent = squash(c.intent);
  if (intent !== c.intent) changes.push("intent: tidied whitespace");

  const allow = tidyGlobs(c.scope.allow, "allow", changes);
  const deny = tidyGlobs(c.scope.deny, "deny", changes);

  const criteria: IntentContract["criteria"] = [];
  const seen = new Map<string, string>();
  for (const cr of c.criteria) {
    const text = tidyCriterion(cr.text) || cr.text;
    // Duplicates are only flagged: removing an acceptance criterion is the owner's call.
    const dup = seen.get(text.toLowerCase());
    if (dup) notes.push(`${cr.id} repeats ${dup}; remove one of them if they mean the same thing`);
    else seen.set(text.toLowerCase(), cr.id);
    if (text !== cr.text) changes.push(`${cr.id}: tidied whitespace, capitalisation or final punctuation`);
    criteria.push({ id: cr.id, text });
  }

  // Scope that reaches auth, payments, migrations… can't be low risk.
  let risk = c.risk;
  const sensitive = allow.filter((g) => SENSITIVE.test(g));
  if (risk === "low" && sensitive.length) {
    risk = "medium";
    changes.push(`risk: low → medium (scope includes ${sensitive.join(", ")})`);
  }

  // Notes: things only a human can decide.
  for (const cr of criteria) {
    const vague = VAGUE.exec(cr.text)?.[0];
    if (vague) notes.push(`${cr.id} says "${vague}": state the observable result a test could check instead`);
    if (cr.text.length > 400) notes.push(`${cr.id} is long (${cr.text.length} characters); consider splitting it into separate criteria`);
  }
  if (criteria.length > 8) notes.push(`${criteria.length} criteria; contracts with more than 8 are usually two pieces of work`);
  if (!allow.length) notes.push("no scope.allow globs, so the scope check is off; add the paths this work should touch");
  for (const g of allow.filter((g) => deny.includes(g))) notes.push(`"${g}" is both allowed and denied; the deny wins`);

  const contract: IntentContract = {
    ...c,
    title,
    intent,
    risk,
    scope: { allow, deny },
    criteria,
  };
  return { contract, changes, notes };
}

/**
 * Refine a contract file's text. `proposed` is the new file text, or null when the rules
 * change nothing (formatting-only differences don't count, so hand-written files and their
 * YAML comments are left alone unless something real changes).
 */
export function refineContractText(text: string): RefineResult & { proposed: string | null } {
  const result = refineContract(parseContract(text));
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  if (result.changes.length && /(^|\s)#\s/m.test(frontmatter)) {
    result.notes.push("this file has YAML comments; applying rewrites the header in Vouch's format and drops them");
  }
  return { ...result, proposed: result.changes.length ? serializeContract(result.contract) : null };
}

/** A compact line diff (LCS) for showing proposed changes: "- old", "+ new", "  same". */
export function lineDiff(before: string, after: string, context = 2): string {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const ops: { t: " " | "-" | "+"; s: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push({ t: " ", s: a[i++]! }), j++;
    // On a tie, removals come before additions, as in a normal diff.
    else if (i < n && (j >= m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) ops.push({ t: "-", s: a[i++]! });
    else ops.push({ t: "+", s: b[j++]! });
  }
  // Keep changed lines plus a little context around them.
  const keep = ops.map((o, k) => o.t !== " " || ops.slice(Math.max(0, k - context), k + context + 1).some((x) => x.t !== " "));
  const out: string[] = [];
  ops.forEach((o, k) => {
    if (keep[k]) out.push(`${o.t} ${o.s}`);
    else if (keep[k - 1]) out.push("  …");
  });
  return out.join("\n");
}
