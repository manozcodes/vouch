import { isTestFile, type IntentContract } from "@vouchdev/spec";

/** An existing test file from the base commit, shown to the verifier as context. */
export interface ExistingTest {
  path: string;
  content: string;
  /** Distinct search terms the file mentions (why it was picked). */
  matched: string[];
  truncated: boolean;
}

/** A test source file proper: not a snapshot, fixture, config or package manifest that merely lives under test/. */
const TEST_SOURCE = /([._-](test|spec)\.[cm]?[jt]sx?$)|(__tests__\/[^/]+\.[cm]?[jt]sx?$)|(_test\.(go|py|rs)$)|((^|\/)test_[^/]+\.py$)/i;
const NOT_SOURCE = /(^|\/)(fixtures?|__fixtures__|__snapshots__|__mocks__|node_modules)\//i;
export function isTestSource(path: string): boolean {
  return TEST_SOURCE.test(path) && !NOT_SOURCE.test(path);
}

const GENERIC = new Set(["test", "tests", "spec", "index", "main", "utils", "util", "types", "type", "common", "shared", "helpers", "constants", "config"]);

/**
 * Terms that point at tests relevant to a change: the basenames of the changed
 * source files, plus identifiers the contract quotes in backticks.
 */
export function testSearchTerms(contract: Pick<IntentContract, "intent" | "criteria" | "title">, changedFiles: string[]): string[] {
  const terms = new Set<string>();
  for (const f of changedFiles) {
    if (isTestFile(f)) continue;
    const base = f.split("/").pop()!.replace(/\.[^.]+$/, "");
    if (base.length >= 4 && !GENERIC.has(base.toLowerCase())) terms.add(base);
  }
  const text = [contract.title, contract.intent, ...contract.criteria.map((c) => c.text)].join("\n");
  for (const m of text.matchAll(/`([^`\n]{4,60})`/g)) {
    // keep the leading identifier of things like `toThrowError("")` or `vi.mock`
    const id = /[A-Za-z_$][\w$.]*/.exec(m[1]!)?.[0];
    if (id && id.length >= 4 && !GENERIC.has(id.toLowerCase())) terms.add(id);
  }
  return [...terms];
}

/** Shared leading path segments: tests next to the change rank above tests elsewhere. */
function proximity(path: string, changedFiles: string[]): number {
  const a = path.split("/");
  let best = 0;
  for (const f of changedFiles) {
    const b = f.split("/");
    let i = 0;
    while (i < a.length - 1 && i < b.length - 1 && a[i] === b[i]) i++;
    best = Math.max(best, i);
  }
  return best;
}

/**
 * Pick the most relevant existing tests within a byte budget.
 * Each term is weighted by rarity (log of total tests / tests mentioning it); terms found in more
 * than `maxTermShare` of test files say nothing and are dropped. Ties break on path proximity.
 * Tests the change itself touches are skipped: the verifier already sees them in the diff.
 */
export function selectExistingTests(input: {
  matches: { path: string; matched: string[] }[];
  changedFiles: string[];
  read: (path: string) => string;
  budgetBytes: number;
  /** Number of test source files in the repo, for rarity weighting. Defaults to the number of matches. */
  totalTests?: number;
  maxTermShare?: number;
  maxFileBytes?: number;
}): ExistingTest[] {
  const maxFile = input.maxFileBytes ?? 8 * 1024;
  const touched = new Set(input.changedFiles);
  const candidates = input.matches.filter((m) => isTestSource(m.path) && !touched.has(m.path));
  const total = Math.max(input.totalTests ?? candidates.length, 1);
  const df = new Map<string, number>();
  for (const m of candidates) for (const t of m.matched) df.set(t, (df.get(t) ?? 0) + 1);
  const limit = Math.max(3, (input.maxTermShare ?? 0.1) * total);
  const weight = (t: string) => {
    const n = df.get(t) ?? 0;
    return n && n <= limit ? Math.log((total + 1) / n) : 0;
  };
  const nameOf = (p: string) => p.split("/").pop()!;
  const nameDf = new Map<string, number>();
  for (const m of candidates) for (const t of m.matched) if (nameOf(m.path).includes(t)) nameDf.set(t, (nameDf.get(t) ?? 0) + 1);
  const scored = candidates
    .map((m) => {
      const name = nameOf(m.path);
      const inName = (t: string) => name.includes(t) && (nameDf.get(t) ?? 0) <= limit;
      const kept = m.matched.filter((t) => weight(t) > 0 || inName(t));
      // A term in the file name (e.g. jest-expect.test.ts for jest-expect.ts) counts double.
      const score = kept.reduce((a, t) => a + Math.max(weight(t), 1) * (inName(t) ? 2 : 1), 0);
      return { path: m.path, matched: kept, score, near: proximity(m.path, input.changedFiles) };
    })
    .filter((m) => m.score > 0);
  // Below half the best match, a file is more likely noise than context.
  const floor = Math.max(0, ...scored.map((m) => m.score)) / 2;
  const ranked = scored
    .filter((m) => m.score >= floor)
    .sort((x, y) => y.score - x.score || y.near - x.near || x.path.localeCompare(y.path));
  const out: ExistingTest[] = [];
  let used = 0;
  for (const m of ranked) {
    const room = Math.min(maxFile, input.budgetBytes - used);
    if (room < 1024) break;
    const full = input.read(m.path);
    const truncated = Buffer.byteLength(full) > room;
    const content = truncated ? Buffer.from(full).subarray(0, room).toString("utf8") : full;
    out.push({ path: m.path, content, matched: m.matched, truncated });
    used += Buffer.byteLength(content);
  }
  return out;
}
