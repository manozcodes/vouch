import picomatch from "picomatch";
import type { IntentContract } from "./contract.ts";
import type { ScopeResult } from "./packet.ts";
import { isSupportFile } from "./paths.ts";

/**
 * Deterministic scope check: which changed files fall outside the contract.
 * Out-of-scope tests, fixtures, examples and docs are listed separately in
 * `outOfScopeSupport` and do not count against the change.
 */
export function checkScope(contract: Pick<IntentContract, "scope" | "limits">, changedFiles: string[]): ScopeResult {
  const opts = { dot: true };
  const allow = contract.scope.allow.length ? picomatch(contract.scope.allow, opts) : null;
  const deny = contract.scope.deny.length ? picomatch(contract.scope.deny, opts) : null;
  const max = contract.limits.maxFilesChanged;
  const outside = allow ? changedFiles.filter((f) => !allow(f)) : [];
  return {
    checked: allow !== null || deny !== null,
    filesChanged: changedFiles.length,
    outOfScope: outside.filter((f) => !isSupportFile(f)),
    outOfScopeSupport: outside.filter(isSupportFile),
    denied: deny ? changedFiles.filter((f) => deny(f)) : [],
    overFileLimit: max !== undefined && changedFiles.length > max,
  };
}

/**
 * Scope globs that match none of `files` (normally the files tracked in the repo).
 * Usually a sign the contract guessed a path; can also be a folder the work will create.
 */
export function unmatchedScopeGlobs(
  contract: Pick<IntentContract, "scope">,
  files: string[],
): { list: "allow" | "deny"; glob: string }[] {
  const out: { list: "allow" | "deny"; glob: string }[] = [];
  for (const list of ["allow", "deny"] as const) {
    for (const glob of contract.scope[list]) {
      const match = picomatch(glob, { dot: true });
      if (!files.some((f) => match(f))) out.push({ list, glob });
    }
  }
  return out;
}

/** What each lane of a contract did, and the files that fit no lane or more than one. */
export interface LaneReport {
  lanes: { id: string; files: string[]; criteria: { id: string; status: string }[] }[];
  /** Shipped-code files that match no lane's globs. */
  unlaned: string[];
  /** Files that match several lanes' globs, with the lanes. */
  shared: { file: string; lanes: string[] }[];
}

/**
 * Sort the change's files into the contract's lanes. Tests, fixtures and docs are reported in a
 * lane when they match one, but never count as outside every lane.
 */
export function checkLanes(
  contract: Pick<IntentContract, "lanes">,
  changedFiles: string[],
  criteria: { id: string; status: string }[],
): LaneReport | undefined {
  if (!contract.lanes?.length) return undefined;
  const matchers = contract.lanes.map((l) => ({ lane: l, match: picomatch(l.allow, { dot: true }) }));
  const lanes = contract.lanes.map((l) => ({
    id: l.id,
    files: [] as string[],
    criteria: l.criteria.map((id) => ({ id, status: criteria.find((c) => c.id === id)?.status ?? "unproven" })),
  }));
  const unlaned: string[] = [];
  const shared: { file: string; lanes: string[] }[] = [];
  for (const f of changedFiles) {
    const hits = matchers.filter((m) => m.match(f)).map((m) => m.lane.id);
    if (!hits.length) {
      if (!isSupportFile(f)) unlaned.push(f);
      continue;
    }
    if (hits.length > 1) shared.push({ file: f, lanes: hits });
    for (const id of hits) lanes.find((l) => l.id === id)!.files.push(f);
  }
  return { lanes, unlaned, shared };
}

/** Tracked files that more than one lane claims: where parallel work in these lanes would collide. */
export function overlappingLanes(contract: Pick<IntentContract, "lanes">, files: string[]): { file: string; lanes: string[] }[] {
  if (!contract.lanes?.length) return [];
  const matchers = contract.lanes.map((l) => ({ id: l.id, match: picomatch(l.allow, { dot: true }) }));
  return files.map((file) => ({ file, lanes: matchers.filter((m) => m.match(file)).map((m) => m.id) })).filter((x) => x.lanes.length > 1);
}
