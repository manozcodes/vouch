import { readFileSync } from "node:fs";
import { contractEdits, loadEcosystemsFrom, type Ecosystems, DEFAULT_ECOSYSTEMS } from "@vouchdev/core";
import { DEFAULT_POLICY, parseContract, parsePolicy, type ContractCheck, type IntentContract, type MergePolicy } from "@vouchdev/spec";
import type { LocalRepo } from "./repo.ts";

/**
 * Vouch's own configuration as the *target branch* has it: contracts, approved conventions,
 * the repo profile and ecosystem packs. A change under review can edit these files too, so
 * anything that shapes the judgement is read from here, never from the change itself. Local
 * edits take effect once they're merged into the target branch.
 */
export class TrustedConfig {
  constructor(
    private readonly repo: LocalRepo,
    /** Commit of the target branch's tip, or undefined if there is none (a repo with no base yet). */
    readonly sha: string | undefined,
    /** Human-readable name of the target, e.g. "origin/main". */
    readonly ref: string,
  ) {}

  /** A file as the target branch has it; undefined if it doesn't exist there. */
  file(path: string): string | undefined {
    if (!this.sha) return undefined;
    try {
      return this.repo.show(this.sha, path);
    } catch {
      return undefined;
    }
  }

  /** Files directly in `dir` on the target branch. */
  list(dir: string): string[] {
    if (!this.sha) return [];
    try {
      return this.repo
        .run("ls-tree", "--name-only", `${this.sha}:${dir}`)
        .split("\n")
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Ecosystem packs from the target branch (built-ins only if it has none). */
  ecosystems(): Ecosystems {
    const names = this.list(".vouch/packs").filter((f) => /\.ya?ml$/.test(f)).sort();
    if (!names.length) return DEFAULT_ECOSYSTEMS;
    return loadEcosystemsFrom(names.map((name) => ({ name, text: this.file(`.vouch/packs/${name}`) ?? "" })));
  }

  /**
   * The merge policy as the target branch has it, or the built-in defaults (shadow mode) when it
   * has none. A broken policy on the target branch is an error, not a silent fallback: falling
   * back would quietly drop the team's extra rules.
   */
  policy(): { policy: MergePolicy; source: "target-branch" | "defaults" } {
    const text = this.file(".vouch/policy.yml");
    return text === undefined ? { policy: DEFAULT_POLICY, source: "defaults" } : { policy: parsePolicy(text), source: "target-branch" };
  }

  /**
   * Resolve the contract to judge against. The working copy picks *which* contract (path); the
   * target branch decides *what it says*. Edits in the change are reported, never applied.
   */
  contract(path: string): { contract: IntentContract; check: ContractCheck } {
    const working = readFileSync(this.repo.path(path), "utf8");
    const base = this.file(path);
    if (base === undefined) {
      return { contract: parseContract(working), check: { status: "new", ref: this.ref, edits: [] } };
    }
    const trusted = parseContract(base);
    if (base === working) return { contract: trusted, check: { status: "base", ref: this.ref, edits: [] } };
    let edits: string[];
    try {
      const mine = parseContract(working);
      edits = contractEdits(trusted, mine);
      if (trusted.context.trim() !== mine.context.trim()) edits.push("context (the markdown body) rewritten");
      if (!edits.length) edits = ["formatting only"];
    } catch (e) {
      edits = [`the edited contract doesn't parse: ${(e as Error).message.split("\n")[0]}`];
    }
    return { contract: trusted, check: { status: "changed", ref: this.ref, edits } };
  }
}

/** The trusted view for a base branch (default: origin's default branch, else main/master). */
export function trustedConfig(repo: LocalRepo, base?: string): TrustedConfig {
  let ref = base;
  try {
    ref ??= repo.defaultBase();
    return new TrustedConfig(repo, repo.resolve(ref), ref);
  } catch {
    return new TrustedConfig(repo, undefined, ref ?? "(none)");
  }
}
