import { DEFAULT_ECOSYSTEMS, type Ecosystems } from "./ecosystems.ts";

/**
 * What a repository is built with, detected from its files (no model call): languages,
 * frameworks named in manifests, where tests live, and how CI runs. Written to
 * .vouch/profile.md so every prompt starts from the repository's real stack, and so the
 * team can read and correct what Vouch believes.
 */
export interface RepoProfile {
  languages: { id: string; name: string; files: number; share: number }[];
  frameworks: string[];
  manifests: string[];
  testLocations: string[];
  /** File naming styles of test files, most common first (e.g. "*.test.ts (120)"). */
  testNaming: string[];
  ci: string[];
}

/** "order.test.ts" → "*.test.ts", "order_test.go" → "*_test.go", "OrderTest.java" → "*Test.java", "test_x.py" → "test_*.py". */
export function testNamingStyle(file: string): string | undefined {
  const m =
    /^[^.]+(\.(?:test|spec|e2e)\.[\w.]+)$/.exec(file) ??
    /^[^_]+(?:_[^_]+)*?(_(?:test|spec)\.\w+)$/.exec(file) ??
    /^[A-Za-z0-9]+?((?:Tests?|IT|Spec)\.\w+)$/.exec(file);
  if (m) return `*${m[1]}`;
  if (/^test_.+\.py$/.test(file)) return "test_*.py";
  return undefined;
}

const CI = [
  [/^\.github\/workflows\//, "GitHub Actions"],
  [/^\.gitlab-ci\.yml$/, "GitLab CI"],
  [/^\.circleci\//, "CircleCI"],
  [/(^|\/)Jenkinsfile$/, "Jenkins"],
  [/^azure-pipelines\.yml$/, "Azure Pipelines"],
  [/^bitbucket-pipelines\.yml$/, "Bitbucket Pipelines"],
  [/^\.buildkite\//, "Buildkite"],
] as const;

const IGNORED = /(^|\/)(node_modules|vendor|dist|build|target|\.venv|venv|Pods|\.git)\//;

/** Detect the stack from tracked file paths, reading manifests with `read` to find frameworks. */
export function detectProfile(files: string[], read: (path: string) => string, eco: Ecosystems = DEFAULT_ECOSYSTEMS): RepoProfile {
  const live = files.filter((f) => !IGNORED.test(f));
  const counts = new Map<string, number>();
  for (const f of live) {
    const p = eco.packFor(f);
    if (p) counts.set(p.id, (counts.get(p.id) ?? 0) + 1);
  }
  const code = [...counts.values()].reduce((a, b) => a + b, 0) || 1;
  const languages = [...counts]
    .map(([id, n]) => ({ id, name: eco.packs.find((p) => p.id === id)!.name, files: n, share: n / code }))
    .filter((l) => l.files >= 3 || l.share >= 0.05)
    .sort((a, b) => b.files - a.files);

  const manifests = live.filter((f) => eco.kindOf(f) === "manifest").slice(0, 40);
  const frameworks = new Set<string>();
  for (const m of manifests.slice(0, 25)) {
    let text = "";
    try {
      text = read(m);
    } catch {
      continue;
    }
    // Only the frameworks of the ecosystem that owns this manifest: "provider" in go.mod isn't Flutter's Provider.
    for (const pack of eco.packsForManifest(m)) {
      for (const [dep, label] of Object.entries(pack.frameworks)) {
        const d = dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = /\.json$/.test(m)
          ? new RegExp(`"${d}(?:/[^"]*)?"\\s*:`) // a dependency key ("next": "15.0.0"), not a word in a description
          : new RegExp(`(^|["'\\s/=(])${d}(["'\\s/:@=<>~^,)]|$)`, "m");
        if (re.test(text)) frameworks.add(label);
      }
    }
  }

  const testDirs = new Map<string, number>();
  const naming = new Map<string, number>();
  for (const f of live) {
    if (!eco.isTestSource(f)) continue;
    const parts = f.split("/");
    // A folder named like a test folder but followed by src/ is a package (e.g. packages/spec/src), not a test folder.
    const i = parts.findIndex((s, k) => /^(__tests__|tests?|spec|specs|e2e|Tests|androidTest|integration_test)$/.test(s) && parts[k + 1] !== "src" && k < parts.length - 1);
    const key = i >= 0 ? `${parts.slice(0, i + 1).join("/")}/` : `${parts.slice(0, Math.min(2, parts.length - 1)).join("/") || "."}/… (next to source)`;
    testDirs.set(key, (testDirs.get(key) ?? 0) + 1);
    const style = testNamingStyle(parts.at(-1)!);
    if (style) naming.set(style, (naming.get(style) ?? 0) + 1);
  }
  const top = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => `${k} (${c})`);
  const testLocations = top(testDirs, 8);
  const testNaming = top(naming, 4);
  const ci = [...new Set(CI.filter(([re]) => live.some((f) => re.test(f))).map(([, name]) => name))];
  return { languages, frameworks: [...frameworks].sort(), manifests, testLocations, testNaming, ci };
}

/** The generated part of .vouch/profile.md. Deterministic, so re-running only changes it when the repo changed. */
export function renderProfile(p: RepoProfile): string {
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return [
    "# Repository profile",
    "",
    "Detected by `vouch learn` from the repository's files; regenerated on each run. Vouch reads this before drafting contracts, verifying changes and writing tests. Correct the stack in `.vouch/packs/` (custom ecosystem packs), and record team conventions in `learned.md`.",
    "",
    `**Languages:** ${p.languages.length ? p.languages.map((l) => `${l.name} (${l.files} files, ${pct(l.share)})`).join(", ") : "none detected"}`,
    "",
    `**Frameworks and tools:** ${p.frameworks.length ? p.frameworks.join(", ") : "none detected"}`,
    "",
    `**Tests live in:** ${p.testLocations.length ? p.testLocations.join(", ") : "no test files detected"}`,
    "",
    `**Test files are named:** ${p.testNaming.length ? p.testNaming.join(", ") : "—"}`,
    "",
    `**CI:** ${p.ci.length ? p.ci.join(", ") : "none detected"}`,
    "",
    `**Manifests:** ${p.manifests.length ? p.manifests.slice(0, 12).map((m) => `\`${m}\``).join(", ") + (p.manifests.length > 12 ? ` and ${p.manifests.length - 12} more` : "") : "none"}`,
    "",
  ].join("\n");
}
