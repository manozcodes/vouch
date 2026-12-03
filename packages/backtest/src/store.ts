import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface BacktestCase {
  pr: number;
  url: string;
  title: string;
  mergedAt: string;
  /** Ground truth: a later PR reverted this one. */
  reverted: boolean;
  revertedBy?: number;
  /** Where the intent came from. "issue" is the honest setup; "pr" leaks implementation detail. */
  intentSource: "issue" | "pr";
  issue?: number;
  request: { title: string; body: string };
  diffBytes: number;
  changedFiles: number;
  /** PR base commit, for reading the tests that already existed. Filled in lazily by `run`. */
  baseSha?: string;
}

export interface CasesFile {
  repo: string;
  collectedAt: string;
  layout: string[];
  cases: BacktestCase[];
  skipped: { pr: number; reason: string }[];
}

export interface RunRecord {
  pr: number;
  ok: boolean;
  error?: string;
  model?: string;
  usage?: { inputTokens: number; outputTokens: number };
  /** Existing test files shown to the verifier. */
  existingTests?: string[];
}

/** On-disk layout: backtest-data/<owner>__<repo>/{cases.json,diffs/,contracts/,packets/,runs.json,report.md} */
export class Store {
  readonly dir: string;
  constructor(
    readonly repo: string,
    root = "backtest-data",
  ) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Expected owner/repo, got "${repo}"`);
    this.dir = join(root, repo.replace("/", "__"));
    for (const sub of ["diffs", "contracts", "packets"]) mkdirSync(join(this.dir, sub), { recursive: true });
  }
  path(...parts: string[]) {
    return join(this.dir, ...parts);
  }
  has(...parts: string[]) {
    return existsSync(this.path(...parts));
  }
  read(...parts: string[]) {
    return readFileSync(this.path(...parts), "utf8");
  }
  write(content: string, ...parts: string[]) {
    writeFileSync(this.path(...parts), content);
  }
  readJson<T>(...parts: string[]): T {
    return JSON.parse(this.read(...parts)) as T;
  }
  writeJson(value: unknown, ...parts: string[]) {
    this.write(`${JSON.stringify(value, null, 2)}\n`, ...parts);
  }
}
