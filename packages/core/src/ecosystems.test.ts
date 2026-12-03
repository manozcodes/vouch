import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTestFile } from "@vouchdev/spec";
import { describe, expect, it } from "vitest";
import { DEFAULT_ECOSYSTEMS as eco, duplicateAdditions, Ecosystems, GitReader, impactSignals, loadEcosystems } from "./index.ts";

describe("test files across ecosystems", () => {
  const tests = [
    "src/test/java/com/acme/OrderServiceTest.java",
    "app/src/main/java/com/acme/OrderServiceIT.java",
    "Acme.Orders.Tests/OrderServiceTests.cs",
    "spec/models/order_spec.rb",
    "test/order_test.exs",
    "Tests/AcmeTests/OrderTests.swift",
    "test/widget_test.dart",
    "pkg/order/order_test.go",
    "tests/test_orders.py",
    "src/order.test.ts",
    "app/src/androidTest/java/OrderFlow.kt",
    "modules/vpc/main.tftest.hcl",
  ];
  const notTests = ["src/main/java/com/acme/Latest.java", "src/Contest.cs", "lib/attestation.rb", "src/order.ts", "main.tf"];

  it("are recognised by the spec's path rule", () => {
    for (const p of tests) expect(isTestFile(p), p).toBe(true);
    for (const p of notTests) expect(isTestFile(p), p).toBe(false);
  });

  it("are test sources in their own language's pack", () => {
    for (const p of tests) expect(eco.isTestSource(p), p).toBe(true);
    expect(eco.isTestSource("test/fixtures/sample.test.ts")).toBe(false); // fixtures aren't test sources
    expect(eco.packFor("Acme.Orders.Tests/OrderServiceTests.cs")?.id).toBe("dotnet");
    expect(eco.packFor("lib/order.ex")?.id).toBe("elixir");
  });
});

describe("imports and declarations per language", () => {
  const cases: [string, string, string[]][] = [
    ["a.ts", "import { A, B as C } from './x';", ["A", "C"]],
    ["a.py", "from orders.models import Order, Refund", ["Order", "Refund"]],
    ["A.java", "import com.acme.orders.Order;", ["Order"]],
    ["A.kt", "import com.acme.orders.Order as O", ["Order", "O"]],
    ["a.rs", "use crate::orders::{Order, Refund};", ["Order", "Refund"]],
    ["A.php", "use App\\Models\\Order as O;", ["Order", "O"]],
    ["a.swift", "import SwiftUI", ["SwiftUI"]],
  ];
  it("bind the right names", () => {
    for (const [file, line, names] of cases) expect(eco.importNames(file, line), file).toEqual(names);
    expect(eco.importNames("a.ts", "  import { A } from './x';")).toEqual([]); // indented: text in a string, not an import
  });

  it("find top-level declarations and public API", () => {
    expect(eco.topDeclared("a.go", "func RefundAll(o Order) error {")).toBe("RefundAll");
    expect(eco.topDeclared("a.rs", "pub async fn refund_all() {")).toBe("refund_all");
    expect(eco.topDeclared("A.java", "public final class OrderService {")).toBe("OrderService");
    expect(eco.topDeclared("main.tf", 'resource "aws_s3_bucket" "logs" {')).toBe("aws_s3_bucket.logs");
    expect(eco.isExported("a.go", "func RefundAll() {")).toBe(true);
    expect(eco.isExported("a.go", "func refundAll() {")).toBe(false);
    expect(eco.isExported("a.rs", "pub fn x() {}")).toBe(true);
    expect(eco.isExported("A.cs", "    public void Refund() {")).toBe(true);
  });
});

