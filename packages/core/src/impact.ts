import { isSupportFile, isTestFile } from "@vouchdev/spec";
import type { GitReader } from "./git.ts";

/**
 * Blast radius computed from the repository, not guessed by the model.
 * In the backtest, reverted PRs were mostly rolled back for side effects (packaging,
 * defaults, widely used behaviour), so these facts feed the verifier's risk call.
 */
export interface Impact {
  /** Changed or removed declarations, and how many other files reference them. */
  symbols: { name: string; file: string; dependents: number; sample: string[] }[];
  /** Plain-language signals of side-effect risk. */
  signals: string[];
}

const CODE = /\.(c|m)?[jt]sx?$|\.(py|go|rs|java|kt|rb|swift|php|cs|scala)$/;
const GENERIC = new Set(["default", "index", "main", "test", "tests", "init", "self", "this", "props", "data", "value", "options", "config", "result", "error", "true", "false", "null", "undefined", "async", "await", "return", "export", "import", "const", "function"]);

const DECLARATIONS = [
  /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)/,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[:=]/,
  /\b(?:class|interface|type|enum|struct|trait)\s+([A-Za-z_$][\w$]*)/,
  /\bdef\s+([A-Za-z_]\w*)/,
  /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  /\bfn\s+([A-Za-z_]\w*)/,
  /^\s*(?:public|private|protected|static|async|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]*)?\{\s*$/,
];

function declared(line: string): string | undefined {
  for (const re of DECLARATIONS) {
    const name = re.exec(line)?.[1];
    if (name && name.length >= 4 && !GENERIC.has(name.toLowerCase())) return name;
  }
  return undefined;
}

interface FileDiff {
  file: string;
  added: string[];
  removed: string[];
  /** Enclosing-scope text from hunk headers (`@@ -1 +1 @@ function foo()`). */
  scopes: string[];
}

export function parseDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let cur: FileDiff | undefined;
  for (const line of diff.split("\n")) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) {
      cur = { file: head[2]!, added: [], removed: [], scopes: [] };
      files.push(cur);
      continue;
    }
    if (!cur || line.startsWith("+++") || line.startsWith("---")) continue;
    const hunk = /^@@ [^@]+ @@ ?(.*)$/.exec(line);
    if (hunk) {
      if (hunk[1]) cur.scopes.push(hunk[1]);
    } else if (line.startsWith("+")) cur.added.push(line.slice(1));
    else if (line.startsWith("-")) cur.removed.push(line.slice(1));
  }
  return files;
}

/** Declarations the change edits, removes, or sits inside, per shipped-code file. */
export function changedSymbols(diff: string): { name: string; file: string; removed: boolean }[] {
  const out = new Map<string, { name: string; file: string; removed: boolean }>();
  for (const f of parseDiff(diff)) {
    if (!CODE.test(f.file) || isSupportFile(f.file)) continue;
    const added = new Set(f.added.map(declared).filter(Boolean));
    for (const line of [...f.removed, ...f.scopes, ...f.added]) {
      const name = declared(line);
      if (!name || out.has(name)) continue;
      const removed = f.removed.some((l) => declared(l) === name) && !added.has(name);
      out.set(name, { name, file: f.file, removed });
    }
  }
  return [...out.values()];
}

const MANIFEST = /(^|\/)(package\.json|pyproject\.toml|setup\.(py|cfg)|Cargo\.toml|go\.mod|[^/]+\.gemspec|composer\.json|pom\.xml|build\.gradle(\.kts)?)$/;
const LOCKFILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock)$/;
const BUILD = /(^|\/)(tsconfig[^/]*\.json|(vite|vitest|rollup|webpack|esbuild|babel|jest|eslint)\.config\.[^/]+|\.babelrc|Dockerfile|docker-compose[^/]*\.ya?ml|Makefile)$|(^|\/)\.github\/workflows\//;
const LOAD_FIELDS = /"(type|main|module|exports|imports|bin|engines|peerDependencies|types|typings|files|sideEffects)"\s*:/;
const SENSITIVE_PATH = /(^|\/)(auth|security|payments?|billing|migrations?|crypto)(\/|[._-])/i;

