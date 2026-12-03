import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import type Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judgeCauses, renderCausesReport, scoreCauses, type CauseRecord, type Judgement } from "./causes.ts";
import { Store } from "./store.ts";

const j = (named: Judgement["named"], causeStated = true): Judgement => ({ causeStated, cause: causeStated ? "broke ESM imports" : "", named, evidence: "e" });
const rec = (pr: number, own: Judgement, ctrl: Judgement): CauseRecord => ({ repo: "acme/shop", pr, revertedBy: pr + 1, control: 99, own, ctrl });

describe("scoreCauses", () => {
  it("compares own packets with controls over reverts that state a cause", () => {
    const s = scoreCauses([rec(1, j("yes"), j("no")), rec(2, j("partly"), j("partly")), rec(3, j("no"), j("no")), rec(4, j("no", false), j("no", false))]);
    expect(s.judged).toBe(4);
    expect(s.stated).toBe(3);
    expect(s.own).toEqual({ yes: 1, partly: 1, no: 1, rate: 0.5 });
    expect(s.control).toEqual({ yes: 0, partly: 1, no: 2, rate: 1 / 6 });
    expect(s.auc).toBeGreaterThan(0.5);
    expect(renderCausesReport(["acme/shop"], [rec(1, j("yes"), j("no"))])).toContain("| The reverted PR's own packet | 1 | 0 | 0 | 100% |");
  });
});

describe("judgeCauses", () => {
  const cwd = process.cwd();
  beforeEach(() => process.chdir(mkdtempSync(`${tmpdir()}/vouch-causes-`)));
  afterEach(() => {
    process.chdir(cwd);
    vi.unstubAllGlobals();
  });

  it("judges own and control packets blind, reading the revert PR, and caches results", async () => {
    const store = new Store("acme/shop");
    const packet = (summary: string) => ({ summary, risk: { tier: "high", reasons: ["r"], blastRadius: ["b"] }, criteria: [{ id: "AC1", status: "weak", reasoning: "why" }] });
    store.writeJson(
      {
        repo: "acme/shop",
        collectedAt: "",
        layout: [],
        skipped: [],
        cases: [
          { pr: 10, reverted: true, revertedBy: 11, title: "", url: "", mergedAt: "", intentSource: "issue", request: { title: "", body: "" }, diffBytes: 1, changedFiles: 1 },
          { pr: 20, reverted: false, title: "", url: "", mergedAt: "", intentSource: "issue", request: { title: "", body: "" }, diffBytes: 1, changedFiles: 1 },
        ],
      },
      "cases.json",
    );
    store.writeJson(packet("ALPHA warns this breaks ESM imports"), "packets", "10.json");
    store.writeJson(packet("BETA unrelated dialog tweak"), "packets", "20.json");

    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      return new Response(JSON.stringify({ number: 11, title: 'Revert "esm"', body: "This broke ESM imports for users.", html_url: "", created_at: "" }), { status: 200 });
    });
    const prompts: string[] = [];
    const client = {
      beta: {
        messages: {
          parse: async (req: { messages: { content: string }[] }) => {
            const user = req.messages[0]!.content;
            prompts.push(user);
            return {
              model: "m",
              stop_reason: "end_turn",
              stop_details: null,
              parsed_output: j(user.includes("ALPHA") ? "yes" : "no"),
              usage: { input_tokens: 1, output_tokens: 1 },
            };
          },
        },
      },
    } as unknown as Anthropic;

    const out = await judgeCauses("acme/shop", { client });
    expect(fetched[0]).toMatch(/\/repos\/acme\/shop\/issues\/11$/);
    expect(prompts).toHaveLength(2);
    for (const p of prompts) {
      expect(p).toContain("This broke ESM imports for users.");
      expect(p).not.toMatch(/own packet|control|reverted PR's own/i); // the judge isn't told which is which
    }
    expect(out).toEqual([expect.objectContaining({ pr: 10, revertedBy: 11, control: 20, own: j("yes"), ctrl: j("no") })]);

    await judgeCauses("acme/shop", { client }); // cached: no new calls
    expect(prompts).toHaveLength(2);
  });
});
