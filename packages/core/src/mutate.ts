import { isSupportFile } from "@vouchdev/spec";
import { DEFAULT_ECOSYSTEMS, type Ecosystems } from "./ecosystems.ts";
import { parseDiff } from "./impact.ts";

/**
 * Deliberate bugs ("mutants") for the lines a change adds to shipped code. Each one changes a
 * single operator or literal on a single line. If the tests still pass with the bug in, they
 * don't really check that code. Plain text rules, so they work for any language; they skip
 * comments and imports, and need spaces around operators so `=>`, `->` and generics are left alone.
 */
export interface Mutant {
  file: string;
  /** 1-based line in the file after the change. */
  line: number;
  /** The text that changed, and what it became. */
  from: string;
  to: string;
  /** The whole file with this one bug in it. */
  content: string;
}

const SWAP = (a: string, b: string) => (m: string) => (m === a ? b : a);
const OPERATORS: { re: RegExp; to: (m: string) => string }[] = [
  { re: /===|!==/g, to: SWAP("===", "!==") },
  { re: /(?<![=!<>])==(?!=)|(?<!!)!=(?!=)/g, to: SWAP("==", "!=") },
  { re: /(?<=\s)(?:<=|>=|<|>)(?=\s)/g, to: (m) => ({ "<": ">=", ">=": "<", ">": "<=", "<=": ">" })[m]! },
  { re: /(?<=\s)(?:&&|\|\|)(?=\s)/g, to: SWAP("&&", "||") },
  { re: /(?<=\s)(?:and|or)(?=\s)/g, to: SWAP("and", "or") },
  { re: /\b(?:true|false)\b/g, to: SWAP("true", "false") },
  { re: /\b(?:True|False)\b/g, to: SWAP("True", "False") },
  { re: /(?<=\s)[+-](?=\s)/g, to: SWAP("+", "-") },
  { re: /(?<![\w.])\d+(?![\w.])/g, to: (n) => String(Number(n) + 1) },
];
const SKIP = /^\s*(\/\/|#|\*|\/\*|--|;|import\b|from\b|package\b|use\b|require\b|using\b|#include)/;
/**
 * Prose (help text, a doc string, a template's text) rather than code: no code punctuation, and
 * not a statement that needs none (Python's `return a and b`, Ruby's `unless x`).
 */
const isProse = (line: string) =>
  !/[=(){};:,]/.test(line) && !/^\s*(return|if|elif|else|while|for|yield|assert|raise|throw|case|when|unless|until|guard|defer|go)\b/.test(line);

/** Is position `at` inside a quoted string on this line? Counts unescaped quotes before it. */
function inString(line: string, at: number): boolean {
  for (const q of ['"', "'", "`"]) {
    let n = 0;
    for (let i = 0; i < at; i++) if (line[i] === q && line[i - 1] !== "\\") n++;
    if (n % 2 === 1) return true;
  }
  return false;
}

export function mutantsFor(
  diff: string,
  read: (path: string) => string | undefined,
  eco: Ecosystems = DEFAULT_ECOSYSTEMS,
  max = 20,
): Mutant[] {
  // Per line, every possible single change; then take one from each line in turn, so a few
  // busy lines can't use up the whole budget.
  const perLine: Mutant[][] = [];
  for (const f of parseDiff(diff)) {
    if (!eco.isCode(f.file) || isSupportFile(f.file)) continue;
    const content = read(f.file);
    if (content === undefined) continue;
    const lines = content.split("\n");
    const used = new Set<number>();
    for (const added of f.added) {
      if (!added.trim() || SKIP.test(added) || isProse(added)) continue;
      const at = lines.findIndex((l, i) => !used.has(i) && l === added);
      if (at < 0) continue;
      used.add(at);
      const here: Mutant[] = [];
      for (const op of OPERATORS) {
        for (const m of added.matchAll(op.re)) {
          if (inString(added, m.index!)) continue; // a string's contents aren't logic
          const to = op.to(m[0]);
          if (to === m[0]) continue;
          const mutated = added.slice(0, m.index) + to + added.slice(m.index! + m[0].length);
          here.push({ file: f.file, line: at + 1, from: m[0], to, content: [...lines.slice(0, at), mutated, ...lines.slice(at + 1)].join("\n") });
        }
      }
      if (here.length) perLine.push(here);
    }
  }
  const out: Mutant[] = [];
  for (let round = 0; out.length < max && perLine.some((l) => l.length > round); round++) {
    for (const l of perLine) if (l[round] && out.length < max) out.push(l[round]!);
  }
  return out;
}

/** The run results, as facts for the verifier. */
export function renderRunForPrompt(input: {
  commands?: { name: string; ok: boolean; exitCode: number | null; timedOut: boolean; durationMs: number; outputTail: string }[];
  mutation?: { baseline: string; reason?: string; total: number; killed: number; survived: { file: string; line: number; from: string; to: string }[]; notRun: number };
}): string {
  const lines = ["## Checks Vouch ran just now (facts, not claims)", ""];
  for (const c of input.commands ?? []) {
    lines.push(
      `- ${c.name}: ${c.ok ? "passed" : c.timedOut ? "TIMED OUT" : `FAILED (exit ${c.exitCode})`} in ${Math.round(c.durationMs / 1000)}s` +
        (c.ok ? "" : `\n  last output:\n  ${c.outputTail.trim().split("\n").slice(-8).join("\n  ")}`),
    );
  }
  const m = input.mutation;
  if (m) {
    if (m.baseline !== "passed") lines.push(`- deliberate bugs: not tried (${m.reason ?? m.baseline})`);
    else {
      lines.push(`- deliberate bugs in the changed lines: the tests caught ${m.killed} of ${m.total - m.notRun}${m.notRun ? ` (${m.notRun} not tried, out of time)` : ""}.`);
      if (m.survived.length) {
        lines.push("  Not caught (the tests still passed with these bugs in):", ...m.survived.map((s) => `  - ${s.file}:${s.line}: \`${s.from}\` → \`${s.to}\``));
      }
    }
  }
  return lines.join("\n");
}
