import { parseArgs } from "node:util";
import type { Backend, Effort } from "@vouchdev/core";
import { check, init, newIntent, refine, verify, type FailOn } from "./commands.ts";
import { doctor } from "./doctor.ts";
import { feedback, learn } from "./learn.ts";
import { localLedger, renderStats } from "./ledger.ts";
import { rank } from "./rank.ts";
import { runPipeline } from "./pipeline.ts";
import { findRun, listRuns, renderRun, renderRunList } from "./runs.ts";
import { hookStop, type HookAgent } from "./hook.ts";
import { hookInstall } from "./hook-install.ts";
import { LocalRepo } from "./repo.ts";
import { ledgerStats } from "@vouchdev/spec";
import { serveMcp } from "./mcp.ts";
import { defaultCtx, type Ctx } from "./context.ts";
import { closest } from "./typos.ts";
import { completionScript, SHELLS, type CompletionSpec, type Shell } from "./completion.ts";

export const USAGE = `vouch: give the intent, let any agent do the work, prove the result.

Usage:
  vouch doctor [--backend api|claude-code]
                                     check this machine and repo are ready (no model calls)
  vouch init [--action]              set up .vouch/ here (--action also adds a GitHub workflow for PRs)
  vouch new [--issue 142]            draft an Intent Contract (asks a few questions first)
            [--title "..."] [--body "..."] [--id name] [--no-interview] [--dry-run] [--force]
  vouch verify [contract]            verify this branch's change against its contract
            [--base main] [--json] [--out packet.json] [--fail-on fail|attention|never]
            [--test-context-kb 24] [--suggest-tests] [--write-tests] [--test-results junit.xml|dir]
            [--max-diff-kb 300] [--recheck] [--run]
  vouch refine [contract]            tidy a contract in place, after showing the diff (no model calls)
            [--yes] [--check]
  vouch check [files...]             validate contract files (no model calls)
  vouch feedback <id> confirm|dismiss ["why"] [--contract id]
                                     judge one finding (AC1, R1, S1, T1) from the last packet
  vouch learn [--yes] [--no-propose] refresh the repo profile and propose team conventions from feedback
  vouch run <contract> [--base main] [--in-place]
                                     hand the contract to your agent's CLI, verify, send findings back to fix, stop at the merge decision
  vouch run status [id] [--json]     what each run did, step by step (from .vouch/runs/)
  vouch rank <contract> <branch> <branch> [...] [--base main] [--json]
                                     best of N: verify several attempts at one contract and rank them
  vouch hook install [--agent claude-code|cursor]
                                     make the agent's Stop hook run Vouch, and add the Vouch skill (both agents by default)
  vouch hook stop --agent claude-code|cursor
                                     the Stop hook itself: reads the agent's JSON on stdin, answers on stdout
  vouch ledger [--json]              how the merge policy's decisions turned out, from the vouch-ledger branch
  vouch mcp                          run as an MCP server so coding agents can read contracts and verify their work
  vouch completion [bash|zsh|fish]   print a tab-completion script for your shell (see the comment at its top)

Model options (new, verify, run, rank, learn, hook, mcp): --model ID (default claude-opus-5-5 or VOUCH_MODEL), --effort low|medium|high
  --backend api           Anthropic API, billed as API credits (default; ANTHROPIC_API_KEY or 'ant auth login')
  --backend claude-code   your own Claude Pro/Max plan through the local 'claude' CLI (personal use only)
  Or set VOUCH_BACKEND. --issue uses the gh CLI.

Exit codes: 0 ok, 1 the verdict tripped --fail-on (default: fail), a contract is invalid, or refine --check
found changes to make, 2 error.`;

