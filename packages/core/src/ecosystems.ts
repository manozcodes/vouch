import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * An ecosystem pack: the language- and toolchain-specific knowledge Vouch's deterministic
 * checks need, as data. Built-in packs cover common stacks; a team adds its own as YAML in
 * .vouch/packs/*.yml (same fields). Anything no pack knows is still handled by the model.
 * Regexes are strings so user packs can be plain YAML.
 */
export const EcosystemPack = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string(),
  /** Source file extensions, without the dot. */
  extensions: z.array(z.string()).default([]),
  /** Globs for test source files. */
  tests: z.array(z.string()).default([]),
  /** Package/build manifests, lockfiles and build or CI config (globs). */
  manifests: z.array(z.string()).default([]),
  lockfiles: z.array(z.string()).default([]),
  build: z.array(z.string()).default([]),
  /** Manifest keys whose change alters how the package is loaded or resolved. */
  loadFields: z.array(z.string()).default([]),
  /** Regexes matching import lines; every capture group holds bound names (comma lists allowed). */
  imports: z.array(z.string()).default([]),
  /** Regexes for declarations at any indentation; group 1 is the name. */
  declarations: z.array(z.string()).default([]),
  /** Regexes for top-level declarations (column 0); group 1 is the name. */
  topLevel: z.array(z.string()).default([]),
  /** Regexes for lines that declare public API (export / pub / public / capitalised Go names). */
  exported: z.array(z.string()).default([]),
  /** Globs for public entry points (index.ts, lib.rs, __init__.py…). */
  entryPoints: z.array(z.string()).default([]),
  /** Dependency name in a manifest → framework label, for the repo profile. */
  frameworks: z.record(z.string(), z.string()).default({}),
});
export type EcosystemPack = z.infer<typeof EcosystemPack>;
type PackInput = z.input<typeof EcosystemPack>;

const ID = "[A-Za-z_$][\\w$]*";

