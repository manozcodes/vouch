import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { COMMENT_MARKER, commentBody, readActionEnv, runAction, upsertComment, type ActionEnv } from "./action.ts";
import type { Ctx } from "./context.ts";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
const write = (root: string, p: string, t: string) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), t);
};

/** Fake GitHub REST API: records calls, serves `existing` comments. */
function fakeGitHub(existing: { id: number; body: string; user?: { login: string } }[] = []) {
  const calls: { method: string; url: string; body?: string }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url, ...(init?.body ? { body: String(init.body) } : {}) });
    const json = (init?.method ?? "GET") === "GET" ? existing : { id: 1 };
    return new Response(JSON.stringify(json), { status: 200 });
  }) as typeof fetch;
  return { impl, calls };
}

function fakeModel(...outputs: unknown[]): Anthropic {
  return {
    beta: {
      messages: {
        parse: async () => ({
          model: "claude-opus-5-5",
          stop_reason: "end_turn",
          stop_details: null,
          parsed_output: outputs.shift(),
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      },
    },
  } as unknown as Anthropic;
}

describe("readActionEnv", () => {
  it("reads inputs and the PR from the event payload", () => {
    const dir = mkdtempSync(join(tmpdir(), "vouch-event-"));
    writeFileSync(join(dir, "event.json"), JSON.stringify({ pull_request: { number: 42, base: { ref: "main" } } }));
    const env = readActionEnv({
      GITHUB_WORKSPACE: "/w",
      GITHUB_REPOSITORY: "acme/shop",
      GITHUB_EVENT_PATH: join(dir, "event.json"),
      "INPUT_FAIL-ON": "attention",
      "INPUT_SUGGEST-TESTS": "true",
      "INPUT_GITHUB-TOKEN": "tok",
      INPUT_CONTRACT: "",
    });
    expect(env).toMatchObject({ workspace: "/w", repository: "acme/shop", pr: 42, baseRef: "main", token: "tok" });
    expect(env.inputs).toEqual({ failOn: "attention", suggestTests: true, requireContract: false, newContractNeedsReview: true, comment: true, commentAuthor: "github-actions[bot]" });
    expect(readActionEnv({ "INPUT_NEW-CONTRACT": "allow" }).inputs.newContractNeedsReview).toBe(false);
    expect(() => readActionEnv({ "INPUT_FAIL-ON": "sometimes" })).toThrow(/fail-on must be/);
  });
});

describe("PR comment", () => {
  it("updates the existing Vouch comment instead of adding another", async () => {
    const gh = fakeGitHub([{ id: 7, body: "lgtm" }, { id: 9, body: `${COMMENT_MARKER}\nold packet`, user: { login: "github-actions[bot]" } }]);
    expect(await upsertComment({ apiUrl: "https://api", repository: "acme/shop", token: "t" }, 42, "new", gh.impl)).toBe("updated");
    expect(gh.calls.at(-1)).toMatchObject({ method: "PATCH", url: "https://api/repos/acme/shop/issues/comments/9" });

    const fresh = fakeGitHub([{ id: 7, body: "lgtm" }]);
    expect(await upsertComment({ apiUrl: "https://api", repository: "acme/shop", token: "t" }, 42, "new", fresh.impl)).toBe("created");
    expect(fresh.calls.at(-1)).toMatchObject({ method: "POST", url: "https://api/repos/acme/shop/issues/42/comments" });
  });

  it("ignores look-alike comments from anyone but its own bot (loophole 6)", async () => {
    const spoof = fakeGitHub([{ id: 5, body: `${COMMENT_MARKER}\n## ✅ Vouched (fake)`, user: { login: "attacker" } }]);
    expect(await upsertComment({ apiUrl: "https://api", repository: "acme/shop", token: "t" }, 42, "real", spoof.impl)).toBe("created");
    expect(spoof.calls.some((c) => c.method === "PATCH")).toBe(false);
    const custom = fakeGitHub([{ id: 6, body: `${COMMENT_MARKER}\nold`, user: { login: "vouch-bot" } }]);
    expect(await upsertComment({ apiUrl: "https://api", repository: "acme/shop", token: "t" }, 42, "new", custom.impl, "vouch-bot")).toBe("updated");
  });

  it("marks and truncates long bodies under GitHub's limit", () => {
    const body = commentBody("x".repeat(70_000));
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain("truncated");
  });
});

describe("runAction", () => {
  let root: string;
  let summary: string;
  const env = (over: Partial<ActionEnv["inputs"]> = {}): ActionEnv => ({
    workspace: root,
    repository: "acme/shop",
    pr: 42,
    baseRef: "main",
    token: "t",
    apiUrl: "https://api",
    stepSummary: summary,
    inputs: { failOn: "fail", suggestTests: false, requireContract: false, newContractNeedsReview: false, comment: true, commentAuthor: "github-actions[bot]", ...over },
  });
  const ctxFor =
    (client: Anthropic) =>
    (llm: Ctx["llm"]): Ctx => ({ cwd: "/nowhere", llm: { ...llm, client }, out: () => {}, log: () => {}, ask: null });

  beforeEach(() => {
    // A bare "origin" so origin/main exists, like a CI checkout of a PR.
    const origin = mkdtempSync(join(tmpdir(), "vouch-origin-"));
    git(origin, "init", "-q", "--bare", "-b", "main");
    root = mkdtempSync(join(tmpdir(), "vouch-action-"));
    summary = join(root, "..", `${root.split("/").pop()}-summary.md`);
    git(root, "init", "-q", "-b", "main");
    write(root, "src/a.ts", "export const a = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "base");
    git(root, "remote", "add", "origin", origin);
    git(root, "push", "-q", "origin", "main");
    git(root, "checkout", "-q", "-b", "pr");
    write(root, "src/a.ts", "export const a = 2;\n");
  });

  it("passes quietly with a note when the PR has no contract", async () => {
    const gh = fakeGitHub();
    expect(await runAction(env(), ctxFor(fakeModel()), gh.impl)).toBe(0);
    expect(readFileSync(summary, "utf8")).toContain("no Intent Contract for this PR");
    expect(gh.calls.at(-1)?.body).toContain(COMMENT_MARKER);
    expect(await runAction(env({ requireContract: true }), ctxFor(fakeModel()), fakeGitHub().impl)).toBe(2);
  });

  it("fails, rather than passing, when the contract is ambiguous or missing (loophole 5)", async () => {
    const c = (id: string) => `---\nvouch: "0.1"\nid: ${id}\ntitle: T\nintent: I\nrisk: low\nscope:\n  allow: [src/**]\n  deny: []\nlimits: {}\ncriteria:\n  - id: AC1\n    text: x\n---\n`;
    write(root, ".vouch/intents/1-a.md", c("1-a"));
    write(root, ".vouch/intents/2-b.md", c("2-b"));
    const gh = fakeGitHub();
    expect(await runAction(env(), ctxFor(fakeModel()), gh.impl)).toBe(2);
    expect(readFileSync(summary, "utf8")).toContain("Name the contract with the action's `contract` input");
    expect(await runAction(env({ contract: "9-missing" }), ctxFor(fakeModel()), fakeGitHub().impl)).toBe(2);
  });

  it("verifies against origin/<base>, posts the packet, and gates on the verdict", async () => {
    write(
      root,
      ".vouch/intents/1-a.md",
      `---\nvouch: "0.1"\nid: 1-a\ntitle: Bump a\nintent: a becomes 2\nrisk: medium\nscope:\n  allow: [src/**]\n  deny: []\nlimits: {}\ncriteria:\n  - id: AC1\n    text: a is 2\n---\n`,
    );
    const verdict = (status: string, tier: string) => ({
      criteria: [{ id: "AC1", status, evidence: [], reasoning: "r" }],
      risk: { tier, blastRadius: [], reasons: [] },
      summary: "Bumps a.",
    });
    const gh = fakeGitHub();
    expect(await runAction(env(), ctxFor(fakeModel(verdict("unproven", "high"))), gh.impl)).toBe(1);
    const posted = JSON.parse(gh.calls.at(-1)!.body!).body as string;
    expect(posted).toContain("⛔ Not vouched — Bump a");
    expect(readFileSync(summary, "utf8")).toContain("⛔ Not vouched");

    expect(await runAction(env({ failOn: "never" }), ctxFor(fakeModel(verdict("unproven", "high"))), fakeGitHub().impl)).toBe(0);
  });
});