const LITERAL_ASSIGN = /\b([A-Za-z_$][\w$]*)\s*[:=]\s*(true|false|null|-?\d[\d_.]*|"[^"]*"|'[^']*')\s*[,;]?\s*$/;

/** Named values whose literal changed between a removed and an added line (`timeout: 30` → `timeout: 60`). */
export function changedLiterals(removed: string[], added: string[]): { name: string; from: string; to: string }[] {
  const before = new Map<string, string>();
  for (const l of removed) {
    const m = LITERAL_ASSIGN.exec(l);
    if (m) before.set(m[1]!, m[2]!);
  }
  const out: { name: string; from: string; to: string }[] = [];
  for (const l of added) {
    const m = LITERAL_ASSIGN.exec(l);
    if (!m) continue;
    const from = before.get(m[1]!);
    if (from !== undefined && from !== m[2]) out.push({ name: m[1]!, from, to: m[2]! });
  }
  return out;
}

/** Deterministic side-effect signals from the diff alone. */
export function impactSignals(diff: string): string[] {
  const signals: string[] = [];
  for (const f of parseDiff(diff)) {
    // Manifests and configs inside tests, fixtures and examples don't ship.
    if (isTestFile(f.file) || isSupportFile(f.file)) continue;
    const changed = [...f.added, ...f.removed];
    if (MANIFEST.test(f.file)) {
      const fields = [...new Set(changed.map((l) => LOAD_FIELDS.exec(l)?.[1]).filter(Boolean))];
      signals.push(
        fields.length
          ? `${f.file}: changes how the package is loaded or resolved (${fields.join(", ")}), which affects every consumer`
          : `${f.file}: package manifest changed (dependencies or metadata)`,
      );
    } else if (LOCKFILE.test(f.file)) {
      signals.push(`${f.file}: dependency versions changed`);
    } else if (BUILD.test(f.file)) {
      signals.push(`${f.file}: build, test or CI configuration changed`);
    }
    if (SENSITIVE_PATH.test(f.file)) signals.push(`${f.file}: touches a sensitive area (auth, payments, security, migrations)`);
    if (CODE.test(f.file)) {
      const removedExports = f.removed.filter((l) => /^\s*export\b/.test(l)).map(declared).filter(Boolean) as string[];
      const keptExports = new Set(f.added.filter((l) => /^\s*export\b/.test(l)).map(declared));
      const gone = removedExports.filter((n) => !keptExports.has(n));
      if (gone.length) signals.push(`${f.file}: removes exported ${gone.join(", ")}`);
      for (const c of changedLiterals(f.removed, f.added)) {
        signals.push(`${f.file}: changes ${c.name} from ${c.from} to ${c.to}`);
      }
      if (/(^|\/)index\.[cm]?[jt]sx?$/.test(f.file) && changed.some((l) => /^\s*export\b/.test(l))) {
        signals.push(`${f.file}: changes the public entry point's exports`);
      }
    }
  }
  return [...new Set(signals)];
}

// Column 0 only: module imports are never indented, while indented "import" lines are usually code
// inside strings (e.g. fixtures in a schematics test), which must not count.
const IMPORT_LINE = /^import\s+(?:type\s+)?(?:\{([^}]*)\}|([A-Za-z_$][\w$]*))(?:\s*,\s*\{([^}]*)\})?\s+from\b/;
const TOP_DECLARATION = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;

/** Local names an import line binds: `import { A, B as C } from` → A, C. */
function importedNames(line: string): string[] {
  const m = IMPORT_LINE.exec(line);
  if (!m) return [];
  const names = [m[2], ...[m[1], m[3]].flatMap((group) => (group ?? "").split(",").map((part) => part.trim().split(/\s+as\s+/).pop()))];
  return names.map((n) => n?.replace(/^type\s+/, "").trim()).filter((n): n is string => !!n && /^[A-Za-z_$][\w$]*$/.test(n));
}

