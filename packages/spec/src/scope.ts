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