/** Built-in packs. Kept deliberately small and readable: patterns, not parsers. */
export const BUILTIN_PACKS: PackInput[] = [
  {
    id: "javascript",
    name: "JavaScript / TypeScript",
    extensions: ["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts", "vue", "svelte"],
    tests: ["**/*.{test,spec}.*", "**/__tests__/**", "**/e2e/**/*.{js,ts,jsx,tsx}"],
    manifests: ["**/package.json"],
    lockfiles: ["**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock", "**/bun.lock", "**/bun.lockb"],
    build: ["**/tsconfig*.json", "**/{vite,vitest,rollup,webpack,esbuild,babel,jest,eslint,next,nuxt,svelte,astro}.config.*", "**/.babelrc"],
    loadFields: ["type", "main", "module", "exports", "imports", "bin", "engines", "peerDependencies", "types", "typings", "files", "sideEffects"],
    imports: [
      `^import\\s+(?:type\\s+)?(?:\\{([^}]*)\\}|(${ID}))(?:\\s*,\\s*\\{([^}]*)\\})?\\s+from\\b`,
      `^(?:const|let|var)\\s+(?:\\{([^}]*)\\}|(${ID}))\\s*=\\s*require\\(`,
    ],
    declarations: [
      `\\bfunction\\s*\\*?\\s*(${ID})`,
      `\\b(?:const|let|var)\\s+(${ID})\\s*[:=]`,
      `\\b(?:class|interface|type|enum)\\s+(${ID})`,
      `^\\s*(?:public|private|protected|static|async|\\s)*(${ID})\\s*\\([^)]*\\)\\s*(?::[^{]*)?\\{\\s*$`,
    ],
    topLevel: [`^(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|class|const|let|var|interface|type|enum)\\s+(${ID})`],
    exported: ["^\\s*export\\b"],
    entryPoints: ["**/index.{js,ts,mjs,cjs,mts,cts,jsx,tsx}"],
    frameworks: {
      react: "React", next: "Next.js", vue: "Vue", nuxt: "Nuxt", svelte: "Svelte", "@sveltejs/kit": "SvelteKit", "@angular/core": "Angular",
      express: "Express", fastify: "Fastify", "@nestjs/core": "NestJS", hono: "Hono", "react-native": "React Native", electron: "Electron",
      vitest: "Vitest", jest: "Jest", mocha: "Mocha", playwright: "Playwright", "@playwright/test": "Playwright", cypress: "Cypress",
      prisma: "Prisma", "drizzle-orm": "Drizzle", typeorm: "TypeORM", graphql: "GraphQL", "@trpc/server": "tRPC", tailwindcss: "Tailwind",
    },
  },
  {
    id: "python",
    name: "Python",
    extensions: ["py", "pyi"],
    tests: ["**/test_*.py", "**/*_test.py", "**/tests/**/*.py", "**/conftest.py"],
    manifests: ["**/pyproject.toml", "**/setup.py", "**/setup.cfg", "**/requirements*.txt", "**/Pipfile"],
    lockfiles: ["**/poetry.lock", "**/uv.lock", "**/Pipfile.lock", "**/pdm.lock"],
    build: ["**/tox.ini", "**/noxfile.py", "**/pytest.ini", "**/.python-version"],
    loadFields: ["requires-python", "scripts", "entry-points", "packages", "package-dir", "dependencies"],
    imports: [`^from\\s+[\\w.]+\\s+import\\s+\\(?([\\w\\s,]+)\\)?`, `^import\\s+([\\w.,\\s]+)`],
    declarations: [`^\\s*(?:async\\s+)?def\\s+(${ID})`, `^\\s*class\\s+(${ID})`],
    topLevel: [`^(?:async\\s+)?def\\s+(${ID})`, `^class\\s+(${ID})`, `^([A-Z_][A-Z0-9_]*)\\s*=`],
    exported: ["^(?:async\\s+)?def\\s+[A-Za-z]", "^class\\s+[A-Za-z]"],
    entryPoints: ["**/__init__.py"],
    frameworks: { django: "Django", flask: "Flask", fastapi: "FastAPI", pytest: "pytest", sqlalchemy: "SQLAlchemy", pydantic: "Pydantic", celery: "Celery", pandas: "pandas", torch: "PyTorch", tensorflow: "TensorFlow" },
  },
  {
    id: "go",
    name: "Go",
    extensions: ["go"],
    tests: ["**/*_test.go"],
    manifests: ["**/go.mod", "**/go.work"],
    lockfiles: ["**/go.sum"],
    loadFields: ["module", "go", "toolchain", "replace"],
    imports: [`^import\\s+(?:(\\w+)\\s+)?"[^"]*"`],
    declarations: [`^func\\s+(?:\\([^)]*\\)\\s*)?(${ID})`, `^\\s*(?:type|var|const)\\s+(${ID})`],
    topLevel: [`^func\\s+(${ID})`, `^type\\s+(${ID})`, `^(?:var|const)\\s+(${ID})`],
    exported: ["^(?:func|type|var|const)\\s+(?:\\([^)]*\\)\\s*)?[A-Z]"],
    frameworks: { "github.com/gin-gonic/gin": "Gin", "github.com/labstack/echo": "Echo", "github.com/gofiber/fiber": "Fiber", "google.golang.org/grpc": "gRPC", "gorm.io/gorm": "GORM", "github.com/stretchr/testify": "testify" },
  },
  {
    id: "rust",
    name: "Rust",
    extensions: ["rs"],
    tests: ["**/tests/**/*.rs", "**/*_test.rs", "**/benches/**/*.rs"],
    manifests: ["**/Cargo.toml"],
    lockfiles: ["**/Cargo.lock"],
    build: ["**/build.rs", "**/rust-toolchain*"],
    loadFields: ["edition", "features", "crate-type", "rust-version", "default"],
    imports: [`^use\\s+[\\w:]+::\\{?([\\w\\s,]+)\\}?;`],
    declarations: [`\\bfn\\s+(${ID})`, `\\b(?:struct|enum|trait|type|const|static|mod)\\s+(${ID})`],
    topLevel: [`^(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\\s+(${ID})`],
    exported: ["^\\s*pub\\b"],
    entryPoints: ["**/lib.rs", "**/mod.rs"],
    frameworks: { tokio: "Tokio", axum: "Axum", "actix-web": "Actix Web", serde: "Serde", diesel: "Diesel", sqlx: "SQLx", rocket: "Rocket" },
  },
  {
    id: "java",
    name: "Java",
    extensions: ["java"],
    tests: ["**/src/test/**", "**/*Test.java", "**/*Tests.java", "**/*IT.java"],
    manifests: ["**/pom.xml", "**/build.gradle", "**/settings.gradle"],
    lockfiles: ["**/gradle.lockfile"],
    build: ["**/gradle/wrapper/gradle-wrapper.properties", "**/mvnw", "**/.mvn/**"],
    loadFields: ["<packaging>", "<java.version>", "<maven.compiler", "sourceCompatibility", "targetCompatibility", "mainClass"],
    imports: [`^import\\s+(?:static\\s+)?[\\w.]*\\.(\\w+);`],
    declarations: [`\\b(?:class|interface|enum|record)\\s+(${ID})`, `^\\s+(?:public|private|protected)[\\w<>\\[\\],\\s]*\\s(${ID})\\s*\\(`],
    topLevel: [`^(?:public\\s+)?(?:final\\s+|abstract\\s+)?(?:class|interface|enum|record)\\s+(${ID})`],
    exported: ["^\\s*public\\b"],
    frameworks: { "spring-boot": "Spring Boot", "spring-core": "Spring", junit: "JUnit", "junit-jupiter": "JUnit 5", hibernate: "Hibernate", quarkus: "Quarkus", micronaut: "Micronaut", mockito: "Mockito" },
  },
  {
    id: "kotlin",
    name: "Kotlin",
    extensions: ["kt", "kts"],
    tests: ["**/src/test/**", "**/src/androidTest/**", "**/*Test.kt"],
    manifests: ["**/build.gradle.kts", "**/settings.gradle.kts"],
    lockfiles: ["**/gradle.lockfile"],
    loadFields: ["jvmTarget", "minSdk", "targetSdk", "compileSdk", "applicationId"],
    imports: [`^import\\s+[\\w.]*\\.(\\w+)(?:\\s+as\\s+(\\w+))?`],
    declarations: [`\\bfun\\s+(?:<[^>]*>\\s*)?(?:[\\w.]+\\.)?(${ID})`, `\\b(?:class|object|interface)\\s+(${ID})`],
    topLevel: [`^(?:public\\s+|internal\\s+|private\\s+)?(?:data\\s+|sealed\\s+|enum\\s+|abstract\\s+|open\\s+)?(?:class|object|interface|fun|val|var)\\s+(${ID})`],
    exported: ["^(?!\\s*(?:private|internal)\\b)\\s*(?:public\\s+)?(?:data\\s+|sealed\\s+|open\\s+)?(?:class|object|interface|fun)\\b"],
    frameworks: { ktor: "Ktor", "kotlinx-coroutines": "Coroutines", "androidx.compose": "Jetpack Compose", "spring-boot": "Spring Boot" },
  },
  {
    id: "dotnet",
    name: "C# / .NET",
    extensions: ["cs", "fs", "vb"],
    tests: ["**/*Tests.cs", "**/*Test.cs", "**/*.Tests/**", "**/*.Test/**", "**/*.UnitTests/**", "**/*.IntegrationTests/**"],
    manifests: ["**/*.csproj", "**/*.fsproj", "**/*.sln", "**/Directory.Build.props", "**/Directory.Packages.props", "**/global.json", "**/nuget.config"],
    lockfiles: ["**/packages.lock.json"],
    loadFields: ["TargetFramework", "TargetFrameworks", "OutputType", "Nullable", "LangVersion", "RootNamespace", "AssemblyName"],
    imports: [`^using\\s+(?:static\\s+)?(?:(\\w+)\\s*=\\s*)?[\\w.]+;`],
    declarations: [`\\b(?:class|interface|record|struct|enum)\\s+(${ID})`, `^\\s+(?:public|private|protected|internal)[\\w<>\\[\\],?\\s]*\\s(${ID})\\s*\\(`],
    topLevel: [`^(?:public\\s+|internal\\s+)?(?:static\\s+|sealed\\s+|abstract\\s+|partial\\s+)*(?:class|interface|record|struct|enum)\\s+(${ID})`],
    exported: ["^\\s*public\\b"],
    frameworks: { "Microsoft.AspNetCore": "ASP.NET Core", "Microsoft.EntityFrameworkCore": "Entity Framework", xunit: "xUnit", NUnit: "NUnit", MSTest: "MSTest", "Microsoft.Maui": ".NET MAUI", Blazor: "Blazor" },
  },
  {
    id: "ruby",
    name: "Ruby",
    extensions: ["rb", "rake", "erb"],
    tests: ["**/spec/**/*_spec.rb", "**/test/**/*_test.rb", "**/spec/**", "**/test/**"],
    manifests: ["**/Gemfile", "**/*.gemspec"],
    lockfiles: ["**/Gemfile.lock"],
    build: ["**/Rakefile", "**/.ruby-version", "**/config/*.yml"],
    loadFields: ["ruby ", "required_ruby_version", "gem "],
    imports: [`^require(?:_relative)?\\s+['"]([^'"]+)['"]`],
    declarations: [`^\\s*def\\s+(?:self\\.)?(${ID}[?!=]?)`, `^\\s*(?:class|module)\\s+(${ID})`],
    topLevel: [`^(?:class|module)\\s+(${ID})`, `^def\\s+(${ID})`],
    frameworks: { rails: "Ruby on Rails", sinatra: "Sinatra", rspec: "RSpec", minitest: "Minitest", sidekiq: "Sidekiq", hanami: "Hanami" },
  },
  {
    id: "php",
    name: "PHP",
    extensions: ["php"],
    tests: ["**/tests/**/*Test.php", "**/*Test.php", "**/tests/**"],
    manifests: ["**/composer.json"],
    lockfiles: ["**/composer.lock"],
    build: ["**/phpunit.xml*", "**/phpstan.neon*"],
    loadFields: ["autoload", "autoload-dev", "require", "php", "type"],
    imports: [`^use\\s+[\\w\\\\]+\\\\(\\w+)(?:\\s+as\\s+(\\w+))?;`],
    declarations: [`\\bfunction\\s+(${ID})`, `\\b(?:class|interface|trait|enum)\\s+(${ID})`],
    topLevel: [`^(?:final\\s+|abstract\\s+)?(?:class|interface|trait|enum|function)\\s+(${ID})`],
    exported: ["^\\s*public\\b", "^(?:final\\s+|abstract\\s+)?(?:class|interface|trait|enum)\\b"],
    frameworks: { "laravel/framework": "Laravel", "symfony/framework-bundle": "Symfony", "phpunit/phpunit": "PHPUnit", "pestphp/pest": "Pest", "slim/slim": "Slim" },
  },
  {
    id: "swift",
    name: "Swift",
    extensions: ["swift", "m", "mm"],
    tests: ["**/Tests/**", "**/*Tests.swift", "**/*UITests/**"],
    manifests: ["**/Package.swift", "**/Podfile", "**/project.pbxproj", "**/project.yml"],
    lockfiles: ["**/Package.resolved", "**/Podfile.lock"],
    build: ["**/*.xcconfig", "**/Info.plist", "**/*.entitlements"],
    loadFields: ["platforms", "swift-tools-version", "IPHONEOS_DEPLOYMENT_TARGET", "MACOSX_DEPLOYMENT_TARGET", "SWIFT_VERSION"],
    imports: [`^import\\s+(?:struct\\s+|class\\s+|enum\\s+|protocol\\s+)?(\\w+)`],
    declarations: [`\\bfunc\\s+(${ID})`, `\\b(?:class|struct|enum|protocol|actor|extension)\\s+(${ID})`],
    topLevel: [`^(?:public\\s+|internal\\s+|private\\s+|fileprivate\\s+|open\\s+|final\\s+)*(?:class|struct|enum|protocol|actor|func|let|var)\\s+(${ID})`],
    exported: ["^\\s*(?:public|open)\\b"],
    frameworks: { SwiftUI: "SwiftUI", UIKit: "UIKit", Vapor: "Vapor", Alamofire: "Alamofire", "swift-composable-architecture": "TCA" },
  },
  {
    id: "dart",
    name: "Dart / Flutter",
    extensions: ["dart"],
    tests: ["**/test/**", "**/*_test.dart", "**/integration_test/**"],
    manifests: ["**/pubspec.yaml"],
    lockfiles: ["**/pubspec.lock"],
    build: ["**/analysis_options.yaml"],
    loadFields: ["environment", "sdk", "flutter"],
    imports: [`^import\\s+'[^']+'(?:\\s+as\\s+(\\w+))?`],
    declarations: [`\\b(?:class|mixin|enum|extension)\\s+(${ID})`, `^\\s*(?:[\\w<>?]+\\s+)?(${ID})\\s*\\([^)]*\\)\\s*(?:async\\s*)?\\{`],
    topLevel: [`^(?:abstract\\s+|sealed\\s+|final\\s+)?(?:class|mixin|enum|extension)\\s+(${ID})`],
    frameworks: { flutter: "Flutter", bloc: "Bloc", riverpod: "Riverpod", provider: "Provider", dio: "Dio" },
  },
  {
    id: "elixir",
    name: "Elixir",
    extensions: ["ex", "exs", "heex"],
    tests: ["**/test/**/*_test.exs", "**/test/**"],
    manifests: ["**/mix.exs"],
    lockfiles: ["**/mix.lock"],
    build: ["**/config/*.exs"],
    loadFields: ["elixir:", "app:", "deps"],
    imports: [],
    declarations: [`^\\s*defp?\\s+(${ID}[?!]?)`, `^\\s*defmodule\\s+([\\w.]+)`],
    topLevel: [`^defmodule\\s+([\\w.]+)`],
    exported: ["^\\s*def\\s"],
    frameworks: { phoenix: "Phoenix", ecto: "Ecto", oban: "Oban", absinthe: "Absinthe" },
  },
  {
    id: "infra",
    name: "Infrastructure (Terraform, containers, CI)",
    extensions: ["tf", "hcl", "tfvars"],
    tests: ["**/*.tftest.hcl", "**/test/**/*.tf"],
    manifests: ["**/Dockerfile", "**/Containerfile", "**/docker-compose*.y*ml", "**/compose*.y*ml", "**/Chart.yaml", "**/kustomization.y*ml"],
    lockfiles: ["**/.terraform.lock.hcl"],
    build: ["**/.github/workflows/**", "**/.gitlab-ci.yml", "**/Jenkinsfile", "**/.circleci/**", "**/azure-pipelines.yml", "**/Makefile", "**/justfile"],
    loadFields: ["FROM", "ENTRYPOINT", "CMD", "required_version", "required_providers", "backend", "image:"],
    imports: [],
    declarations: [`^\\s*(?:resource|data|module|variable|output)\\s+"([^"]+)"`],
    topLevel: [`^(?:resource|data|module|variable|output)\\s+"([^"]+)"(?:\\s+"([^"]+)")?`],
    frameworks: { "hashicorp/aws": "AWS (Terraform)", "hashicorp/google": "GCP (Terraform)", "hashicorp/azurerm": "Azure (Terraform)", "hashicorp/kubernetes": "Kubernetes (Terraform)" },
  },
];

