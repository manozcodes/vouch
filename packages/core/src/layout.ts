const NOISE = /(^|\/)(node_modules|fixtures?|__fixtures__|__snapshots__|__mocks__|\.git)(\/|$)/i;

/**
 * Compact repository map for the contract drafter: top-level files plus every
 * directory down to the deepest level that still fits in `maxDirs` entries.
 * Fixture and snapshot folders are left out; they add tokens, not orientation.
 */
export function summarizeLayout(entries: { path: string; type: "blob" | "tree" | string }[], maxDirs = 120): string[] {
  const dirs = entries.filter((e) => e.type === "tree" && !NOISE.test(e.path)).map((e) => e.path);
  const files = entries.filter((e) => e.type === "blob" && !e.path.includes("/")).map((e) => e.path);
  const depth = (p: string) => p.split("/").length;
  let keep = dirs.filter((d) => depth(d) === 1);
  for (let d = 2; d <= 4; d++) {
    const next = dirs.filter((p) => depth(p) <= d);
    if (next.length > maxDirs) break;
    keep = next;
  }
  return [...keep.sort().map((d) => `${d}/`), ...files.sort()];
}
