import { parseArgs } from "node:util";
import { collect } from "./collect.ts";
import { previewContext, reverdict, run } from "./run.ts";
import { causes } from "./causes.ts";
import { score, scorePool } from "./score.ts";

const USAGE = `Usage:
  pnpm backtest collect <owner/repo> [--n 15] [--held-per-reverted 1] [--match-days 60] [--max-diff-kb 120] [--min-age-days 30] [--require-issue] [--merged-after 2026-07-01]
  pnpm backtest run     <owner/repo> [--concurrency 3] [--limit N] [--prs 12,34] [--test-context-kb 24] [--no-impact] [--reverify] [--model ID] [--effort high] [--backend api|claude-code]
  pnpm backtest context <owner/repo> [--prs 12,34] [--test-context-kb 24]   (preview the existing tests the verifier would see; no credits)
  pnpm backtest reverdict <owner/repo>   (re-apply scope + verdict rules offline; no API calls)
  pnpm backtest score   <owner/repo>
  pnpm backtest pool    <owner/repo> <owner/repo> ...   (score several repos as one sample)
  pnpm backtest causes  <owner/repo> ...   [--backend api|claude-code] [--concurrency 3]   (did packets name the real cause of each revert?)

Env: GITHUB_TOKEN or a \`gh auth login\` session (recommended), ANTHROPIC_API_KEY (or an \`ant auth login\` profile), VOUCH_MODEL, VOUCH_BACKEND (api or claude-code).
Data is written to backtest-data/<owner>__<repo>/.`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    n: { type: "string", default: "15" },
    "held-per-reverted": { type: "string", default: "1" },
    "match-days": { type: "string", default: "60" },
    "max-diff-kb": { type: "string", default: "120" },
    "min-age-days": { type: "string", default: "30" },
    "merged-after": { type: "string" },
    "require-issue": { type: "boolean", default: false },
    concurrency: { type: "string", default: "3" },
    limit: { type: "string" },
    prs: { type: "string" },
    "test-context-kb": { type: "string", default: "24" },
    reverify: { type: "boolean", default: false },
    "no-impact": { type: "boolean", default: false },
    model: { type: "string" },
    effort: { type: "string" },
    backend: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const [cmd, repo] = positionals;
const log = (m: string) => console.log(m);

if (values.help || !cmd || !repo) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}

try {
  if (cmd === "collect") {
    const f = await collect(repo, {
      n: Number(values.n),
      maxDiffKb: Number(values["max-diff-kb"]),
      minAgeDays: Number(values["min-age-days"]),
      ...(values["merged-after"] ? { mergedAfter: values["merged-after"] } : {}),
      requireIssue: values["require-issue"],
      heldPerReverted: Number(values["held-per-reverted"]),
      matchDays: Number(values["match-days"]),
      log,
    });
    const rev = f.cases.filter((c) => c.reverted).length;
    const issues = f.cases.filter((c) => c.intentSource === "issue").length;
    log(`\n${f.cases.length} cases (${rev} reverted, ${f.cases.length - rev} held; ${issues} with a linked issue), ${f.skipped.length} skipped.`);
  } else if (cmd === "run") {
    const records = await run(repo, {
      concurrency: Number(values.concurrency),
      limit: values.limit ? Number(values.limit) : undefined,
      prs: values.prs ? values.prs.split(",").map(Number) : undefined,
      testContextKb: Number(values["test-context-kb"]),
      reverify: values.reverify,
      impact: !values["no-impact"],
      model: values.model,
      effort: values.effort as never,
      ...(values.backend ? { backend: values.backend as never } : {}),
      log,
    });
    const failed = records.filter((r) => !r.ok).length;
    log(`\n${records.length - failed} ok, ${failed} failed. Next: pnpm backtest score ${repo}`);
  } else if (cmd === "context") {
    await previewContext(repo, {
      prs: values.prs ? values.prs.split(",").map(Number) : undefined,
      testContextKb: Number(values["test-context-kb"]),
      log,
    });
  } else if (cmd === "reverdict") {
    const changes = reverdict(repo, log);
    log(`\n${changes.length} packet(s) re-checked, ${changes.filter((c) => c.from !== c.to).length} verdict(s) changed. No API calls made.`);
  } else if (cmd === "causes") {
    const s = await causes(positionals.slice(1), {
      ...(values.model ? { model: values.model } : {}),
      ...(values.effort ? { effort: values.effort as never } : {}),
      ...(values.backend ? { backend: values.backend as never } : {}),
      concurrency: Number(values.concurrency),
      log,
    });
    log(`\n${s.stated} of ${s.judged} reverts state a cause · own packet hit ${s.own.rate === null ? "—" : Math.round(s.own.rate * 100) + "%"} vs control ${s.control.rate === null ? "—" : Math.round(s.control.rate * 100) + "%"} · AUC ${s.auc?.toFixed(2) ?? "n/a"}`);
    log("report: backtest-data/causes-report.md");
  } else if (cmd === "pool") {
    const s = scorePool(positionals.slice(1));
    log(`${s.reverted.n} reverted / ${s.held.n} held · AUC ${s.auc?.toFixed(2) ?? "n/a"} · evidence gap ${s.aucParts.evidenceGap?.toFixed(2) ?? "n/a"} · risk tier ${s.aucParts.riskTier?.toFixed(2) ?? "n/a"}`);
    log("report: backtest-data/pooled-report.md");
  } else if (cmd === "score") {
    const s = score(repo);
    log(`reverted flagged: ${s.reverted.flagged}/${s.reverted.n} · held flagged: ${s.held.flagged}/${s.held.n} · lift: ${s.lift?.toFixed(2) ?? "n/a"}`);
    log(`report: backtest-data/${repo.replace("/", "__")}/report.md`);
  } else {
    console.log(USAGE);
    process.exit(1);
  }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}
