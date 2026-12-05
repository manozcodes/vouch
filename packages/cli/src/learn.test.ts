import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "./cli.ts";
import type { Ctx } from "./context.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
let root: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env: ENV, encoding: "utf8" }).trim();
const write = (p: string, t: string) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), t);
};
const read = (p: string) => readFileSync(join(root, p), "utf8");
const signals = () => (existsSync(join(root, ".vouch/signals.jsonl")) ? read(".vouch/signals.jsonl").trim().split("\n").map((l) => JSON.parse(l)) : []);

/** Model stand-in answering calls in order; records each prompt. */
function model(...outputs: unknown[]) {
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

function run(argv: string[], client: Anthropic, answers?: string[]) {
  const out: string[] = [];
  const log: string[] = [];
  const ctxFor = (): Ctx => ({
    cwd: root,
    llm: { client },
    out: (t) => out.push(t),
    log: (t) => log.push(t),
    ask: answers ? async (_q, fallback) => answers.shift() || fallback : null,
  });
  return main(argv, ctxFor).then((code) => ({ code, out: out.join("\n"), log: log.join("\n") }));
}

const CONTRACT = `---\nvouch: "0.1"\nid: 7-refunds\ntitle: Partial refunds\nintent: Refund single items.\nrisk: medium\nscope:\n  allow:\n    - src/**\n  deny: []\nlimits: {}\ncriteria:\n  - id: AC1\n    text: Refunding one item returns its price.\n---\n\nContext.\n`;
const verdict = {
  criteria: [{ id: "AC1", status: "unproven", evidence: [], reasoning: "no test" }],
  risk: { tier: "medium", blastRadius: ["checkout"], reasons: ["touches money", "no rollback plan"] },
  summary: "Adds refunds.",
};
const conventions = (rules: string[]) => ({
  conventions: rules.map((rule) => ({ rule, appliesTo: "verification", evidence: "dismissed twice" })),
  dropped: [],
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vouch-learn-"));
  git("init", "-q", "-b", "main");
  write("src/refund.py", "def refund(x):\n    return x\n");
  write("tests/test_refund.py", "from src.refund import refund\n\ndef test_refund():\n    assert refund(1) == 1\n");
  write("pyproject.toml", '[project]\nname = "shop"\ndependencies = ["fastapi", "pydantic"]\n');
  write(".vouch/intents/7-refunds.md", CONTRACT);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "feat/7-refunds");
  write("src/refund.py", "def refund(x, items=None):\n    return x\n");
});

describe("feedback on findings", () => {
  it("records a confirm or dismiss against a finding id from the last packet", async () => {
    expect((await run(["verify"], model(verdict).client)).code).toBe(0);
    const r = await run(["feedback", "R2", "dismiss", "we", "deploy", "behind", "flags"], model().client);
    expect(r.code).toBe(0);
    expect(signals()).toEqual([
      expect.objectContaining({ type: "feedback", contract: "7-refunds", finding: "R2", kind: "risk", text: "no rollback plan", verdict: "dismiss", reason: "we deploy behind flags" }),
    ]);
    expect((await run(["feedback", "R2", "dismiss"], model().client)).log).toContain("Already recorded");
    expect(typeof signals()[0].by).toBe("string"); // who recorded it
    expect((await run(["feedback", "R9", "confirm"], model().client)).code).toBe(2);
    expect(read(".vouch/runs/.gitignore")).toContain("*"); // run records ignore themselves; no tracked file changes
  });

  it("still finds a packet written before run records existed (.vouch/.cache/packets)", async () => {
    expect((await run(["verify"], model(verdict).client)).code).toBe(0);
    const [latest] = readdirSync(join(root, ".vouch/runs")).filter((d) => !d.startsWith("."));
    mkdirSync(join(root, ".vouch/.cache/packets"), { recursive: true });
    writeFileSync(join(root, ".vouch/.cache/packets/7-refunds.json"), read(`.vouch/runs/${latest}/packet.json`));
    rmSync(join(root, ".vouch/runs"), { recursive: true });
    const r = await run(["feedback", "R2", "confirm", "--contract", "7-refunds"], model().client);
    expect(r.code).toBe(0);
    expect(signals()).toEqual([expect.objectContaining({ type: "feedback", finding: "R2", verdict: "confirm" })]);
  });
});

