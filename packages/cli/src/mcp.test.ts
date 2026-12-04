import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it } from "vitest";
import { createVouchServer } from "./mcp.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
let root: string;
const git = (...a: string[]) => execFileSync("git", a, { cwd: root, env: ENV, encoding: "utf8" }).trim();
const write = (p: string, t: string) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), t);
};

const CONTRACT = `---\nvouch: "0.1"\nid: 7-refunds\ntitle: Partial refunds\nintent: Refund single items.\nrisk: medium\nscope:\n  allow:\n    - src/billing/**\n  deny:\n    - src/billing/secrets.ts\nlimits: {}\ncriteria:\n  - id: AC1\n    text: Refunding one item returns its price.\n---\n\nSupport asked for it.\n`;

function fakeModel(...outputs: unknown[]) {
  const prompts: string[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (req: { messages: { content: string }[] }) => {
          prompts.push(req.messages[0]!.content);
          const parsed = outputs.shift();
          if (parsed === undefined) throw new Error("unexpected model call");
          return { model: "claude-opus-5-5", stop_reason: "end_turn", stop_details: null, parsed_output: parsed, usage: { input_tokens: 10, output_tokens: 5 } };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, prompts };
}

/** An MCP client connected in memory to a Vouch server working in `root`. */
async function connect(model = fakeModel()) {
  const server = createVouchServer({ cwd: root, llm: { client: model.client } });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  await client.connect(clientSide);
  return { client, prompts: model.prompts };
}
const textOf = (r: { content?: unknown }) => ((r.content as { type: string; text?: string }[]) ?? []).map((c) => c.text ?? "").join("\n");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vouch-mcp-"));
  git("init", "-q", "-b", "main");
  write("src/billing/refund.ts", "import { money } from './money';\nexport const refund = () => 0;\n");
  write("src/checkout.ts", "import { refund } from './billing/refund';\n");
  write(".vouch/intents/7-refunds.md", CONTRACT);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "feat/7-refunds");
});