/**
 * Names the change adds that the target branch's tip already imports or declares in the same file.
 * Each PR can be fine on its own and still break the build once both land: another PR merged into
 * the target after this branch started added the same import or declaration (a semantic merge
 * conflict git doesn't report). `targetSha` is the target branch's current tip.
 */
export function duplicateAdditions(git: GitReader, targetSha: string, diff: string): string[] {
  const out: string[] = [];
  for (const f of parseDiff(diff)) {
    if (!/\.(c|m)?[jt]sx?$/.test(f.file)) continue;
    let target: string;
    try {
      target = git.show(targetSha, f.file);
    } catch {
      continue; // new file on this branch, or deleted on the target
    }
    const targetLines = target.split("\n");
    const removed = new Set(f.removed.flatMap((l) => [...importedNames(l), TOP_DECLARATION.exec(l)?.[1]].filter(Boolean)));
    const targetImports = new Set(targetLines.flatMap(importedNames));
    const targetDecls = new Set(targetLines.map((l) => TOP_DECLARATION.exec(l)?.[1]).filter(Boolean));
    const dupes = new Set<string>();
    for (const line of f.added) {
      for (const n of importedNames(line)) if (targetImports.has(n) && !removed.has(n)) dupes.add(`imports ${n}`);
      const d = TOP_DECLARATION.exec(line)?.[1];
      if (d && targetDecls.has(d) && !removed.has(d)) dupes.add(`declares ${d}`);
    }
    if (dupes.size) {
      out.push(`${f.file}: this change ${[...dupes].join(", ")}, which the target branch already has in this file (another change landed it); merging would duplicate it and likely break the build`);
    }
  }
  return out;
}

/**
 * Blast radius at `sha` (the base, before the change): for each changed declaration, the other
 * shipped-code files that reference it by name. Cheap word-match greps, no model calls.
 * With `targetSha` (the target branch's current tip, when it has moved past `sha`), also flags
 * additions that duplicate what has landed on the target since.
 */
export function analyzeImpact(git: GitReader, sha: string, diff: string, maxSymbols = 12, targetSha?: string): Impact {
  const touched = new Set(parseDiff(diff).map((f) => f.file));
  const symbols = changedSymbols(diff)
    .slice(0, maxSymbols)
    .map((s) => {
      const files = git
        .runAllow1("grep", "-l", "-w", "-F", "-e", s.name, sha)
        .split("\n")
        .map((l) => l.slice(sha.length + 1))
        .filter((p) => p && !touched.has(p) && CODE.test(p) && !isSupportFile(p));
      return { name: s.name, file: s.file, dependents: files.length, sample: files.slice(0, 5), removed: s.removed };
    })
    .sort((a, b) => b.dependents - a.dependents);
  const signals = impactSignals(diff);
  // Duplicates against the base (the change re-adds what's there) and against the target's tip
  // (another change landed it meanwhile). On GitHub's PR merge checkout these are the same commit.
  for (const ref of new Set([sha, targetSha ?? sha])) {
    for (const d of duplicateAdditions(git, ref, diff)) if (!signals.includes(d)) signals.push(d);
  }
  for (const s of symbols) if (s.removed && s.dependents) signals.push(`removes ${s.name} (${s.file}), still referenced by ${s.dependents} file(s)`);
  return { symbols: symbols.map(({ removed: _r, ...rest }) => rest), signals };
}

/** The impact section of the verifier prompt. */
export function renderImpactForPrompt(impact: Impact): string {
  const lines = ["## Impact (computed from the repository before the change; facts, not opinions)", ""];
  if (impact.signals.length) lines.push("Signals:", ...impact.signals.map((s) => `- ${s}`), "");
  const used = impact.symbols.filter((s) => s.dependents > 0);
  if (used.length) {
    lines.push(
      "Changed code and the other files that reference it:",
      ...used.map((s) => `- ${s.name} (${s.file}): ${s.dependents} file(s), e.g. ${s.sample.join(", ")}`),
    );
  } else {
    lines.push("No other shipped-code files reference the changed declarations by name.");
  }
  return lines.join("\n");
}