interface Compiled {
  pack: EcosystemPack;
  ext: Set<string>;
  tests: (p: string) => boolean;
  manifests: (p: string) => boolean;
  lockfiles: (p: string) => boolean;
  build: (p: string) => boolean;
  loadFields: RegExp | null;
  imports: RegExp[];
  declarations: RegExp[];
  topLevel: RegExp[];
  exported: RegExp[];
  entryPoints: (p: string) => boolean;
}

const never = () => false;
const matcher = (globs: string[]) => (globs.length ? picomatch(globs, { dot: true }) : never);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Patterns that can take exponential time on some inputs: a repeated group whose body is itself
 * quantified with no alternatives, like (a+)+, (\w*)* or (?:x+)*. A repeated choice of distinct
 * words, like (?:static\s+|sealed\s+)*, can't backtrack that way and is fine.
 */
const CATASTROPHIC = /\((?:\?:)?(?:[^()|\\]|\\.)*[+*](?:[^()|\\]|\\.)*\)[+*{]/;
/** Lines longer than this aren't matched (minified code, data blobs): it bounds the work per line. */
const MAX_LINE = 2000;

function compile(pack: EcosystemPack): Compiled {
  const re = (src: string) => {
    if (src.length > 300) throw new Error(`Pack "${pack.id}": regex longer than 300 characters`);
    if (CATASTROPHIC.test(src)) throw new Error(`Pack "${pack.id}": regex ${JSON.stringify(src)} nests quantifiers like (a+)+, which can hang on some inputs; simplify it`);
    try {
      return new RegExp(src);
    } catch (e) {
      throw new Error(`Pack "${pack.id}": invalid regex ${JSON.stringify(src)} (${(e as Error).message})`);
    }
  };
  return {
    pack,
    ext: new Set(pack.extensions.map((e) => e.toLowerCase().replace(/^\./, ""))),
    tests: matcher(pack.tests),
    manifests: matcher(pack.manifests),
    lockfiles: matcher(pack.lockfiles),
    build: matcher(pack.build),
    loadFields: pack.loadFields.length ? new RegExp(pack.loadFields.map(escape).join("|")) : null,
    imports: pack.imports.map(re),
    declarations: pack.declarations.map(re),
    topLevel: pack.topLevel.map(re),
    exported: pack.exported.map(re),
    entryPoints: matcher(pack.entryPoints),
  };
}

const extOf = (p: string) => p.split("/").pop()!.split(".").pop()!.toLowerCase();
/** Every capture group may hold a comma list of names (`{ A, B as C }`); keep the bound names. */
function namesFrom(m: RegExpExecArray): string[] {
  return m
    .slice(1)
    .flatMap((g) => (g ?? "").split(","))
    .map((part) => part.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, "").trim())
    .filter((n) => /^[A-Za-z_$][\w$.]*$/.test(n));
}

