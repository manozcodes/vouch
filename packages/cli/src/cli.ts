import { parseArgs } from "node:util";
import type { Backend, Effort } from "@vouchdev/core";
import { check, init, newIntent, refine, verify, type FailOn } from "./commands.ts";
import { doctor } from "./doctor.ts";
import { feedback, learn } from "./learn.ts";
import { localLedger, renderStats } from "./ledger.ts";
import { rank } from "./rank.ts";
import { LocalRepo } from "./repo.ts";
import { ledgerStats } from "@vouchdev/spec";
import { serveMcp } from "./mcp.ts";
import { defaultCtx, type Ctx } from "./context.ts";

export const USAGE = `vouch: give the intent, let any agent do the work, prove the result.

Usage:
  vouch doctor                       check this machine and repo are ready (no model calls)
  vouch init [--action]              set up .vouch/ here (--action also adds a GitHub workflow for PRs)
  vouch new [--issue 142]            draft an Intent Contract (asks a few questions first)
            [--title "..."] [--body "..."] [--id name] [--no-interview] [--dry-run] [--force]
  vouch verify [contract]            verify this branch's change against its contract
            [--base main] [--json] [--out packet.json] [--fail-on fail|attention|never]
            [--test-context-kb 24] [--suggest-tests] [--write-tests] [--test-results junit.xml|dir]
            [--max-diff-kb 300] [--recheck]
  vouch refine [contract]            tidy a contract in place, after showing the diff (no model calls)
            [--yes] [--check]
  vouch check [files...]             validate contract files (no model calls)
  vouch feedback <id> confirm|dismiss ["why"] [--contract id]
                                     judge one finding (AC1, R1, S1, T1) from the last packet
  vouch learn [--yes] [--no-propose] refresh the repo profile and propose team conventions from feedback
  vouch rank <contract> <branch> <branch> [...] [--base main] [--json]
                                     best of N: verify several attempts at one contract and rank them
  vouch ledger [--json]              how the merge policy's decisions turned out, from the vouch-ledger branch
  vouch mcp                          run as an MCP server so coding agents can read contracts and verify their work

Model options (new, verify): --model ID (default claude-opus-5-5 or VOUCH_MODEL), --effort low|medium|high
  --backend api           Anthropic API, billed as API credits (default; ANTHROPIC_API_KEY or 'ant auth login')
  --backend claude-code   your own Claude Pro/Max plan through the local 'claude' CLI (personal use only)
  Or set VOUCH_BACKEND. --issue uses the gh CLI.

Exit codes: 0 ok, 1 the verdict tripped --fail-on (default: fail), a contract is invalid, or refine --check
found changes to make, 2 error.`;

