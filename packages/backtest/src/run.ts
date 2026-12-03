import { mkdirSync } from "node:fs";
import { changedFilesFromDiff, draftContract, renderPacketMarkdown, verifyChange, type LlmOptions } from "@vouchdev/core";
import { checkScope, computeVerdict, parseContract, serializeContract, type ProofPacket } from "@vouchdev/spec";
import { baseContextFor, existingTestsFor } from "./context.ts";
import { Store, type CasesFile, type RunRecord } from "./store.ts";

export interface RunOptions extends LlmOptions {
  concurrency: number;
  limit?: number;
  /** Only run these PR numbers. */
  prs?: number[];
  /** Byte budget (KB) of existing related tests shown to the verifier. 0 = diff only. */
  testContextKb: number;
  /** Give the verifier computed blast radius (changed code's dependents, side-effect signals). Default true. */
  impact?: boolean;
  /** Re-verify PRs that already have a packet, reusing their contracts. Old packets go to packets-prev/. */
  reverify?: boolean;
  log?: (msg: string) => void;
}

/** Draft a contract from each case's intent, then verify the PR diff against it. Resumable. */
export async function run(repo: string, opts: RunOptions): Promise<RunRecord[]> {
  const log = opts.log ?? (() => {});
  const store = new Store(repo);
  const { cases, layout } = store.readJson<CasesFile>("cases.json");
  const records = new Map<number, RunRecord>(
    store.has("runs.json") ? store.readJson<RunRecord[]>("runs.json").map((r) => [r.pr, r]) : [],
  );
  const pending = cases.filter(
    (c) => (opts.reverify || !store.has("packets", `${c.pr}.json`)) && (!opts.prs || opts.prs.includes(c.pr)),
  );
  const todo = pending.slice(0, opts.limit);
  const done = opts.reverify ? 0 : cases.filter((c) => store.has("packets", `${c.pr}.json`)).length;
  log(`${done} already done, ${todo.length} to run${todo.length < pending.length ? ` (${pending.length - todo.length} held back by --limit)` : ""}`);

  const queue = [...todo];
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const usage = { inputTokens: 0, outputTokens: 0 };
      try {
        let contract;
        if (store.has("contracts", `${c.pr}.md`)) {
          contract = parseContract(store.read("contracts", `${c.pr}.md`));
        } else {
          const drafted = await draftContract(
            {
              id: `pr-${c.pr}`,
              repo,
              request: c.request,
              repoLayout: layout,
              source: c.intentSource === "issue" ? { kind: "github-issue", ref: `${repo}#${c.issue}` } : { kind: "github-pr", ref: `${repo}#${c.pr}` },
            },
            opts,
          );
          contract = drafted.contract;
          usage.inputTokens += drafted.usage.inputTokens;
          usage.outputTokens += drafted.usage.outputTokens;
          store.write(serializeContract(contract), "contracts", `${c.pr}.md`);
        }
        const diff = store.read("diffs", `${c.pr}.diff`);
        const { tests: existingTests, impact } = await baseContextFor(store, c, contract, diff, {
          testContextKb: opts.testContextKb,
          impact: opts.impact ?? true,
        });
        const { packet, usage: vu } = await verifyChange(
          { contract, diff, subject: { repo, pr: c.pr }, existingTests, ...(impact ? { impact } : {}) },
          opts,
        );
        if (store.has("packets", `${c.pr}.json`)) {
          mkdirSync(store.path("packets-prev"), { recursive: true });
          store.write(store.read("packets", `${c.pr}.json`), "packets-prev", `${c.pr}.json`);
        }
        usage.inputTokens += vu.inputTokens;
        usage.outputTokens += vu.outputTokens;
        store.writeJson(packet, "packets", `${c.pr}.json`);
        store.write(renderPacketMarkdown(packet, contract), "packets", `${c.pr}.md`);
        records.set(c.pr, { pr: c.pr, ok: true, model: packet.verifier.model, usage, existingTests: existingTests.map((t) => t.path) });
        log(`  #${c.pr} ${c.reverted ? "[reverted]" : "[held]    "} → ${packet.verdict}`);
      } catch (e) {
        records.set(c.pr, { pr: c.pr, ok: false, error: (e as Error).message, usage });
        log(`  #${c.pr} error: ${(e as Error).message}`);
      }
      store.writeJson([...records.values()], "runs.json");
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
  store.writeJson({ ...store.readJson<CasesFile>("cases.json"), cases }, "cases.json"); // persist resolved baseSha
  // Only this run's records; runs.json keeps the full history.
  return todo.map((c) => records.get(c.pr)!).filter(Boolean);
}

/**
 * Re-apply the current scope check and verdict policy to existing packets.
 * Deterministic and offline: no API calls, no credits. Use after changing the policy.
 */
export function reverdict(repo: string, log: (msg: string) => void = () => {}): { pr: number; from: string; to: string }[] {
  const store = new Store(repo);
  const { cases } = store.readJson<CasesFile>("cases.json");
  const changes: { pr: number; from: string; to: string }[] = [];
  for (const c of cases) {
    if (!store.has("packets", `${c.pr}.json`) || !store.has("contracts", `${c.pr}.md`)) continue;
    const contract = parseContract(store.read("contracts", `${c.pr}.md`));
    const packet = store.readJson<ProofPacket>("packets", `${c.pr}.json`);
    const scope = checkScope(contract, changedFilesFromDiff(store.read("diffs", `${c.pr}.diff`)));
    const { verdict, reasons } = computeVerdict({ criteria: packet.criteria, scope, risk: packet.risk });
    const next: ProofPacket = { ...packet, scope, verdict, verdictReasons: reasons };
    store.writeJson(next, "packets", `${c.pr}.json`);
    store.write(renderPacketMarkdown(next, contract), "packets", `${c.pr}.md`);
    changes.push({ pr: c.pr, from: packet.verdict, to: verdict });
    log(`  #${c.pr} ${packet.verdict}${packet.verdict === verdict ? "" : ` → ${verdict}`}`);
  }
  return changes;
}

/** Show which existing tests each case's verifier would see. GitHub + git only; no model calls. */
export async function previewContext(
  repo: string,
  opts: { prs?: number[]; testContextKb: number; log: (msg: string) => void },
): Promise<void> {
  const store = new Store(repo);
  const file = store.readJson<CasesFile>("cases.json");
  for (const c of file.cases) {
    if (opts.prs && !opts.prs.includes(c.pr)) continue;
    if (!store.has("contracts", `${c.pr}.md`)) {
      opts.log(`#${c.pr}: no contract yet (run drafts it)`);
      continue;
    }
    const contract = parseContract(store.read("contracts", `${c.pr}.md`));
    const { tests, terms } = await existingTestsFor(store, c, contract, store.read("diffs", `${c.pr}.diff`), opts.testContextKb);
    const kb = tests.reduce((t, x) => t + Buffer.byteLength(x.content), 0) / 1024;
    opts.log(`#${c.pr} ${c.reverted ? "[reverted]" : "[held]"} base ${c.baseSha?.slice(0, 8)} · terms: ${terms.join(", ") || "none"} · ${tests.length} test file(s), ${kb.toFixed(1)}KB`);
    for (const t of tests) opts.log(`    ${t.path}${t.truncated ? " (truncated)" : ""} ← ${t.matched.join(", ")}`);
  }
  store.writeJson(file, "cases.json");
}