describe("passive signals collected by vouch learn", () => {
  it("records edits people made to a drafted contract once it's committed", async () => {
    rmSync(join(root, ".vouch/intents/7-refunds.md"));
    const draft = { title: "Partial refunds", intent: "Refund single items.", risk: "low", riskReason: "r", scopeAllow: ["src/**"], criteria: ["Refunding one item returns its price."], context: "c" };
    expect((await run(["new", "--title", "Partial refunds", "--id", "8-refunds"], model(draft).client)).code).toBe(0);
    write(".vouch/intents/8-refunds.md", read(".vouch/intents/8-refunds.md").replace("risk: low", "risk: high").replace("Refunding one item returns its price.", "Given an order, when one item is refunded, then its price is returned."));
    expect((await run(["learn", "--no-propose"], model().client)).code).toBe(0);
    expect(signals().filter((s) => s.type === "contract-edit")).toHaveLength(0); // not committed yet
    git("add", ".vouch/intents/8-refunds.md");
    git("commit", "-q", "-m", "contract");
    await run(["learn", "--no-propose"], model().client);
    const edit = signals().find((s) => s.type === "contract-edit");
    expect(edit.changes).toEqual(expect.arrayContaining(["risk: low → high", expect.stringMatching(/^reworded AC1: .*Given an order/)]));
  });

  it("tracks whether drafted tests were kept or deleted", async () => {
    const suggestion = {
      tests: [
        { criterionIds: ["AC1"], path: "tests/test_partial.py", code: "def test_partial():\n    assert True\n", note: "n" },
        { criterionIds: ["AC1"], path: "tests/test_other.py", code: "def test_other():\n    pass\n", note: "n" },
      ],
      manualChecks: [],
    };
    await run(["verify", "--write-tests"], model(verdict, suggestion).client);
    rmSync(join(root, "tests/test_other.py"));
    git("add", "tests/test_partial.py");
    git("commit", "-q", "-m", "keep one");
    await run(["learn", "--no-propose"], model().client);
    const fates = signals().filter((s) => s.type === "suggested-test").map((s) => `${s.path}:${s.fate}`).sort();
    expect(fates).toEqual(["tests/test_other.py:deleted", "tests/test_partial.py:kept"]);
  });

  it("links reverts to the contract they implemented", async () => {
    git("add", ".");
    git("commit", "-q", "-m", "feat: 7-refunds partial refunds");
    git("revert", "--no-edit", "HEAD");
    await run(["learn", "--no-propose"], model().client);
    expect(signals().find((s) => s.type === "outcome")).toEqual(expect.objectContaining({ contract: "7-refunds", reason: expect.stringContaining("Revert") }));
  });
});

describe("vouch learn proposals", () => {
  it("writes the stack profile, proposes conventions, and applies them only when approved", async () => {
    await run(["verify"], model(verdict).client);
    await run(["feedback", "R2", "dismiss", "flags"], model().client);

    const declined = await run(["learn"], model(conventions(["Don't flag missing rollback plans; releases go behind feature flags"])).client, ["n"]);
    expect(read(".vouch/profile.md")).toMatch(/\*\*Languages:\*\* Python/);
    expect(read(".vouch/profile.md")).toMatch(/FastAPI, Pydantic/);
    expect(declined.out).toContain("+ - **[verification]** Don't flag missing rollback plans");
    expect(existsSync(join(root, ".vouch/learned.md"))).toBe(false);

    const approved = await run(["learn"], model(conventions(["Don't flag missing rollback plans; releases go behind feature flags"])).client, ["y"]);
    expect(approved.code).toBe(0);
    expect(read(".vouch/learned.md")).toContain("signals: 1");
    expect((await run(["learn"], model().client, ["y"])).log).toContain("Nothing new to learn from yet");

    // Not yet on main: a branch can't add rules for its own review.
    const early = model(verdict);
    await run(["verify"], early.client);
    expect(early.prompts[0]).not.toContain("Don't flag missing rollback plans");

    // Once merged into main, the approved conventions and the stack shape verification prompts.
    git("stash", "-q");
    git("checkout", "-q", "main");
    git("add", ".vouch/learned.md", ".vouch/profile.md");
    git("commit", "-q", "-m", "approve conventions");
    git("checkout", "-q", "feat/7-refunds");
    git("merge", "-q", "main");
    git("stash", "pop", "-q");
    const next = model(verdict);
    await run(["verify"], next.client);
    expect(next.prompts[0]).toContain("## This repository");
    expect(next.prompts[0]).toContain("- Don't flag missing rollback plans; releases go behind feature flags");
    expect(next.prompts[0]).toMatch(/Languages:\*\* Python/);
  });

  it("without a terminal, leaves the proposal for review instead of applying it", async () => {
    await run(["verify"], model(verdict).client);
    await run(["feedback", "R1", "confirm"], model().client);
    const r = await run(["learn"], model(conventions(["Treat refund code as high risk"])).client);
    expect(r.code).toBe(0);
    expect(existsSync(join(root, ".vouch/learned.md"))).toBe(false);
    expect(read(".vouch/learned.proposed.md")).toContain("Treat refund code as high risk");
  });
});
