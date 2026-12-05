import { readFileSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { parseContract, type IntentContract } from "@vouchdev/spec";
import { describe, expect, it } from "vitest";
import { changedManifests, verifyChange } from "./index.ts";

/** The hunk from Vouch's own PR #3: three lines of context, none of them the section name. */
const YAML_HUNK = `diff --git a/packages/cli/package.json b/packages/cli/package.json
--- a/packages/cli/package.json
+++ b/packages/cli/package.json
@@ -15,6 +15,7 @@
     "@modelcontextprotocol/server": "^2.4.0",
     "@vouchdev/core": "workspace:^",
     "@vouchdev/spec": "workspace:^",
+    "yaml": "^2.9.1",
     "zod": "^4.6.7"
   },
`;
const PACKAGE_JSON = `{
  "name": "@vouchdev/cli",
  "devDependencies": {
    "@anthropic-ai/sdk": "^1.16.0",
    "@modelcontextprotocol/server": "^2.4.0",
    "@vouchdev/core": "workspace:^",
    "@vouchdev/spec": "workspace:^",
    "yaml": "^2.9.1",
    "zod": "^4.6.7"
  }
}
`;
const file = (path: string, body = "+x\n") => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}`;

describe("changed package manifests", () => {
  it("are read whole after the change; lockfiles, build config, test fixtures and deleted files are left out", () => {
    const diff = [YAML_HUNK, file("pnpm-lock.yaml"), file("tsconfig.json"), file("test/fixtures/package.json"), file("gone/pyproject.toml"), file("Cargo.toml")].join("");
    const files: Record<string, string> = { "packages/cli/package.json": PACKAGE_JSON, "Cargo.toml": "[package]\nname = \"x\"\n", "pnpm-lock.yaml": "lock", "tsconfig.json": "{}", "test/fixtures/package.json": "{}" };
    const got = changedManifests(diff, (p) => files[p]);
    expect(got.map((m) => m.path)).toEqual(["packages/cli/package.json", "Cargo.toml"]);
    expect(got[0]).toEqual({ path: "packages/cli/package.json", content: PACKAGE_JSON, truncated: false });
  });

  it("are capped per file and in number", () => {
    const diff = ["a", "b", "c"].map((d) => file(`${d}/package.json`)).join("");
    const got = changedManifests(diff, () => "x".repeat(100), undefined, { maxFiles: 2, maxBytes: 10 });
    expect(got).toEqual([
      { path: "a/package.json", content: "xxxxxxxxxx", truncated: true },
      { path: "b/package.json", content: "xxxxxxxxxx", truncated: true },
    ]);
  });

  it("reach the verifier, so it can see which section a changed line is in", async () => {
    const contract: IntentContract = parseContract(readFileSync(new URL("../../../examples/intents/142-refund-flow.md", import.meta.url), "utf8"));
    const prompts: { system: string; user: string }[] = [];
    const client = {
      beta: {
        messages: {
          parse: async (req: { system: string | { text: string }[]; messages: { content: string }[] }) => {
            prompts.push({ system: typeof req.system === "string" ? req.system : req.system.map((s) => s.text).join(""), user: req.messages[0]!.content });
            return {
              model: "claude-opus-5-5",
              stop_reason: "end_turn",
              stop_details: null,
              parsed_output: {
                criteria: contract.criteria.map((c) => ({ id: c.id, status: "unproven", evidence: [], reasoning: "r" })),
                risk: { tier: "low", blastRadius: [], reasons: [] },
                summary: "s",
                intentMatch: { status: "no-request", note: "" },
              },
              usage: { input_tokens: 1, output_tokens: 1 },
            };
          },
        },
      },
    } as unknown as Anthropic;
    const manifests = changedManifests(YAML_HUNK, () => PACKAGE_JSON);
    await verifyChange({ contract, diff: YAML_HUNK, subject: { repo: "acme/shop" }, manifests }, { client });
    const user = prompts[0]!.user;
    expect(user).toContain("## Changed package manifests, whole, after the change");
    expect(user).toContain(`### packages/cli/package.json\n\n\`\`\`\n${PACKAGE_JSON}`);
    // The hunk alone never says "devDependencies"; the whole file does.
    expect(YAML_HUNK).not.toContain("devDependencies");
    expect(user.indexOf('"devDependencies": {')).toBeGreaterThan(user.indexOf("## Changed package manifests"));
    expect(prompts[0]!.system).toContain("Never say a dependency is a runtime dependency without checking that section.");

    // No manifests changed: no section.
    prompts.length = 0;
    await verifyChange({ contract, diff: file("src/a.ts"), subject: { repo: "acme/shop" }, manifests: changedManifests(file("src/a.ts"), () => "x") }, { client });
    expect(prompts[0]!.user).not.toContain("Changed package manifests");
  });
});
