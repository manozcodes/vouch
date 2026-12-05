import { isSupportFile, isTestFile } from "@vouchdev/spec";
import { DEFAULT_ECOSYSTEMS, type Ecosystems } from "./ecosystems.ts";
import type { GitReader } from "./git.ts";

/**
 * Blast radius computed from the repository, not guessed by the model.
 * Language-specific knowledge (what a declaration, import, manifest or public API looks like)
 * comes from ecosystem packs, chosen per file, so the same checks work across stacks.
 */
export interface Impact {
  /** Changed or removed declarations, and how many other files reference them. */
  symbols: { name: string; file: string; dependents: number; sample: string[] }[];
  /** Plain-language signals of side-effect risk. */
  signals: string[];
  /** The same findings as structured data, for the merge policy (see impactFacts). */
  facts?: ImpactFacts;
}

export interface ImpactFacts {
  /** Shipped dependency manifests and lockfiles the change touches. */
  dependencyFiles: string[];
  /** Public declarations the change removes, as "file: name". */
  removedExports: string[];
}

/** Structured findings the merge policy acts on. Same rules as impactSignals. */
export function impactFacts(diff: string, eco: Ecosystems = DEFAULT_ECOSYSTEMS): ImpactFacts {
  const dependencyFiles: string[] = [];
  const removedExports: string[] = [];
  for (const f of parseDiff(diff)) {
    if (isTestFile(f.file) || isSupportFile(f.file)) continue;
    const kind = eco.kindOf(f.file);
    if (kind === "manifest" || kind === "lockfile") dependencyFiles.push(f.file);
    if (eco.isCode(f.file)) {
      const name = (l: string) => eco.declared(f.file, l) ?? eco.topDeclared(f.file, l);
      const kept = new Set(f.added.filter((l) => eco.isExported(f.file, l)).map(name));
      const gone = f.removed.filter((l) => eco.isExported(f.file, l)).map(name).filter((n): n is string => !!n && !kept.has(n));
      for (const n of new Set(gone)) removedExports.push(`${f.file}: ${n}`);
    }
  }
  return { dependencyFiles: [...new Set(dependencyFiles)], removedExports };
}

const GENERIC = new Set([
  "default", "index", "main", "test", "tests", "init", "self", "this", "props", "data", "value", "options", "config",
  "result", "error", "true", "false", "null", "undefined", "async", "await", "return", "export", "import", "const",
  "function", "string", "object", "public", "private", "static", "void", "super", "class", "setup", "build",
]);