const OPTIONS = {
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
  run: { type: "boolean", default: false },
  "in-place": { type: "boolean", default: false },
  agent: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  backend: { type: "string" },
  cwd: { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

const FAIL_ON = ["fail", "attention", "never"];
/** The values each fixed-choice option allows, checked before any command runs. */
const CHOICES: Partial<Record<keyof typeof OPTIONS, readonly string[]>> = {
  "fail-on": FAIL_ON,
  effort: ["low", "medium", "high"],
  backend: ["api", "claude-code"],
  agent: ["claude-code", "cursor"],
};
/** Options that take a size in KB; test-context-kb may be 0 to send no test files. */
const KB: Partial<Record<keyof typeof OPTIONS, { min: number; example: number }>> = { "test-context-kb": { min: 0, example: 24 }, "max-diff-kb": { min: 1, example: 300 } };
const COMMANDS = ["doctor", "init", "new", "verify", "run", "refine", "check", "feedback", "learn", "rank", "hook", "ledger", "mcp", "completion"] as const;

type Option = keyof typeof OPTIONS;
const MODEL: Option[] = ["model", "effort", "backend"];
/** Which options each command reads; anything else given to it would be silently ignored. */
const ACCEPTS: Record<(typeof COMMANDS)[number], Option[]> = {
  doctor: ["backend"],
  init: ["action"],
  new: ["issue", "title", "body", "id", "no-interview", "dry-run", "force", ...MODEL],
  verify: ["base", "json", "out", "fail-on", "test-context-kb", "suggest-tests", "test-results", "max-diff-kb", "write-tests", "recheck", "run", ...MODEL],
  run: ["base", "in-place", "json", ...MODEL],
  refine: ["yes", "check"],
  check: [],
  feedback: ["contract"],
  learn: ["yes", "no-propose", ...MODEL],
  rank: ["base", "json", "max-diff-kb", ...MODEL],
  // The hook verifies inside the agent's session, so it takes the model options too.
  hook: ["agent", ...MODEL],
  ledger: ["json"],
  mcp: MODEL,
  completion: [],
};
const GLOBAL: Option[] = ["cwd", "help", "version"];
const MODEL_COMMANDS = COMMANDS.filter((c) => ACCEPTS[c].includes("model"));

/** The commands, their options and the allowed option values, for shell completion. */
export function completionSpec(): CompletionSpec {
  const lines = USAGE.split("\n");
  const about = (cmd: string) => {
    const at = lines.findIndex((l) => l.startsWith(`  vouch ${cmd} `) || l === `  vouch ${cmd}`);
    const next = lines[at + 1] ?? "";
    return (/^ {37}\S/.test(next) ? next : lines[at]!.slice(37)).trim();
  };
  const values: Record<string, string[]> = Object.fromEntries(Object.entries(CHOICES).map(([k, v]) => [k, [...v]]));
  for (const [name, o] of Object.entries(OPTIONS)) if (o.type === "string" && !values[name]) values[name] = [];
  return {
    commands: COMMANDS.map((name) => ({ name, about: about(name), options: [...ACCEPTS[name]] })),
    global: GLOBAL.filter((o) => o !== "version"),
    values,
    positionals: {
      verify: { kinds: ["contract"] },
      refine: { kinds: ["contract"] },
      run: { kinds: ["contract"] },
      rank: { kinds: ["contract"], rest: "branch" },
      hook: { kinds: ["hook"] },
      feedback: { kinds: ["", "verdict"] },
      completion: { kinds: ["shell"] },
    },
    contractOptions: ["contract"],
  };
}

/** One note per option the command doesn't read, naming the commands it is for, so a stray flag isn't silently dropped. */
export function ignoredOptions(cmd: string, given: string[]): string[] {
  if (!(COMMANDS as readonly string[]).includes(cmd)) return [];
  const accepts = ACCEPTS[cmd as (typeof COMMANDS)[number]];
  return [...new Set(given)]
    .filter((o) => !GLOBAL.includes(o as Option) && !accepts.includes(o as Option))
    .map((o) => {
      const users = COMMANDS.filter((c) => ACCEPTS[c].includes(o as Option));
      const forWhat = users.length ? ` (it is for ${users.map((c) => `'vouch ${c}'`).join(", ")})` : "";
      return `Note: --${o} has no effect on 'vouch ${cmd}'${forWhat}, so it was ignored. Run 'vouch ${cmd} --help' for its options.`;
    });
}

/**
 * The first option value the command can't use, as a one-line error with a suggestion, so a
 * typo like `--effort hgih` fails at once instead of inside a model call. Options the command
 * ignores are not checked: they already get a note and must not fail the run.
 */
export function badValue(cmd: string, values: Record<string, unknown>): string | undefined {
  if (!(COMMANDS as readonly string[]).includes(cmd)) return undefined;
  for (const name of ACCEPTS[cmd as (typeof COMMANDS)[number]]) {
    const value = values[name];
    if (typeof value !== "string") continue;
    const choices = CHOICES[name];
    if (choices && !choices.includes(value)) {
      const guess = closest(value, choices);
      return `--${name} "${value}" is not one of ${choices.join(", ")}.${guess ? ` Did you mean '--${name} ${guess}'?` : ""}`;
    }
    const kb = KB[name];
    if (kb && !(/^\d+(\.\d+)?$/.test(value.trim()) && Number(value) >= kb.min)) {
      return `--${name} "${value}" must be a number of KB${kb.min > 0 ? ` (at least ${kb.min})` : " (0 or more)"}, e.g. --${name} ${kb.example}.`;
    }
  }
  return undefined;
}

/** The usage lines for one command, so `vouch verify --help` shows only what verify takes. */
export function commandUsage(cmd: string): string | undefined {
  const lines = USAGE.split("\n");
  // Every usage entry for the command (`vouch hook install …` and `vouch hook stop …`), each with its continuation lines.
  const shown: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    if (!(lines[at]!.startsWith(`  vouch ${cmd} `) || lines[at] === `  vouch ${cmd}`)) continue;
    let end = at + 1;
    while (end < lines.length && /^ {9,}\S/.test(lines[end]!)) end++;
    shown.push(...lines.slice(at, end));
    at = end - 1;
  }
  if (!shown.length) return undefined;
  const model = MODEL_COMMANDS.includes(cmd as (typeof COMMANDS)[number]) ? `\n\n${USAGE.slice(USAGE.indexOf("Model options"), USAGE.indexOf("\n\nExit codes"))}` : "";
  return `Usage:\n${shown.join("\n")}${model}\n\nRun 'vouch --help' for every command.`;
}

/** Turns parseArgs' error into one line that says what was wrong and, for a typo, what was meant. */
function badOption(message: string, argv: string[]): string {
  const unknown = /Unknown option '(-{1,2})([^']+)'/.exec(message);
  if (!unknown) return `error: ${message.split(". ")[0]}\nRun 'vouch --help' for usage.`;
  const [, dashes, name] = unknown;
  const longs = Object.keys(OPTIONS);
  const shorts = Object.entries(OPTIONS).flatMap(([long, o]) => ("short" in o ? [[o.short, long] as const] : []));
  // `-json` reaches parseArgs as the short flags -j -s -o -n, so look at the whole word that was typed.
  const typed = dashes === "-" ? argv.find((a) => /^-[^-]/.test(a) && a.slice(1).startsWith(name!))?.slice(1).split("=")[0] : undefined;
  const guess =
    dashes === "--"
      ? closest(name!, longs)
      : typed && typed.length > 1
        ? closest(typed, longs)
        : shorts.find(([s]) => s === name!.toLowerCase())?.[1];
  const cmd = argv.find((a) => !a.startsWith("-"));
  const shown = typed && typed.length > 1 ? `-${typed}` : `${dashes}${name}`;
  const help = cmd && (COMMANDS as readonly string[]).includes(cmd) ? `vouch ${cmd} --help` : "vouch --help";
  return `Unknown option '${shown}'.${guess ? ` Did you mean '--${guess}'?` : ""}\nRun '${help}' to see the options.`;
}

