import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "./cli.ts";
import type { Ctx } from "./context.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
const write = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

const CONTRACT = `---
vouch: "0.1"
id: 7-refunds
title: Partial refunds
intent: Agents can refund single items.
risk: medium
scope:
  allow:
    - src/billing/**
  deny: []
limits: {}
criteria:
  - id: AC1
    text: Refunding one item returns its price.
---

Context.
`;

/** Model stand-in: answers calls in order and records each request's user message. */
function fakeModel(...outputs: unknown[]) {
  const prompts: string[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (req: { messages: { content: string }[] }) => {
          prompts.push(req.messages[0]!.content);
          const parsed = outputs.shift();
          if (parsed === undefined) throw new Error("unexpected model call");
          return {
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            stop_details: null,
            parsed_output: parsed,
            usage: { input_tokens: 1000, output_tokens: 100 },
          };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, prompts };
}

function harness(cwd: string, client: Anthropic, answers?: string[]) {
  const out: string[] = [];
  const log: string[] = [];
  const asked: string[] = [];
  const ctxFor = (): Ctx => ({
    cwd,
    llm: { client },
    out: (t) => out.push(t),
    log: (t) => log.push(t),
    ask: answers
      ? async (q, fallback) => {
          asked.push(q);
          return answers.shift() || fallback;
        }
      : null,
  });
  return { ctxFor, out, log, asked };
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vouch-cli-"));
  git(root, "init", "-q", "-b", "main");
  write(root, "src/billing/refund.ts", "export const refund = () => 0;\n");
  write(root, "test/billing/refund.test.ts", "import { refund } from '../../src/billing/refund';\nit('refunds', () => refund());\n");
  write(root, "README.md", "shop\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
});

describe(".env loading", () => {
  it("fills unset variables from .env and never overrides the shell", async () => {
    const { loadDotEnv } = await import("./entry-env.ts");
    writeFileSync(join(root, ".env"), '# c\nA="from file"\nexport B=b\nC=\nD=file\n');
    const env: NodeJS.ProcessEnv = { D: "shell" };
    loadDotEnv(join(root, ".env"), env);
    expect(env).toEqual({ A: "from file", B: "b", D: "shell" });
  });
});

describe("vouch init --action", () => {
  it("adds .vouch/, a gitignore for the cache and a ready-to-use workflow, without overwriting", async () => {
    const h = harness(root, fakeModel().client);
    expect(await main(["init", "--action"], h.ctxFor)).toBe(0);
    const wf = readFileSync(join(root, ".github/workflows/vouch.yml"), "utf8");
    expect(wf).toContain("anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}");
    expect(wf).toContain("fetch-depth: 0");
    expect(readFileSync(join(root, ".vouch/.gitignore"), "utf8")).toBe(".cache/\n");
    expect(h.log.join("\n")).toContain("Next:");
    writeFileSync(join(root, ".github/workflows/vouch.yml"), "mine");
    const again = harness(root, fakeModel().client);
    expect(await main(["init", "--action"], again.ctxFor)).toBe(0);
    expect(readFileSync(join(root, ".github/workflows/vouch.yml"), "utf8")).toBe("mine");
    expect(again.log.join("\n")).toContain("already exists");
  });

  it("shows the help for a bare `vouch` and exits 0", async () => {
    const h = harness(root, fakeModel().client);
    expect(await main([], h.ctxFor)).toBe(0);
    expect(h.out.join("\n")).toContain("vouch doctor");
  });
});

describe("vouch init and check", () => {
  it("creates .vouch/intents and validates contracts without model calls", async () => {
    const { client } = fakeModel();
    const h = harness(root, client);
    expect(await main(["init"], h.ctxFor)).toBe(0);
    expect(existsSync(join(root, ".vouch/intents"))).toBe(true);

    write(root, ".vouch/intents/7-refunds.md", CONTRACT);
    write(root, ".vouch/intents/8-broken.md", CONTRACT.replace("risk: medium", "risk: spicy"));
    expect(await main(["check"], h.ctxFor)).toBe(1);
    expect(h.out.join("\n")).toMatch(/ok {4}\.vouch\/intents\/7-refunds\.md {2}\(1 criteria, risk medium\)/);
    expect(h.out.join("\n")).toContain("error .vouch/intents/8-broken.md");
    expect(h.out.join("\n")).toMatch(/risk: Invalid option/);
  });
});

describe("vouch check scope warnings", () => {
  it("warns about scope globs that match no tracked file, without changing the exit code", async () => {
    const model = fakeModel();
    const h = harness(root, model.client);
    write(root, ".vouch/intents/7-refunds.md", CONTRACT.replace("    - src/billing/**", "    - src/billing/**\n    - test/e2e/**").replace("  deny: []", "  deny:\n    - infra/**\n    - README.md"));
    expect(await main(["check"], h.ctxFor)).toBe(0);
    const out = h.out.join("\n");
    expect(out).toContain('warn  .vouch/intents/7-refunds.md  scope.allow "test/e2e/**" matches no tracked file');
    expect(out).toContain('warn  .vouch/intents/7-refunds.md  scope.deny "infra/**" matches no tracked file');
    expect(out).not.toContain('"src/billing/**"');
    expect(out).not.toContain('"README.md"');

    write(root, ".vouch/intents/8-broken.md", CONTRACT.replace("risk: medium", "risk: spicy"));
    expect(await main(["check"], h.ctxFor)).toBe(1);
    expect(model.prompts).toHaveLength(0); // check never calls the model
  });

  it("resolves globs against the repo root when run from a subfolder", async () => {
    const h = harness(join(root, "src/billing"), fakeModel().client);
    write(root, ".vouch/intents/7-refunds.md", CONTRACT);
    expect(await main(["check"], h.ctxFor)).toBe(0);
    expect(h.out.join("\n")).not.toContain("warn");
  });
});

describe("vouch refine", () => {
  const MESSY = CONTRACT.replace("    - src/billing/**", "    - src/billing/\n    - src/billing/**").replace(
    "text: Refunding one item returns its price.",
    "text: refunding one item   returns its price",
  );
  const file = () => join(root, ".vouch/intents/7-refunds.md");
  const listing = () => readdirSync(join(root, ".vouch/intents")).sort();
  beforeEach(() => write(root, ".vouch/intents/7-refunds.md", MESSY));

  it("AC1: shows the diff and asks; declining leaves the file byte-for-byte unchanged", async () => {
    const h = harness(root, fakeModel().client, ["n"]);
    expect(await main(["refine", "7-refunds"], h.ctxFor)).toBe(0);
    expect(h.asked[0]).toMatch(/Apply these changes to .*7-refunds\.md\? \(y\/N\)/);
    expect(h.out.join("\n")).toMatch(/- {5}- src\/billing\/\n/);
    expect(h.out.join("\n")).toContain("+     text: Refunding one item returns its price.");
    expect(readFileSync(file(), "utf8")).toBe(MESSY);
  });

  it("AC1: confirming overwrites the file in place", async () => {
    expect(await main(["refine", "7-refunds"], harness(root, fakeModel().client, ["y"]).ctxFor)).toBe(0);
    const text = readFileSync(file(), "utf8");
    expect(text).toContain("text: Refunding one item returns its price.");
    expect(text.match(/src\/billing\/\*\*/g)).toHaveLength(1);
  });

  it("AC2: --yes applies without asking and creates no other files", async () => {
    const before = listing();
    const h = harness(root, fakeModel().client, ["this answer must not be used"]);
    expect(await main(["refine", "7-refunds", "--yes"], h.ctxFor)).toBe(0);
    expect(h.asked).toHaveLength(0);
    expect(readFileSync(file(), "utf8")).not.toBe(MESSY);
    expect(listing()).toEqual(before);
  });

  it("AC3 and AC4: --check never writes, fails while changes are pending, passes after --yes", async () => {
    const model = fakeModel();
    expect(await main(["refine", "7-refunds", "--check"], harness(root, model.client).ctxFor)).toBe(1);
    expect(readFileSync(file(), "utf8")).toBe(MESSY);
    expect(await main(["refine", "7-refunds", "--yes"], harness(root, model.client).ctxFor)).toBe(0);
    const h = harness(root, model.client);
    expect(await main(["refine", "7-refunds", "--check"], h.ctxFor)).toBe(0);
    expect(h.log.join("\n")).toContain("already refined");
    expect(model.prompts).toHaveLength(0); // refine never calls the model
  });

  it("refuses to guess without a terminal or --yes", async () => {
    const h = harness(root, fakeModel().client);
    expect(await main(["refine", "7-refunds"], h.ctxFor)).toBe(2);
    expect(h.log.join("\n")).toContain("pass --yes to apply");
    expect(readFileSync(file(), "utf8")).toBe(MESSY);
  });
});

describe("vouch new", () => {
  const draft = {
    title: "Partial refunds",
    intent: "Agents can refund single items.",
    risk: "medium",
    riskReason: "billing",
    scopeAllow: ["src/billing/**"],
    criteria: ["Refunding one item returns its price.", "Full refunds keep working."],
    context: "From the request.",
  };

  it("asks the interview questions, folds answers into the draft, and writes the contract", async () => {
    const { client, prompts } = fakeModel(
      {
        questions: [
          { question: "Can a refund exceed the item price?", why: "edge case", suggestedAnswer: "No" },
          { question: "What must keep working?", why: "side effects", suggestedAnswer: "Full refunds" },
        ],
      },
      draft,
    );
    const h = harness(root, client, ["Never", ""]);
    expect(await main(["new", "--title", "Partial refunds", "--body", "Support wants it"], h.ctxFor)).toBe(0);

    expect(h.asked).toHaveLength(2);
    expect(prompts[1]).toContain("## Clarifications from the requester");
    expect(prompts[1]).toContain("A: Never");
    expect(prompts[1]).toContain("A: Full refunds"); // empty answer took the suggestion
    expect(prompts[1]).toContain("- src/"); // layout from the local checkout

    const file = readFileSync(join(root, ".vouch/intents/partial-refunds.md"), "utf8");
    expect(file).toContain("id: partial-refunds");
    expect(file).toContain("text: Full refunds keep working.");
    expect(h.log.join("\n")).toMatch(/2,000 in \/ 200 out tokens .* ~\$0\.012/);
  });

  it("asks again for a description when the first answer is empty", async () => {
    const { client, prompts } = fakeModel({ questions: [] }, draft);
    const h = harness(root, client, ["", "Partial refunds", ""]);
    expect(await main(["new"], h.ctxFor)).toBe(0);
    expect(h.asked[0]).toMatch(/What should change\? One line, e\.g\./);
    expect(h.asked[1]).toMatch(/is needed to draft a contract/);
    expect(prompts[0]).toContain("Request title: Partial refunds");
    expect(existsSync(join(root, ".vouch/intents/partial-refunds.md"))).toBe(true);

    const gaveUp = harness(root, fakeModel().client, ["", "", ""]);
    expect(await main(["new"], gaveUp.ctxFor)).toBe(2);
    expect(gaveUp.log.join("\n")).toContain("No description given");
  });

  it("reads multi-line details until an empty line", async () => {
    const { client, prompts } = fakeModel({ questions: [] }, draft);
    const h = harness(root, client, ["Partial refunds", "Support asked for it.", "Never refund more than paid.", ""]);
    expect(await main(["new", "--id", "multi"], h.ctxFor)).toBe(0);
    expect(prompts[0]).toContain("Request body:\nSupport asked for it.\nNever refund more than paid.");
  });

  it("skips the interview when no one can answer, and refuses to overwrite", async () => {
    const first = fakeModel(draft);
    expect(await main(["new", "--title", "Partial refunds"], harness(root, first.client).ctxFor)).toBe(0);
    expect(first.prompts).toHaveLength(1); // draft only

    const second = harness(root, fakeModel(draft).client);
    expect(await main(["new", "--title", "Partial refunds"], second.ctxFor)).toBe(2);
    expect(second.log.join("\n")).toContain("already exists; pass --force");
  });
});

describe("vouch verify", () => {
  const verdict = (status: "proven" | "unproven", tier = "medium") => ({
    criteria: [{ id: "AC1", status, evidence: [], reasoning: "r" }],
    risk: { tier, blastRadius: ["checkout totals"], reasons: ["touches money"] },
    summary: "Adds item refunds.",
  });

  beforeEach(() => {
    write(root, ".vouch/intents/7-refunds.md", CONTRACT);
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "contract");
    git(root, "checkout", "-q", "-b", "feat/7-refunds");
    write(root, "src/billing/refund.ts", "export const refund = (n = 1) => n;\n"); // uncommitted edit
    write(root, "src/billing/items.ts", "export const items = [];\n"); // untracked new file
    write(root, ".vouch/intents/7-refunds.md", `${CONTRACT}\nEdited.\n`); // must not count as the change
  });

  it("verifies uncommitted and untracked work, with existing tests from the merge-base", async () => {
    const { client, prompts } = fakeModel(verdict("proven"));
    const h = harness(root, client);
    expect(await main(["verify", "--out", "packet.json"], h.ctxFor)).toBe(0);

    expect(prompts[0]).toContain("diff --git a/src/billing/refund.ts");
    expect(prompts[0]).toContain("src/billing/items.ts");
    expect(prompts[0]).not.toContain("diff --git a/.vouch");
    expect(prompts[0]).toContain("### test/billing/refund.test.ts"); // existing test as context

    const md = h.out.join("\n");
    expect(md).toContain("✅ Vouched — Partial refunds");
    expect(md).toContain("**Risk: medium**\n- `R1` touches money");
    expect(md).toContain("- checkout totals");
    const packet = JSON.parse(readFileSync(join(root, "packet.json"), "utf8"));
    expect(packet.contractId).toBe("7-refunds");
    expect(packet.subject.headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("drafts tests for unproven criteria and writes only new files inside the repo", async () => {
    const suggestion = {
      tests: [
        { criterionIds: ["AC1"], path: "test/billing/partial-refund.test.ts", code: "it('refunds one item', () => {});", note: "asserts the item price" },
        { criterionIds: ["AC1"], path: "test/billing/refund.test.ts", code: "overwrite me", note: "exists already" },
        { criterionIds: ["AC1"], path: "../escape.test.ts", code: "nope", note: "outside" },
        { criterionIds: ["AC9"], path: "test/other.test.ts", code: "x", note: "not a gap" },
      ],
      manualChecks: [{ criterionId: "AC1", steps: "1. Open an order 2. Refund one item" }],
    };
    const { client, prompts } = fakeModel(verdict("unproven"), suggestion);
    const h = harness(root, client);
    expect(await main(["verify", "--write-tests"], h.ctxFor)).toBe(0);

    expect(prompts[1]).toContain("- AC1 (unproven): Refunding one item returns its price.");
    expect(readFileSync(join(root, "test/billing/partial-refund.test.ts"), "utf8")).toBe("it('refunds one item', () => {});\n");
    expect(readFileSync(join(root, "test/billing/refund.test.ts"), "utf8")).not.toContain("overwrite me");
    expect(existsSync(join(root, "..", "escape.test.ts"))).toBe(false);
    expect(existsSync(join(root, "test/other.test.ts"))).toBe(false);
    const log = h.log.join("\n");
    expect(log).toContain("wrote test/billing/partial-refund.test.ts");
    expect(log).toContain("skipped test/billing/refund.test.ts: already exists");
    expect(log).toContain("skipped ../escape.test.ts: outside the repository");
    const md = h.out.join("\n");
    expect(md).toContain("**Missing tests:** 3 drafted"); // all AC1 drafts are shown; AC9 isn't a gap
    expect(md).not.toContain("test/other.test.ts");
    expect(md).toContain("**AC1:** 1. Open an order 2. Refund one item");
  });

  it("skips the extra call when every criterion is proven", async () => {
    const { client, prompts } = fakeModel(verdict("proven"));
    expect(await main(["verify", "--suggest-tests"], harness(root, client).ctxFor)).toBe(0);
    expect(prompts).toHaveLength(1);
  });

  it("gives the verifier computed impact", async () => {
    write(root, "src/checkout.ts", "import { refund } from './billing/refund';\n");
    git(root, "add", "src/checkout.ts");
    git(root, "commit", "-q", "-m", "checkout");
    write(root, "src/billing/refund.ts", "export const refund = (n = 2) => n;\n");
    const { client, prompts } = fakeModel(verdict("proven"));
    expect(await main(["verify", "--base", "HEAD"], harness(root, client).ctxFor)).toBe(0);
    expect(prompts[0]).toContain("## Impact (computed from the repository before the change");
    expect(prompts[0]).toContain("- refund (src/billing/refund.ts): 1 file(s), e.g. src/checkout.ts");
  });

  it("maps the verdict to an exit code with --fail-on", async () => {
    const run = async (failOn: string, out: unknown) => main(["verify", "--fail-on", failOn], harness(root, fakeModel(out).client).ctxFor);
    expect(await run("attention", verdict("unproven"))).toBe(1);
    expect(await run("fail", verdict("unproven"))).toBe(0); // attention only
    expect(await run("fail", verdict("unproven", "high"))).toBe(1);
    expect(await run("never", verdict("unproven", "high"))).toBe(0);
  });

  it("picks the contract named in the branch when there are several", async () => {
    write(root, ".vouch/intents/9-other.md", CONTRACT.replace("id: 7-refunds", "id: 9-other"));
    const { client } = fakeModel(verdict("proven"));
    const h = harness(root, client);
    expect(await main(["verify", "--json"], h.ctxFor)).toBe(0);
    expect(JSON.parse(h.out[0]!).contractId).toBe("7-refunds");
  });

  it("verifies the whole change when started from a subfolder", async () => {
    mkdirSync(join(root, "docs"), { recursive: true });
    const { client, prompts } = fakeModel(verdict("proven"));
    expect(await main(["verify"], harness(join(root, "docs"), client).ctxFor)).toBe(0);
    expect(prompts[0]).toContain("diff --git a/src/billing/refund.ts");
    expect(prompts[0]).toContain("src/billing/items.ts");
  });

  it("reports when there is nothing to verify", async () => {
    git(root, "checkout", "-q", "--", ".");
    git(root, "clean", "-q", "-fd", "src");
    const h = harness(root, fakeModel().client);
    expect(await main(["verify"], h.ctxFor)).toBe(2);
    expect(h.log.join("\n")).toContain("No changes since main");
  });
});