describe("vouch MCP server", () => {
  it("offers the agent workflow as tools, with read-only ones marked", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["vouch_check_scope", "vouch_doctor", "vouch_draft_contract", "vouch_get_contract", "vouch_list_contracts", "vouch_verify"].sort(),
    );
    const ro = Object.fromEntries(tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
    expect(ro).toMatchObject({ vouch_list_contracts: true, vouch_get_contract: true, vouch_check_scope: true, vouch_doctor: true, vouch_verify: false });
  });

  it("lets an agent find and read the human's contract, with scope and conventions", async () => {
    git("checkout", "-q", "main");
    write(".vouch/learned.md", "---\nvouch-learned: 1\nsignals: 2\n---\n\n- **[tests]** Use table-driven tests\n");
    git("add", ".vouch/learned.md");
    git("commit", "-q", "-m", "conventions");
    git("checkout", "-q", "feat/7-refunds");
    git("merge", "-q", "main");
    const { client } = await connect();
    const list = await client.callTool({ name: "vouch_list_contracts", arguments: {} });
    expect(textOf(list)).toContain("7-refunds: Partial refunds (risk medium, 1 criteria)");
    const got = await client.callTool({ name: "vouch_get_contract", arguments: {} }); // picked from the branch name
    const t = textOf(got);
    expect(t).toContain("- AC1: Refunding one item returns its price.");
    expect(t).toContain("you may change: src/billing/**");
    expect(t).toContain("Never change: src/billing/secrets.ts");
    expect(t).toContain("- Use table-driven tests");
    expect(t).toContain("call vouch_check_scope, then vouch_verify");
  });

  it("gives the agent the person's own words alongside the criteria", async () => {
    git("checkout", "-q", "main");
    write(".vouch/intents/7-refunds.md", CONTRACT.replace("criteria:", "request: |-\n  Refund one damaged item, not the whole order.\n  Keep the ledger format.\ncriteria:"));
    git("add", ".vouch/intents/7-refunds.md");
    git("commit", "-q", "-m", "request");
    git("checkout", "-q", "feat/7-refunds");
    git("merge", "-q", "main");
    const { client } = await connect();
    const t = textOf(await client.callTool({ name: "vouch_get_contract", arguments: {} }));
    expect(t).toContain("What the person asked, in their own words");
    expect(t).toContain("<<<\nRefund one damaged item, not the whole order.\nKeep the ledger format.\n>>>");
  });

  it("checks scope and side effects of work in progress without a model call", async () => {
    write("src/billing/refund.ts", "import { money } from './money';\nexport const refund = (n = 1) => n;\n");
    write("src/billing/secrets.ts", "export const key = 'x';\n");
    write("src/other.ts", "export const x = 1;\n");
    // Meanwhile main gained an import this branch also adds: a merge duplicate.
    git("stash", "-u", "-q");
    git("checkout", "-q", "main");
    write("src/checkout.ts", "import { refund } from './billing/refund';\nimport { tax } from './tax';\n");
    git("commit", "-qam", "main moves on");
    git("checkout", "-q", "feat/7-refunds");
    git("stash", "pop", "-q");
    write("src/checkout.ts", "import { refund } from './billing/refund';\nimport { tax } from './tax';\n");
    const { client, prompts } = await connect();
    const r = await client.callTool({ name: "vouch_check_scope", arguments: { contract: "7-refunds" } });
    const t = textOf(r);
    expect(t).toContain("DENIED path changed: src/billing/secrets.ts");
    expect(t).toContain("outside scope: src/other.ts");
    expect(t).toMatch(/src\/checkout\.ts: this change imports tax, which the target branch already has/);
    expect(prompts).toHaveLength(0);
  });

  it("returns an independent Proof Packet, as text and structured data", async () => {
    write("src/billing/refund.ts", "import { money } from './money';\nexport const refund = (n = 1) => n;\n");
    const verdict = {
      criteria: [{ id: "AC1", status: "unproven", evidence: [], reasoning: "no test asserts the price" }],
      risk: { tier: "medium", blastRadius: ["checkout"], reasons: ["changes refund amounts"] },
      summary: "Adds item refunds.",
    };
    const { client, prompts } = await connect(fakeModel(verdict));
    const r = await client.callTool({ name: "vouch_verify", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain("Partial refunds");
    expect(r.structuredContent).toMatchObject({ verdict: "attention", criteria: [{ id: "AC1", status: "unproven" }], risk: { reasons: ["changes refund amounts"] } });
    expect(prompts[0]).toContain("diff --git a/src/billing/refund.ts"); // the verifier sees the diff…
    expect(prompts[0]).not.toContain("test-agent"); // …never the agent itself
  });

  it("drafts a contract without saving it unless the human approved", async () => {
    const draft = { title: "Export refunds as CSV", intent: "CSV export.", risk: "low", riskReason: "r", scopeAllow: ["src/export/**"], criteria: ["The CSV has one row per refund."], context: "c" };
    const { client } = await connect(fakeModel(draft, draft));
    const dry = await client.callTool({ name: "vouch_draft_contract", arguments: { title: "Export refunds as CSV", id: "8-csv" } });
    expect(textOf(dry)).toContain("Draft (not saved");
    expect(existsSync(join(root, ".vouch/intents/8-csv.md"))).toBe(false);
    const saved = await client.callTool({ name: "vouch_draft_contract", arguments: { title: "Export refunds as CSV", id: "8-csv", write: true } });
    expect(textOf(saved)).toContain("Saved .vouch/intents/8-csv.md");
    expect(readFileSync(join(root, ".vouch/intents/8-csv.md"), "utf8")).toContain("The CSV has one row per refund.");
  });

  it("won't let an agent write a contract outside .vouch/intents (loophole 4)", async () => {
    const { client, prompts } = await connect();
    const r = await client.callTool({ name: "vouch_draft_contract", arguments: { title: "x", id: "../../pwned", write: true } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("isn't a valid contract id");
    expect(prompts).toHaveLength(0);
    expect(existsSync(join(root, "..", "pwned.md"))).toBe(false);
  });

  it("serves contracts, the profile and conventions as resources, and the workflow as a prompt", async () => {
    const { client } = await connect();
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(expect.arrayContaining(["vouch://contracts/7-refunds", "vouch://profile", "vouch://conventions"]));
    const c = await client.readResource({ uri: "vouch://contracts/7-refunds" });
    expect((c.contents[0] as { text: string }).text).toContain("Refunding one item returns its price.");
    const p = await client.readResource({ uri: "vouch://profile" });
    expect((p.contents[0] as { text: string }).text).toContain("Run `vouch learn`");
    const prompt = await client.getPrompt({ name: "implement_contract", arguments: { contract: "7-refunds" } });
    const msg = (prompt.messages[0]!.content as { text: string }).text;
    expect(msg).toContain('Intent Contract "7-refunds"');
    expect(msg).toContain("Don't describe the work as verified yourself");
  });

  it("reports problems as tool errors the agent can read", async () => {
    git("checkout", "-q", "main");
    write(".vouch/intents/9-other.md", CONTRACT.replace("id: 7-refunds", "id: 9-other"));
    const { client } = await connect();
    const r = await client.callTool({ name: "vouch_get_contract", arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Several contracts; name one/);
  });
});