describe("load-affecting manifest changes per ecosystem", () => {
  it("match keys, never values", () => {
    expect(eco.loadFieldsIn("package.json", '  "type": "module",')).toEqual(["type"]);
    expect(eco.loadFieldsIn("Cargo.toml", 'edition = "2024"')).toEqual(["edition"]);
    expect(eco.loadFieldsIn("go.mod", "go 1.23")).toEqual(["go"]);
    expect(eco.loadFieldsIn("Api/Api.csproj", "    <TargetFramework>net9.0</TargetFramework>")).toEqual(["TargetFramework"]);
    expect(eco.loadFieldsIn("Dockerfile", "FROM node:22-alpine")).toEqual(["FROM"]);
    expect(eco.loadFieldsIn("package.json", '  "description": "a type of thing",')).toEqual([]);
  });

  it("produce signals for non-JS stacks", () => {
    const d = (path: string, body: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;
    expect(
      impactSignals(
        d("Api/Api.csproj", "-    <TargetFramework>net8.0</TargetFramework>\n+    <TargetFramework>net9.0</TargetFramework>") +
          d("pkg/orders/orders.go", "-func RefundAll(o Order) error {\n+func refundAll(o Order) error {") +
          d("infra/main.tf", '+resource "aws_iam_role" "deploy" {'),
      ),
    ).toEqual([
      "Api/Api.csproj: changes how the package is loaded, built or resolved (TargetFramework), which affects every consumer",
      "pkg/orders/orders.go: removes public RefundAll",
    ]);
  });
});

describe("user packs", () => {
  it("load from .vouch/packs, add languages, and can override a built-in", () => {
    const root = mkdtempSync(join(tmpdir(), "vouch-packs-"));
    mkdirSync(join(root, ".vouch/packs"), { recursive: true });
    writeFileSync(
      join(root, ".vouch/packs/zig.yml"),
      ["id: zig", "name: Zig", "extensions: [zig]", 'tests: ["**/*_test.zig"]', 'manifests: ["**/build.zig.zon"]', "topLevel:", '  - "^pub fn (\\\\w+)"'].join("\n"),
    );
    writeFileSync(join(root, ".vouch/packs/python.yml"), ["id: python", "name: Python (ours)", "extensions: [py]", 'tests: ["**/checks/**"]'].join("\n"));
    const mine = loadEcosystems(root);
    expect(mine.packFor("src/main.zig")?.name).toBe("Zig");
    expect(mine.isTestSource("src/math_test.zig")).toBe(true);
    expect(mine.topDeclared("src/main.zig", "pub fn add(a: i32) i32 {")).toBe("add");
    expect(mine.isTestSource("checks/orders.py")).toBe(true); // overridden
    expect(mine.isTestSource("tests/test_orders.py")).toBe(false);
  });

  it("refuse patterns that could hang CI (loophole 10)", () => {
    expect(() => new Ecosystems([{ id: "slow", name: "Slow", imports: ["^(a+)+$"] }])).toThrow(/nests quantifiers/);
    expect(() => new Ecosystems([{ id: "slow", name: "Slow", topLevel: ["^(\\w*)*x"] }])).toThrow(/nests quantifiers/);
    expect(() => new Ecosystems([{ id: "long", name: "Long", imports: ["a".repeat(301)] }])).toThrow(/longer than 300/);
    expect(eco.importNames("a.ts", `import { A } from '${"x".repeat(5000)}';`)).toEqual([]); // very long lines are skipped
  });

  it("report a bad regex with the pack's name", () => {
    expect(() => new Ecosystems([{ id: "bad", name: "Bad", imports: ["(unclosed"] }])).toThrow(/Pack "bad": invalid regex/);
  });
});

describe("merge duplicates beyond JS", () => {
  it("catch a Python import another change already landed", () => {
    const root = mkdtempSync(join(tmpdir(), "vouch-dup-py-"));
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
    const git = (...a: string[]) => execFileSync("git", a, { cwd: root, env, encoding: "utf8" }).trim();
    writeFileSync(join(root, "views.py"), "from orders.models import Order\n");
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    writeFileSync(join(root, "views.py"), "from orders.models import Order\nfrom orders.refunds import Refund\n");
    git("commit", "-qam", "other PR");
    const diff = "diff --git a/views.py b/views.py\n--- a/views.py\n+++ b/views.py\n@@ -1 +1,2 @@\n from orders.models import Order\n+from orders.refunds import Refund\n";
    expect(duplicateAdditions(new GitReader(["-C", root]), git("rev-parse", "HEAD"), diff)[0]).toContain("imports Refund");
  });
});