/** Runs one CLI invocation and returns its exit code. `ctxFor` lets tests inject IO and a fake model client. */
export async function main(argv: string[], ctxFor: (llm: Ctx["llm"]) => Ctx = defaultCtx): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        issue: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        id: { type: "string" },
        "no-interview": { type: "boolean", default: false },
        yes: { type: "boolean", short: "y", default: false },
        check: { type: "boolean", default: false },
        contract: { type: "string" },
        "no-propose": { type: "boolean", default: false },
        action: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        base: { type: "string" },
        json: { type: "boolean", default: false },
        out: { type: "string" },
        "fail-on": { type: "string", default: "fail" },
        "test-context-kb": { type: "string", default: "24" },
        "suggest-tests": { type: "boolean", default: false },
        "test-results": { type: "string", multiple: true },
        "max-diff-kb": { type: "string" },
        "write-tests": { type: "boolean", default: false },
        recheck: { type: "boolean", default: false },
        model: { type: "string" },
        effort: { type: "string" },
        backend: { type: "string" },
        cwd: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n\n${USAGE}\n`);
    return 2;
  }
  const { positionals, values } = parsed;
  const [cmd, ...rest] = positionals;
  const ctx = ctxFor({
    ...(values.model ? { model: values.model } : {}),
    ...(values.effort ? { effort: values.effort as Effort } : {}),
    ...(values.backend ? { backend: values.backend as Backend } : {}),
  });
  if (values.cwd) ctx.cwd = values.cwd;
  if (values.version) {
    ctx.out(`vouch ${process.env.VOUCH_CLI_VERSION ?? "dev"}`);
    return 0;
  }
  if (values.help || !cmd) {
    ctx.out(USAGE);
    return 0;
  }

  try {
    switch (cmd) {
      case "mcp":
        // stdout now carries the MCP protocol; nothing else may print to it.
        serveMcp({ cwd: ctx.cwd, llm: ctx.llm });
        return 0;
      case "doctor":
        return doctor(ctx);
      case "init":
        init(ctx, { action: values.action });
        return 0;
      case "new":
        await newIntent(ctx, {
          ...(values.issue ? { issue: values.issue } : {}),
          ...(values.title ? { title: values.title } : {}),
          ...(values.body ? { body: values.body } : {}),
          ...(values.id ? { id: values.id } : {}),
          interview: !values["no-interview"],
          dryRun: values["dry-run"],
          force: values.force,
        });
        return 0;
      case "verify": {
        const failOn = values["fail-on"] as FailOn;
        if (!["fail", "attention", "never"].includes(failOn)) throw new Error("--fail-on must be fail, attention or never");
        const { exitCode } = await verify(ctx, {
          ...(rest[0] ? { contract: rest[0] } : {}),
          ...(values.base ? { base: values.base } : {}),
          ...(values.out ? { out: values.out } : {}),
          testContextKb: Number(values["test-context-kb"]),
          json: values.json,
          suggestTests: values["suggest-tests"],
          ...(values["test-results"]?.length ? { testResults: values["test-results"] } : {}),
          ...(values["max-diff-kb"] ? { maxDiffKb: Number(values["max-diff-kb"]) } : {}),
          writeTests: values["write-tests"],
          recheck: values.recheck,
          failOn,
        });
        return exitCode;
      }
      case "refine":
        return await refine(ctx, { ...(rest[0] ? { contract: rest[0] } : {}), yes: values.yes, check: values.check });
      case "feedback": {
        const [finding, verdict, ...why] = rest;
        if (!finding || !verdict) throw new Error('Usage: vouch feedback <finding-id> confirm|dismiss ["why"]');
        return feedback(ctx, { finding, verdict, ...(why.length ? { reason: why.join(" ") } : {}), ...(values.contract ? { contract: values.contract } : {}) });
      }
      case "learn":
        return await learn(ctx, { yes: values.yes, noPropose: values["no-propose"] });
      case "check":
        return check(ctx, rest) ? 1 : 0;
      case "rank": {
        const [contract, ...branches] = rest;
        if (!contract) throw new Error("Usage: vouch rank <contract> <branch> <branch> [...]");
        const ranked = await rank(ctx, {
          contract,
          branches,
          ...(values.base ? { base: values.base } : {}),
          json: values.json,
          ...(values["max-diff-kb"] ? { maxDiffKb: Number(values["max-diff-kb"]) } : {}),
        });
        return ranked[0]?.packet ? 0 : 1;
      }
      case "ledger": {
        const ledger = localLedger(new LocalRepo(ctx.cwd));
        if (!ledger) {
          ctx.log("No vouch-ledger branch on origin yet. The GitHub Action starts it with the first PR it verifies (see the README's merge policy section).");
          return 0;
        }
        const stats = ledgerStats(ledger.events);
        ctx.out(values.json ? JSON.stringify(stats, null, 2) : renderStats(stats));
        if (ledger.skipped) ctx.log(`(${ledger.skipped} line(s) skipped: written by a newer Vouch, or edited by hand)`);
        return 0;
      }
      default:
        ctx.log(`Unknown command "${cmd}"\n\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    ctx.log(`error: ${(e as Error).message}`);
    return 2;
  }
}