function meaningful(name: string | undefined): string | undefined {
  return name && name.length >= 4 && !GENERIC.has(name.toLowerCase()) ? name : undefined;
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
export function changedSymbols(diff: string, eco: Ecosystems = DEFAULT_ECOSYSTEMS): { name: string; file: string; removed: boolean }[] {
  const out = new Map<string, { name: string; file: string; removed: boolean }>();
  for (const f of parseDiff(diff)) {
    if (!eco.isCode(f.file) || isSupportFile(f.file)) continue;
    const decl = (l: string) => meaningful(eco.declared(f.file, l));
    const added = new Set(f.added.map(decl).filter(Boolean));
    for (const line of [...f.removed, ...f.scopes, ...f.added]) {
      const name = decl(line);
      if (!name || out.has(name)) continue;
      const removed = f.removed.some((l) => decl(l) === name) && !added.has(name);
      out.set(name, { name, file: f.file, removed });
    }
  }
  return [...out.values()];
}

const SENSITIVE_PATH = /(^|\/)(auth|security|payments?|billing|migrations?|crypto)(\/|[._-])/i;
const LITERAL_ASSIGN = /\b([A-Za-z_$][\w$]*)\s*[:=]\s*(true|false|null|nil|None|True|False|-?\d[\d_.]*|"[^"]*"|'[^']*')\s*[,;]?\s*$/;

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
export function impactSignals(diff: string, eco: Ecosystems = DEFAULT_ECOSYSTEMS): string[] {
  const signals: string[] = [];
  for (const f of parseDiff(diff)) {
    // Manifests and configs inside tests, fixtures and examples don't ship.
    if (isTestFile(f.file) || isSupportFile(f.file)) continue;
    const changed = [...f.added, ...f.removed];
    const kind = eco.kindOf(f.file);
    if (kind === "manifest") {
      const fields = [...new Set(changed.flatMap((l) => eco.loadFieldsIn(f.file, l)))];
      signals.push(
        fields.length
          ? `${f.file}: changes how the package is loaded, built or resolved (${fields.join(", ")}), which affects every consumer`
          : `${f.file}: package manifest changed (dependencies or metadata)`,
      );
    } else if (kind === "lockfile") {
      signals.push(`${f.file}: dependency versions changed`);
    } else if (kind === "build") {
      signals.push(`${f.file}: build, test, deploy or CI configuration changed`);
    }
    if (SENSITIVE_PATH.test(f.file)) signals.push(`${f.file}: touches a sensitive area (auth, payments, security, migrations)`);
    if (eco.isCode(f.file)) {
      const name = (l: string) => eco.declared(f.file, l) ?? eco.topDeclared(f.file, l);
      const removedPublic = f.removed.filter((l) => eco.isExported(f.file, l)).map(name).filter(Boolean) as string[];
      const keptPublic = new Set(f.added.filter((l) => eco.isExported(f.file, l)).map(name));
      const gone = [...new Set(removedPublic.filter((n) => !keptPublic.has(n)))];
      if (gone.length) signals.push(`${f.file}: removes public ${gone.join(", ")}`);
      for (const c of changedLiterals(f.removed, f.added)) {
        signals.push(`${f.file}: changes ${c.name} from ${c.from} to ${c.to}`);
      }
      if (eco.isEntryPoint(f.file) && changed.some((l) => eco.isExported(f.file, l))) {
        signals.push(`${f.file}: changes the public entry point's API`);
      }
    }
  }
  return [...new Set(signals)];
}

/**
 * Names the change adds that the target branch's tip already imports or declares in the same file.
 * Each PR can be fine on its own and still break the build once both land: another PR merged into
 * the target after this branch started added the same import or declaration (a semantic merge
 * conflict git doesn't report). Import patterns are anchored at column 0 in each pack, so
 * indented "import" text inside string fixtures doesn't count.
 */
export function duplicateAdditions(git: GitReader, targetSha: string, diff: string, eco: Ecosystems = DEFAULT_ECOSYSTEMS): string[] {
  const out: string[] = [];
  for (const f of parseDiff(diff)) {
    if (!eco.isCode(f.file)) continue;
    let target: string;
    try {
      target = git.show(targetSha, f.file);
    } catch {
      continue; // new file on this branch, or deleted on the target
    }
    const imports = (l: string) => eco.importNames(f.file, l);
    const top = (l: string) => eco.topDeclared(f.file, l);
    const targetLines = target.split("\n");
    const removed = new Set(f.removed.flatMap((l) => [...imports(l), top(l)].filter(Boolean)));
    const targetImports = new Set(targetLines.flatMap(imports));
    const targetDecls = new Set(targetLines.map(top).filter(Boolean));
    const dupes = new Set<string>();
    for (const line of f.added) {
      for (const n of imports(line)) if (targetImports.has(n) && !removed.has(n)) dupes.add(`imports ${n}`);
      const d = top(line);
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
export function analyzeImpact(
  git: GitReader,
  sha: string,
  diff: string,
  maxSymbols = 12,
  targetSha?: string,
  eco: Ecosystems = DEFAULT_ECOSYSTEMS,
): Impact {
  const touched = new Set(parseDiff(diff).map((f) => f.file));
  const symbols = changedSymbols(diff, eco)
    .slice(0, maxSymbols)
    .map((s) => {
      const files = git
        .runAllow1("grep", "-l", "-w", "-F", "-e", s.name, sha)
        .split("\n")
        .map((l) => l.slice(sha.length + 1))
        .filter((p) => p && !touched.has(p) && eco.isCode(p) && !isSupportFile(p));
      return { name: s.name, file: s.file, dependents: files.length, sample: files.slice(0, 5), removed: s.removed };
    })
    .sort((a, b) => b.dependents - a.dependents);
  const signals = impactSignals(diff, eco);
  // Duplicates against the base (the change re-adds what's there) and against the target's tip
  // (another change landed it meanwhile). On GitHub's PR merge checkout these are the same commit.
  for (const ref of new Set([sha, targetSha ?? sha])) {
    for (const d of duplicateAdditions(git, ref, diff, eco)) if (!signals.includes(d)) signals.push(d);
  }
  for (const s of symbols) if (s.removed && s.dependents) signals.push(`removes ${s.name} (${s.file}), still referenced by ${s.dependents} file(s)`);
  return { symbols: symbols.map(({ removed: _r, ...rest }) => rest), signals, facts: impactFacts(diff, eco) };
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

/** A changed package manifest as it is after the change, for the verifier. */
export interface ManifestFile {
  path: string;
  content: string;
  truncated: boolean;
}

/**
 * The package manifests a change edits (package.json, pyproject.toml, Cargo.toml…), read whole
 * after the change. A diff shows only a few lines around each edit, so on its own it can't say
 * whether an added line is in dependencies or devDependencies; the whole file can. Lockfiles and
 * build config are left out, and each file and the count are capped to keep the prompt small.
 */
export function changedManifests(
  diff: string,
  read: (path: string) => string | undefined,
  eco: Ecosystems = DEFAULT_ECOSYSTEMS,
  opts: { maxFiles?: number; maxBytes?: number } = {},
): ManifestFile[] {
  const maxFiles = opts.maxFiles ?? 4;
  const maxBytes = opts.maxBytes ?? 8 * 1024;
  const out: ManifestFile[] = [];
  for (const f of parseDiff(diff)) {
    if (out.length >= maxFiles) break;
    if (eco.kindOf(f.file) !== "manifest" || isSupportFile(f.file)) continue;
    const content = read(f.file);
    if (content === undefined) continue; // deleted
    const truncated = Buffer.byteLength(content) > maxBytes;
    out.push({ path: f.file, content: truncated ? content.slice(0, maxBytes) : content, truncated });
  }
  return out;
}

const JSON_SECTION = /^(\s*)"([^"]+)"\s*:\s*[{[]\s*$/;
const TOML_SECTION = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/;
const indent = (l: string) => /^\s*/.exec(l)![0].length;

/**
 * Which section each line a change adds to a package manifest sits in, worked out from the whole
 * file rather than left to the model: "packages/cli/package.json: adds "yaml": "^2.9.1" in
 * devDependencies". A diff hunk rarely shows its section's name, and a model given the whole
 * file still guessed wrong on Vouch's own PR. JSON sections are the nearest enclosing key that
 * opens an object or array; TOML sections are the nearest [header] above.
 */
export function manifestEditFacts(diff: string, manifests: ManifestFile[], max = 12): string[] {
  const out: string[] = [];
  for (const m of manifests) {
    const fd = parseDiff(diff).find((f) => f.file === m.path);
    if (!fd) continue;
    const lines = m.content.split("\n");
    const used = new Set<number>();
    for (const added of fd.added) {
      const text = added.trim();
      if (!text || /^[{}[\],]+$/.test(text)) continue;
      const at = lines.findIndex((l, i) => !used.has(i) && l === added);
      if (at < 0) continue;
      used.add(at);
      let section: string | undefined;
      for (let i = at - 1; i >= 0 && !section; i--) {
        const l = lines[i]!;
        const toml = TOML_SECTION.exec(l);
        if (toml) section = `[${toml[1]}]`;
        const json = JSON_SECTION.exec(l);
        if (json && indent(l) < indent(added)) section = json[2];
      }
      out.push(`${m.path}: adds ${text.replace(/,$/, "")} ${section ? `in ${section}` : "at the top level"}`);
      if (out.length >= max) return out;
    }
  }
  return out;
}
