import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { analyzeImpact, changedFilesFromDiff, type LlmOptions } from "@vouchdev/core";
import { checkScope, parseContract, type ProofPacket } from "@vouchdev/spec";
import { newIntent, pickContract, verify } from "./commands.ts";
import type { Ctx } from "./context.ts";
import { diagnose, realProbe } from "./doctor.ts";
import { LEARNED, PROFILE, readGuidance } from "./learn.ts";
import { LocalRepo, VOUCH_DIR } from "./repo.ts";
import { trustedConfig } from "./trusted.ts";

/**
 * Vouch as an MCP server, so coding agents work *against* a human's Intent Contract:
 * read it before starting, check scope while working, and ask for an independent Proof
 * Packet when done. The agent never grades its own work: verification is a separate model
 * call that sees the diff and the tests, never the agent's own claims.
 *
 * Everything runs in the repository the server was started in (or `repo`, if a tool passes one).
 * Nothing is written to stdout except the protocol; progress goes to the tool result.
 */

const VERSION = process.env.VOUCH_CLI_VERSION ?? "dev";

interface Captured {
  out: string[];
  log: string[];
}

/** A non-interactive context that captures output instead of printing it (stdout belongs to MCP). */
function captureCtx(cwd: string, llm: LlmOptions): { ctx: Ctx; captured: Captured } {
  const captured: Captured = { out: [], log: [] };
  return {
    captured,
    ctx: { cwd, llm, out: (t) => captured.out.push(t), log: (t) => captured.log.push(t), ask: null },
  };
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (e: unknown) => ({ ...text(`Error: ${(e as Error).message}`), isError: true });

const RepoArg = z.string().optional().describe("Path to the repository (default: the folder the server was started in)");
const ContractArg = z
  .string()
  .optional()
  .describe("Contract id (e.g. 142-refund-flow) or path. Default: the only contract, or the one named in the current branch");

export interface VouchServerOptions {
  /** Folder the server works in when a tool doesn't pass `repo`. */
  cwd: string;
  llm: LlmOptions;
}

export function createVouchServer(opts: VouchServerOptions): McpServer {
  const server = new McpServer({ name: "vouch", version: VERSION });
  const where = (repo?: string) => repo ?? opts.cwd;

  // ---- reading the human's intent -------------------------------------------------------------

  server.registerTool(
    "vouch_list_contracts",
    {
      title: "List Intent Contracts",
      description:
        "List the Intent Contracts in this repository (.vouch/intents/). Each one is a human's statement of what a piece of work must achieve. Call this before starting work to find the contract for your task.",
      inputSchema: z.object({ repo: RepoArg }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ repo }) => {
      try {
        const r = new LocalRepo(where(repo));
        const rows = r.contracts().map((p) => {
          const c = parseContract(readFileSync(r.path(p), "utf8"));
          return { id: c.id, title: c.title, risk: c.risk, criteria: c.criteria.length, path: p };
        });
        if (!rows.length) {
          return text("No Intent Contracts in .vouch/intents/ yet. Ask the human what the work should achieve, then draft one with vouch_draft_contract (they approve it before it's written).");
        }
        return {
          ...text(rows.map((c) => `- ${c.id}: ${c.title} (risk ${c.risk}, ${c.criteria} criteria) — ${c.path}`).join("\n")),
          structuredContent: { contracts: rows },
        };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vouch_get_contract",
    {
      title: "Read an Intent Contract",
      description:
        "Read the Intent Contract for your task: the intent, the acceptance criteria you must satisfy, the paths you may change (scope), the risk, and this repository's stack and approved team conventions. Implement the work so that a test in your change proves each criterion.",
      inputSchema: z.object({ contract: ContractArg, repo: RepoArg }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ contract, repo }) => {
      try {
        const r = new LocalRepo(where(repo));
        const trusted = trustedConfig(r);
        const { path } = pickContract(r, contract);
        // The human's version from the base branch, not edits made in this branch.
        const { contract: c, check } = trusted.contract(path);
        // Stack plus the conventions for writing tests (and those for "all" steps).
        const guidance = readGuidance(r, "tests", trusted);
        const body = [
          `# ${c.title}  (${path})`,
          check.status === "changed"
            ? `Note: this branch edits the contract. You are working to ${trusted.ref}'s version below; edits made here don't count and will be flagged for review (${check.edits.join("; ")}).`
            : check.status === "new"
              ? `Note: this contract is new in this branch and hasn't been reviewed yet; confirm it with the human.`
              : "",
          `Intent: ${c.intent}`,
          c.request
            ? `What the person asked, in their own words (the criteria below paraphrase this; when they seem to differ, ask the person):\n<<<\n${c.request}\n>>>`
            : "",
          `Risk: ${c.risk}`,
          `Acceptance criteria (each needs a test in your change that would fail if it were violated):\n${c.criteria.map((x) => `- ${x.id}: ${x.text}`).join("\n")}`,
          `Scope — you may change: ${c.scope.allow.join(", ") || "(not declared)"}${c.scope.deny.length ? `\nNever change: ${c.scope.deny.join(", ")}` : ""}${c.limits.maxFilesChanged ? `\nAt most ${c.limits.maxFilesChanged} files.` : ""}`,
          c.lanes?.length
            ? `Lanes (work in one lane at a time and touch only its files; other agents may hold the others):\n${c.lanes.map((l) => `- ${l.id}: ${l.allow.join(", ")}${l.criteria.length ? ` (criteria ${l.criteria.join(", ")})` : ""}`).join("\n")}`
            : "",
          c.context.trim() ? `Context from the human:\n${c.context.trim()}` : "",
          guidance,
          "When you're done, call vouch_check_scope, then vouch_verify, and show the human the Proof Packet. Don't claim criteria are met yourself; the packet decides.",
        ]
          .filter(Boolean)
          .join("\n\n");
        return { ...text(body), structuredContent: { path, contract: c, contractCheck: check } };
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---- checking work in progress (free, deterministic) ------------------------------------------

  server.registerTool(
    "vouch_check_scope",
    {
      title: "Check scope and side effects",
      description:
        "Check your current changes (committed, uncommitted and new files, compared with the base branch) against the contract's scope, without any model call. Also reports side-effect signals: packaging or config changes, removed public API, changed defaults, and imports or declarations that duplicate what the target branch already has (a merge that would break the build). Use it while working and before vouch_verify.",
      inputSchema: z.object({ contract: ContractArg, base: z.string().optional().describe("Branch to compare with (default: origin's default branch, else main)"), repo: RepoArg }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ contract, base, repo }) => {
      try {
        const r = new LocalRepo(where(repo));
        const b = base ?? r.defaultBase();
        const trusted = trustedConfig(r, b);
        const { path } = pickContract(r, contract);
        const { contract: c, check } = trusted.contract(path);
        const { mergeBase, diff } = r.changeSince(b);
        const files = changedFilesFromDiff(diff);
        const scope = checkScope(c, files);
        const impact = analyzeImpact(r, mergeBase, diff, 12, r.resolve(b), trusted.ecosystems());
        const problems = [
          ...scope.denied.map((f) => `DENIED path changed: ${f} (revert this)`),
          ...scope.outOfScope.map((f) => `outside scope: ${f}`),
          ...(scope.overFileLimit ? [`${scope.filesChanged} files changed, over the contract's limit`] : []),
        ];
        const lines = [
          `Contract ${c.id} (${path}) · base ${b} @ ${mergeBase.slice(0, 8)} · ${files.length} file(s) changed`,
          check.status === "changed" ? `Contract edited in this branch; checked against ${b}'s version. The edit will be flagged for review: ${check.edits.join("; ")}` : "",
          problems.length ? `Scope problems:\n${problems.map((p) => `- ${p}`).join("\n")}` : "Scope: OK (tests, fixtures and docs outside scope don't count).",
          impact.signals.length ? `Side-effect signals:\n${impact.signals.map((s) => `- ${s}`).join("\n")}` : "No side-effect signals.",
        ];
        return { ...text(lines.filter(Boolean).join("\n\n")), structuredContent: { contract: c.id, contractCheck: check, files, scope, signals: impact.signals } };
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---- independent verification (model call) ----------------------------------------------------

  server.registerTool(
    "vouch_verify",
    {
      title: "Verify against the contract (Proof Packet)",
      description:
        "Independently verify the current changes against the Intent Contract and return a Proof Packet: which criteria a test in the change proves, which are weak or unproven, what could break, and scope. This makes a model call (API credits) and takes about a minute. Show the packet to the human; fix unproven criteria by adding tests, then verify again. Set suggestTests to also get drafts of the missing tests.",
      inputSchema: z.object({
        contract: ContractArg,
        base: z.string().optional().describe("Branch to compare with (default: origin's default branch, else main)"),
        suggestTests: z.boolean().optional().describe("Also draft tests for unproven criteria (one more model call)"),
        testResults: z.array(z.string()).optional().describe("JUnit XML files or folders from running the tests (repo-relative); failures and skipped tests then count against the change"),
        run: z
          .boolean()
          .optional()
          .describe("Also run the contract's named checks and the tests against deliberate bugs in the changed lines, from .vouch/policy.yml. Runs this repository's commands."),
        recheck: z
          .boolean()
          .optional()
          .describe("After fixing findings: re-run the verifier and only the specialist reviewers that found something blocking last time (cheaper). The final check still runs in full."),
        repo: RepoArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ contract, base, suggestTests, testResults, recheck, run, repo }) => {
      const { ctx, captured } = captureCtx(where(repo), opts.llm);
      try {
        const { packet } = await verify(ctx, {
          ...(contract ? { contract } : {}),
          ...(base ? { base } : {}),
          testContextKb: 24,
          json: false,
          failOn: "never",
          suggestTests: suggestTests ?? false,
          ...(testResults?.length ? { testResults } : {}),
          recheck: recheck ?? false,
          run: run ?? false,
        });
        const markdown = captured.out.join("\n");
        const notes = captured.log.filter((l) => l.trim()).join("\n");
        return {
          content: [{ type: "text" as const, text: `${markdown}\n\n---\n${notes}` }],
          structuredContent: summarise(packet),
        };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vouch_draft_contract",
    {
      title: "Draft an Intent Contract",
      description:
        "Draft an Intent Contract from the human's request (what should change and why). By default it only returns the draft: show it to the human and let them correct it. Set write to true only after they approve, which saves it to .vouch/intents/. Makes a model call.",
      inputSchema: z.object({
        title: z.string().describe("One line: what should change, in the human's words"),
        details: z.string().optional().describe("Why, constraints, what must keep working"),
        id: z.string().optional().describe("File name / id for the contract (default: from the title)"),
        write: z.boolean().optional().describe("Save it (only after the human approved the draft)"),
        repo: RepoArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ title, details, id, write, repo }) => {
      const { ctx, captured } = captureCtx(where(repo), opts.llm);
      try {
        const { path } = await newIntent(ctx, {
          title,
          ...(details ? { body: details } : {}),
          ...(id ? { id } : {}),
          interview: false,
          dryRun: !write,
          force: false,
        });
        const draft = captured.out.join("\n");
        return text(path ? `Saved ${relative(new LocalRepo(where(repo)).root, path)}:\n\n${draft}` : `Draft (not saved; show it to the human, then call again with write: true once they approve):\n\n${draft}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "vouch_doctor",
    {
      title: "Check Vouch setup",
      description: "Check that this machine and repository are ready for Vouch (Node, git, model access, contracts). No model calls. Use it when another Vouch tool fails with a setup error.",
      inputSchema: z.object({ repo: RepoArg }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ repo }) => {
      const { checks, ready, backend } = diagnose(realProbe(where(repo)), opts.llm.backend);
      const lines = checks.map((c) => `${c.level === "ok" ? "✓" : c.level === "fail" ? "✗" : c.level === "warn" ? "!" : "·"} ${c.label}: ${c.detail}${c.fix && c.level !== "ok" ? ` → ${c.fix}` : ""}`);
      return text(`${lines.join("\n")}\n\n${ready ? `Ready (backend: ${backend}).` : "Not ready: fix the ✗ items."}`);
    },
  );

  // ---- resources: contracts, profile, conventions ---------------------------------------------

  server.registerResource(
    "contract",
    new ResourceTemplate("vouch://contracts/{id}", {
      list: async () => {
        try {
          const r = new LocalRepo(opts.cwd);
          return {
            resources: r.contracts().map((p) => {
              const c = parseContract(readFileSync(r.path(p), "utf8"));
              return { uri: `vouch://contracts/${c.id}`, name: c.id, title: c.title, mimeType: "text/markdown" };
            }),
          };
        } catch {
          return { resources: [] };
        }
      },
    }),
    { title: "Intent Contract", description: "A human's Intent Contract from .vouch/intents/", mimeType: "text/markdown" },
    async (uri, { id }) => {
      const r = new LocalRepo(opts.cwd);
      const { path } = pickContract(r, String(id));
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: readFileSync(r.path(path), "utf8") }] };
    },
  );

  for (const [name, file, title] of [
    ["profile", PROFILE, "Repository profile (detected stack)"],
    ["conventions", LEARNED, "Team conventions (approved)"],
  ] as const) {
    server.registerResource(name, `vouch://${name}`, { title, mimeType: "text/markdown" }, async (uri) => {
      const r = new LocalRepo(opts.cwd);
      let body = "";
      try {
        body = readFileSync(r.path(VOUCH_DIR, file), "utf8");
      } catch {
        body = name === "profile" ? "No profile yet. Run `vouch learn` to detect the stack." : "No approved conventions yet.";
      }
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: body }] };
    });
  }

  // ---- prompt: the whole loop for an agent --------------------------------------------------------

  server.registerPrompt(
    "implement_contract",
    {
      title: "Implement an Intent Contract",
      description: "Work on a task the Vouch way: read the contract, implement within scope with a test per criterion, check scope, verify, and hand the human the Proof Packet.",
      argsSchema: { contract: z.string().optional().describe("Contract id (default: the only one, or the one named in the branch)") },
    },
    ({ contract }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Implement the Intent Contract${contract ? ` "${contract}"` : " for the current branch"} using the Vouch tools:`,
              "1. Call vouch_get_contract and read the intent, every acceptance criterion, the scope and the team conventions.",
              "2. Implement the change. Stay inside the allowed paths; never touch denied ones.",
              "3. For each criterion, add or update a test that would fail if that criterion were violated. Implementation alone doesn't count as proof.",
              "4. Run the project's tests. Then call vouch_check_scope and fix any scope problem or side-effect signal you didn't intend.",
              "5. Call vouch_verify. For each criterion it marks weak or unproven, strengthen the test and verify again (at most twice).",
              "6. Finish by showing the human the final Proof Packet, including anything still unproven and the risks it lists. Don't describe the work as verified yourself; the packet is the evidence.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}

/** The parts of a packet an agent acts on, as structured data. */
function summarise(p: ProofPacket) {
  return {
    verdict: p.verdict,
    verdictReasons: p.verdictReasons,
    ...(p.intentMatch ? { intentMatch: p.intentMatch } : {}),
    ...(p.reviews ? { reviews: p.reviews.map((r) => ({ role: r.role, findings: r.findings })) } : {}),
    criteria: p.criteria.map((c) => ({ id: c.id, status: c.status, reasoning: c.reasoning })),
    risk: { tier: p.risk.tier, reasons: p.risk.reasons, couldBreak: p.risk.blastRadius, signals: p.risk.signals ?? [] },
    scope: { outOfScope: p.scope.outOfScope, denied: p.scope.denied },
    suggestedTests: (p.suggestedTests ?? []).map((t) => ({ criteria: t.criterionIds, path: t.path, code: t.code })),
  };
}

/** `vouch mcp`: serve over stdio for an agent host (Claude Code, Cursor, VS Code, …). */
export function serveMcp(opts: VouchServerOptions): void {
  serveStdio(() => createVouchServer(opts), { onerror: (e) => process.stderr.write(`vouch mcp: ${e.message}\n`) });
}
