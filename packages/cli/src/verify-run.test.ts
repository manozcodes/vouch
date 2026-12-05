import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "./cli.ts";
import type { Ctx } from "./context.ts";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
let root: string;
const git = (...a: string[]) => execFileSync("git", a, { cwd: root, env: ENV, encoding: "utf8" }).trim();
const write = (p: string, t: string) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), t);
};

const CONTRACT = (checks: string) =>
  `---\nvouch: "0.1"\nid: 7-refunds\ntitle: Non-negative refunds\nintent: Refunds are never negative.\nrisk: low\nscope:\n  allow: [src/**]\n  deny: []\nlimits: {}\ncriteria:\n  - id: AC1\n    text: A refund of 0 or more is allowed; below 0 is not.\nchecks: [${checks}]\n---\n`;
const POLICY = `policy: 1
checks:
  test:
    run: node test/calc.test.js
    timeoutSec: 60
  lint:
    run: node -e "process.exit(0)"
  smoke:
    run: node -e "console.error('smoke failed, payment page 500'); process.exit(2)"
mutation:
  test: test
`;
const CALC = "module.exports = (n) => n >= 0;";
/** Checks 1 and -1 only, so moving the boundary from 0 to 1 goes unnoticed. */
const TEST = "const ok = require('../src/calc.js');\nif (ok(1) !== true || ok(-1) !== false) process.exit(1);";

function model() {
  const prompts: string[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (req: { messages: { content: string }[] }) => {
          prompts.push(req.messages[0]!.content);
          return {
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            stop_details: null,
            parsed_output: {
              criteria: [{ id: "AC1", status: "proven", evidence: [{ file: "test/calc.test.js", test: "", note: "" }], reasoning: "r" }],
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
  return { client, prompts };
}

async function verifyRun(...extra: string[]) {
  const m = model();
  const out: string[] = [];
  const log: string[] = [];
  const ctx = (llm: Ctx["llm"]): Ctx => ({ cwd: root, llm: { ...llm, client: m.client }, out: (t) => out.push(t), log: (t) => log.push(t), ask: null });
  const code = await main(["verify", "--json", "--fail-on", "never", ...extra], ctx);
  if (!out[0]) throw new Error(`vouch verify wrote no packet (exit ${code}):\n${log.join("\n")}`);
  return { code, packet: JSON.parse(out[0]), prompt: m.prompts[0]!, log: log.join("\n") };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vouch-verify-run-"));
  git("init", "-q", "-b", "main");
  write("src/calc.js", "module.exports = () => true;");
  write("test/calc.test.js", "// tests come with the change");
  write(".vouch/policy.yml", POLICY);
  write(".vouch/intents/7-refunds.md", CONTRACT("test, lint"));
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("checkout", "-q", "-b", "feat/7-refunds");
  write("src/calc.js", CALC);
  write("test/calc.test.js", TEST);
});

describe("vouch verify --run", () => {
  it("runs the contract's checks and the deliberate bugs, gives the verifier the facts, and leaves the files as they were", async () => {
    const { packet, prompt, log } = await verifyRun("--run");
    expect(packet.commands.map((c: { name: string; ok: boolean }) => [c.name, c.ok])).toEqual([
      ["test", true],
      ["lint", true],
    ]);
    expect(packet.mutation).toEqual({ baseline: "passed", total: 2, killed: 1, survived: [{ file: "src/calc.js", line: 1, from: "0", to: "1" }], notRun: 0 });
    expect(prompt).toContain("## Checks Vouch ran just now (facts, not claims)");
    expect(prompt).toContain("- deliberate bugs in the changed lines: the tests caught 1 of 2.");
    expect(prompt).toContain("  - src/calc.js:1: `0` → `1`");
    expect(log).toContain("deliberate bugs: the tests caught 1 of 2; missed src/calc.js:1 0→1");
    // The tests ran (no CI results needed for that), but a missed bug keeps it from auto.
    expect(packet.outcome.decision).toBe("sample");
    expect(packet.outcome.reasons).toEqual(["1 deliberate bug(s) in the changed lines went uncaught by the tests"]);
    expect(readFileSync(join(root, "src/calc.js"), "utf8")).toBe(CALC);
    expect(git("status", "--porcelain")).not.toContain(".vouch/.cache/mutation-restore.json");
  });

  it("allows auto once the tests catch every deliberate bug", async () => {
    write("test/calc.test.js", "const ok = require('../src/calc.js');\nif (ok(0) !== true || ok(-1) !== false) process.exit(1);"); // checks the boundary
    const { packet } = await verifyRun("--run");
    expect(packet.mutation).toMatchObject({ killed: 2, survived: [] });
    expect(packet.outcome.decision).toBe("auto");
  });

  it("needs a person when a check fails or names something the policy doesn't define", async () => {
    write(".vouch/intents/7-refunds.md", CONTRACT("test, smoke, e2e"));
    git("add", ".vouch/intents/7-refunds.md");
    git("commit", "-q", "-m", "more checks"); // committed on the branch: a contract edit, judged by main's version
    git("checkout", "-q", "main");
    git("merge", "-q", "feat/7-refunds");
    git("checkout", "-q", "feat/7-refunds");
    const { packet } = await verifyRun("--run");
    expect(packet.commands.find((c: { name: string }) => c.name === "smoke")).toMatchObject({ ok: false, exitCode: 2, outputTail: expect.stringContaining("payment page 500") });
    expect(packet.verdictReasons).toEqual(expect.arrayContaining(['check "smoke" failed (exit 2)', 'the contract asks for check "e2e", which .vouch/policy.yml doesn\'t define']));
    expect(packet.outcome.decision).toBe("needs-you");
  });

  it("doesn't count other checks as the tests having run", async () => {
    // Only a lint check, and no deliberate bugs: nothing shows the tests ran, so no auto.
    git("checkout", "-q", "main");
    write(".vouch/policy.yml", POLICY.replace("mutation:\n  test: test\n", ""));
    write(".vouch/intents/7-refunds.md", CONTRACT("lint"));
    git("add", ".vouch");
    git("commit", "-q", "-m", "lint only");
    git("checkout", "-q", "feat/7-refunds");
    git("merge", "-q", "main");
    const { packet } = await verifyRun("--run");
    expect(packet.commands.map((c: { name: string }) => c.name)).toEqual(["lint"]);
    expect(packet.mutation).toBeUndefined();
    expect(packet.outcome.decision).toBe("sample");
    expect(packet.outcome.reasons[0]).toMatch(/^no CI test results/);
  });

  it("runs nothing without --run", async () => {
    const { packet, prompt } = await verifyRun();
    expect(packet.commands).toBeUndefined();
    expect(packet.mutation).toBeUndefined();
    expect(prompt).not.toContain("Checks Vouch ran");
  });
});