/** Runs one CLI invocation and returns its exit code. `ctxFor` lets tests inject IO and a fake model client. */
export async function main(argv: string[], ctxFor: (llm: Ctx["llm"]) => Ctx = defaultCtx): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS, tokens: true });
  } catch (e) {
    ctxFor({}).log(badOption((e as Error).message, argv));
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
    ctx.out((cmd && commandUsage(cmd)) || USAGE);
    return 0;
  }
  const given = parsed.tokens.flatMap((t) => (t.kind === "option" ? [t.name] : []));
  for (const note of ignoredOptions(cmd, given)) ctx.log(note);
  const invalid = badValue(cmd, values);
  if (invalid) {
    ctx.log(`error: ${invalid}\nRun 'vouch ${cmd} --help' to see the options.`);
    return 2;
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
          run: values.run,
          failOn,
        });
        return exitCode;
      }
      case "run": {
        if (rest[0] === "status") {
          const root = new LocalRepo(ctx.cwd).root;
          // "latest" with nothing recorded yet is an answer, not an error.
          if (rest[1] === "latest" && !listRuns(root).length) {
            ctx.out(values.json ? "null" : renderRunList([]));
          } else if (rest[1]) {
            const r = findRun(root, rest[1]);
            ctx.out(values.json ? JSON.stringify(r, null, 2) : renderRun(root, r));
          } else {
            const runs = listRuns(root);
            ctx.out(values.json ? JSON.stringify(runs, null, 2) : renderRunList(runs));
          }
          return 0;
        }
        // Ctrl-C stops the agent and records the run as stopped, instead of leaving it "running".
        const abort = new AbortController();
        const onInt = () => abort.abort();
        process.once("SIGINT", onInt);
        try {
          const { exitCode } = await runPipeline(ctx, {
            ...(rest[0] ? { contract: rest[0] } : {}),
            ...(values.base ? { base: values.base } : {}),
            inPlace: values["in-place"],
            signal: abort.signal,
          });
          return exitCode;
        } finally {
          process.removeListener("SIGINT", onInt);
        }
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
      case "hook": {
        const [sub] = rest;
        const agent = values.agent as HookAgent | undefined;
        if (sub === "install") {
          hookInstall(ctx, agent ? [agent] : ["claude-code", "cursor"]);
          return 0;
        }
        if (sub === "stop") {
          if (!agent) throw new Error("Usage: vouch hook stop --agent claude-code|cursor");
          const stdin = await readStdin();
          // stdout carries only the agent's JSON answer; Vouch's own output goes to stderr.
          const answer = await hookStop((cwd) => ({ ...ctx, cwd, out: () => {}, log: (t) => process.stderr.write(`${t}\n`), ask: null }), agent, stdin, ctx.cwd);
          ctx.out(answer);
          return 0;
        }
        throw new Error("Usage: vouch hook install [--agent claude-code|cursor] | vouch hook stop --agent claude-code|cursor");
      }
      case "completion": {
        const shell = rest[0] ?? /(bash|zsh|fish)$/.exec(process.env.SHELL ?? "")?.[1];
        if (!shell || !(SHELLS as readonly string[]).includes(shell)) {
          throw new Error(`${shell ? `no completion for "${shell}"` : "could not tell your shell from $SHELL"}; use 'vouch completion ${SHELLS.join("|")}'`);
        }
        ctx.out(completionScript(shell as Shell, completionSpec()).trimEnd());
        return 0;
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
      default: {
        const guess = closest(cmd, COMMANDS);
        ctx.log(
          `Unknown command "${cmd}".${guess ? ` Did you mean "vouch ${guess}"?` : ""}\n` +
            `Commands: ${COMMANDS.join(", ")}. Run 'vouch --help' for details.`,
        );
        return 2;
      }
    }
  } catch (e) {
    ctx.log(`error: ${(e as Error).message}`);
    return 2;
  }
}

/** All of stdin, or "" when nothing is piped in (an interactive terminal). */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
