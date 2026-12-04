import type { GitHubApi } from "./github.ts";

/**
 * Lane checks: parallel agents work best in lanes that don't overlap. Edits to the same files
 * from separate PRs fail noticeably more often, and splitting one piece of work whose steps
 * depend on each other across several agents does worse than one agent working in order. These
 * checks spot both among the repository's open PRs and report them as facts, never as a gate.
 */
export interface OpenPr {
  number: number;
  headRef: string;
  files: string[];
}

export function laneSignals(input: { pr: number; files: string[]; contractId?: string; others: OpenPr[] }): string[] {
  const mine = new Set(input.files);
  const out: string[] = [];
  for (const o of input.others) {
    if (o.number === input.pr) continue;
    const shared = o.files.filter((f) => mine.has(f));
    if (shared.length) {
      const list = shared.length > 3 ? `${shared.slice(0, 3).join(", ")} and ${shared.length - 3} more` : shared.join(", ");
      out.push(`also changed by open PR #${o.number} (${o.headRef}): ${list}. Overlapping edits from parallel work fail more often; merge one first, or give each its own files`);
    }
  }
  if (input.contractId) {
    const id = input.contractId;
    const num = /^(\d+)-/.exec(id)?.[1];
    const same = input.others.filter(
      (o) => o.number !== input.pr && (o.headRef.includes(id) || (num !== undefined && new RegExp(`(^|\\D)${num}(\\D|$)`).test(o.headRef))),
    );
    if (same.length) {
      out.push(
        `contract ${id} is also being worked on in open PR${same.length > 1 ? "s" : ""} ${same.map((o) => `#${o.number}`).join(", ")}. If its steps depend on each other, one agent working in order does better than several in parallel; if they're independent, give each PR its own files`,
      );
    }
  }
  return out;
}

/** Open PRs and their files, capped so a busy repository can't make the check slow or costly. */
export async function openPrs(gh: GitHubApi, maxPrs = 30): Promise<OpenPr[]> {
  const pulls = await gh.list<{ number: number; head: { ref: string } }>("/pulls?state=open&sort=updated&direction=desc", 1);
  const out: OpenPr[] = [];
  for (const p of pulls.slice(0, maxPrs)) {
    const files = await gh.list<{ filename: string }>(`/pulls/${p.number}/files`, 3);
    out.push({ number: p.number, headRef: p.head.ref, files: files.map((f) => f.filename) });
  }
  return out;
}
