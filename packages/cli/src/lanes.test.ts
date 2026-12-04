import { describe, expect, it } from "vitest";
import { GitHubApi } from "./github.ts";
import { laneSignals, openPrs } from "./lanes.ts";

describe("lane checks", () => {
  const others = [
    { number: 42, headRef: "me", files: ["src/a.ts"] },
    { number: 7, headRef: "agent/7-refunds-ui", files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"] },
    { number: 9, headRef: "docs", files: ["docs/x.md"] },
  ];

  it("names other open PRs that edit the same files", () => {
    const s = laneSignals({ pr: 42, files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"], others });
    expect(s).toEqual([
      "also changed by open PR #7 (agent/7-refunds-ui): src/a.ts, src/b.ts, src/c.ts and 1 more. Overlapping edits from parallel work fail more often; merge one first, or give each its own files",
    ]);
    expect(laneSignals({ pr: 42, files: ["src/z.ts"], others })).toEqual([]); // separate lanes: nothing to say
  });

  it("names other open PRs working on the same contract, by id or issue number", () => {
    const s = laneSignals({ pr: 42, files: [], contractId: "7-refunds", others });
    expect(s).toEqual([
      "contract 7-refunds is also being worked on in open PR #7. If its steps depend on each other, one agent working in order does better than several in parallel; if they're independent, give each PR its own files",
    ]);
    expect(laneSignals({ pr: 42, files: [], contractId: "7-refunds", others: [{ number: 8, headRef: "fix-17-tax", files: [] }] })).toEqual([]); // 17 isn't 7
  });

  it("reads open PRs and their files from GitHub, capped", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      const path = new URL(url).pathname;
      if (path.endsWith("/pulls")) return new Response(JSON.stringify([1, 2, 3].map((n) => ({ number: n, head: { ref: `b${n}` } }))));
      const n = /pulls\/(\d+)\/files/.exec(path)![1];
      return new Response(JSON.stringify([{ filename: `f${n}.ts` }]));
    }) as typeof fetch;
    const prs = await openPrs(new GitHubApi("https://api", "acme/shop", "t", fetchImpl), 2);
    expect(prs).toEqual([
      { number: 1, headRef: "b1", files: ["f1.ts"] },
      { number: 2, headRef: "b2", files: ["f2.ts"] },
    ]);
    expect(calls).toHaveLength(3); // the list, then two PRs' files
  });
});