/**
 * The set of packs in force: built-ins plus a repository's own. Every rule is chosen per file
 * (by extension or path), so a polyglot repository gets the right rules for each file.
 */
export class Ecosystems {
  private readonly compiled: Compiled[];
  constructor(packs: PackInput[] = BUILTIN_PACKS) {
    // A user pack with a built-in's id replaces it, so teams can override defaults.
    const byId = new Map<string, EcosystemPack>();
    for (const p of packs) byId.set(p.id, EcosystemPack.parse(p));
    this.compiled = [...byId.values()].map(compile);
  }

  get packs(): EcosystemPack[] {
    return this.compiled.map((c) => c.pack);
  }

  private forFile(path: string): Compiled | undefined {
    const ext = extOf(path);
    return this.compiled.find((c) => c.ext.has(ext));
  }

  /** The pack whose language a source file is written in. */
  packFor(path: string): EcosystemPack | undefined {
    return this.forFile(path)?.pack;
  }

  isCode(path: string): boolean {
    return this.forFile(path) !== undefined;
  }

  /** A test source file in its own language (so fixtures and snapshots don't count). */
  isTestSource(path: string): boolean {
    if (/(^|\/)(fixtures?|__fixtures__|__snapshots__|__mocks__|node_modules|vendor)\//i.test(path)) return false;
    const c = this.forFile(path);
    return c !== undefined && c.tests(path);
  }

  /** Packs whose manifest globs match this file (package.json → JavaScript, go.mod → Go). */
  packsForManifest(path: string): EcosystemPack[] {
    return this.compiled.filter((c) => c.manifests(path)).map((c) => c.pack);
  }

  kindOf(path: string): "manifest" | "lockfile" | "build" | null {
    for (const c of this.compiled) {
      if (c.manifests(path)) return "manifest";
      if (c.lockfiles(path)) return "lockfile";
      if (c.build(path)) return "build";
    }
    return null;
  }

  /** Load-affecting keys a changed manifest line touches (e.g. "type" in package.json). */
  loadFieldsIn(path: string, line: string): string[] {
    const out: string[] = [];
    for (const c of this.compiled) {
      if (!c.loadFields || !c.manifests(path)) continue;
      for (const raw of c.pack.loadFields) {
        const f = raw.trim();
        // Keys only, never values ("type": "module" changes `type`, not `module").
        const hit = f.startsWith("<")
          ? line.includes(f)
          : /\.json$/.test(path)
            ? new RegExp(`"${escape(f)}"\\s*:`).test(line)
            : /\.(csproj|fsproj|vbproj|props|targets|xml)$/.test(path)
              ? line.includes(`<${f}>`) || line.includes(`<${f} `)
              : new RegExp(`^\\s*${escape(f)}(\\s*[=:]|\\s|$)`).test(line);
        if (hit && !out.includes(f)) out.push(f);
      }
    }
    return out;
  }

  importNames(path: string, line: string): string[] {
    if (line.length > MAX_LINE) return [];
    const c = this.forFile(path);
    if (!c) return [];
    for (const re of c.imports) {
      const m = re.exec(line);
      if (m) return namesFrom(m);
    }
    return [];
  }

  declared(path: string, line: string): string | undefined {
    if (line.length > MAX_LINE) return undefined;
    const c = this.forFile(path);
    for (const re of c?.declarations ?? []) {
      const name = re.exec(line)?.[1];
      if (name) return name;
    }
    return undefined;
  }

  /** Does this line declare public API in its language (export, pub, public, capitalised Go name…)? */
  isExported(path: string, line: string): boolean {
    if (line.length > MAX_LINE) return false;
    return (this.forFile(path)?.exported ?? []).some((re) => re.test(line));
  }

  isEntryPoint(path: string): boolean {
    const c = this.forFile(path);
    return c !== undefined && c.entryPoints(path);
  }

  topDeclared(path: string, line: string): string | undefined {
    if (line.length > MAX_LINE) return undefined;
    const c = this.forFile(path);
    for (const re of c?.topLevel ?? []) {
      const m = re.exec(line);
      if (m) return m.slice(1).filter(Boolean).join(".");
    }
    return undefined;
  }
}

export const DEFAULT_ECOSYSTEMS = new Ecosystems();

/** Built-ins plus the repository's own packs from `.vouch/packs/*.yml` on disk. */
export function loadEcosystems(repoRoot: string): Ecosystems {
  const dir = join(repoRoot, ".vouch", "packs");
  if (!existsSync(dir)) return DEFAULT_ECOSYSTEMS;
  return loadEcosystemsFrom(
    readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .sort()
      .map((f) => ({ name: f, text: readFileSync(join(dir, f), "utf8") })),
  );
}

/**
 * Built-ins plus packs given as file contents, e.g. read from the target branch with git, so a
 * pull request can't change the rules its own diff is analysed with.
 */
export function loadEcosystemsFrom(files: { name: string; text: string }[]): Ecosystems {
  if (!files.length) return DEFAULT_ECOSYSTEMS;
  const user = files.map((f) => {
    try {
      return EcosystemPack.parse(parseYaml(f.text));
    } catch (e) {
      throw new Error(`.vouch/packs/${f.name}: ${(e as Error).message}`);
    }
  });
  return new Ecosystems([...BUILTIN_PACKS, ...user]);
}
