import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/** This repository's own Vouch workflow (.github/workflows/vouch.yml), as GitHub reads it. */
interface Job {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps: { uses?: string; id?: string; with?: Record<string, string> }[];
}
const workflow = parse(readFileSync(new URL("../../../.github/workflows/vouch.yml", import.meta.url), "utf8")) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};
const vouchStep = (job: Job) => job.steps.find((s) => s.uses?.startsWith("manozcodes/vouch@"))!;

describe("Vouch's own workflow", () => {
  it("verifies on pull requests and reviews, with read access and PR comments only (AC1)", () => {
    expect(Object.keys(workflow.on)).toEqual(expect.arrayContaining(["pull_request", "pull_request_review"]));
    expect(workflow.permissions).toEqual({ contents: "read" });
    const verify = workflow.jobs.vouch!;
    expect(verify.if).toBe("github.event_name == 'pull_request' || github.event_name == 'pull_request_review'");
    expect(verify.permissions).toEqual({ contents: "read", "pull-requests": "write" });
    expect(vouchStep(verify).with?.task ?? "verify").toBe("verify");
    expect(verify.outputs?.decision).toBe(`\${{ steps.${vouchStep(verify).id}.outputs.decision }}`);
  });

  it("records the decision from a separate job that has write access and never checks out the PR (AC2)", () => {
    const ledger = workflow.jobs.ledger!;
    expect(ledger.needs).toBe("vouch");
    expect(ledger.if).toBe("always() && needs.vouch.outputs.decision != ''");
    expect(ledger.permissions).toEqual({ contents: "write" });
    expect(ledger.steps.some((s) => s.uses?.startsWith("actions/checkout"))).toBe(false);
    expect(ledger.steps).toHaveLength(1);
    expect(vouchStep(ledger).with).toEqual({ task: "ledger-append", decision: "${{ needs.vouch.outputs.decision }}" });
  });

  it("runs ledger-update daily and on demand, and only then (AC3)", () => {
    expect(workflow.on.schedule).toEqual([{ cron: expect.stringMatching(/^\d+ \d+ \* \* \*$/) }]);
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    const update = workflow.jobs["ledger-update"]!;
    expect(update.if).toBe("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
    expect(update.permissions).toEqual({ contents: "write", "pull-requests": "write" });
    expect(update.steps.some((s) => s.uses?.startsWith("actions/checkout"))).toBe(false);
    expect(vouchStep(update).with).toEqual({ task: "ledger-update" });
  });

  it("runs on the owner's Claude plan, not an API key", () => {
    const w = vouchStep(workflow.jobs.vouch!).with!;
    expect(w["claude-code-oauth-token"]).toBe("${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}");
    expect(w).not.toHaveProperty("anthropic-api-key");
  });
});
