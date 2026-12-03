export { isSupportFile, isTestFile } from "@vouchdev/spec";

/** Files touched by a unified diff (`git diff` / GitHub `.diff` format). */
export function changedFilesFromDiff(diff: string): string[] {
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m?.[2]) files.add(m[2]);
  }
  return [...files];
}
