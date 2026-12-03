// Test locations and names across ecosystems (JS/TS, Python, Go, Rust, Ruby, Elixir, Dart, C/C++,
// Java/Kotlin src/test, .NET *.Tests projects, Swift Tests/, Android androidTest, Terraform tests).
const TEST_PATH =
  /(^|\/)(__tests__|tests?|spec|specs|e2e|integration|androidTest|src\/test)(\/|$)|[._-](test|spec)\.[^/]+$|_(test|spec)\.(go|py|rs|exs?|rb|dart|c|cc|cpp)$|(^|\/)test_[^/]+\.py$|\.(Unit|Integration)?Tests?(\/|$)|\.tftest\.hcl$/i;
// Case-sensitive on purpose: FooTest.java and BarTests.cs are tests; Latest.java is not.
const TEST_CLASS = /[a-z0-9](Tests?|IT|Spec)\.(java|kt|kts|cs|fs|vb|php|swift|scala|groovy|m)$/;

/** Paths that hold tests, fixtures, examples, snapshots or docs rather than shipped code. */
const SUPPORT_PATH =
  /(^|\/)(__mocks__|__fixtures__|__snapshots__|fixtures?|examples?|docs?|\.changeset)(\/|$)|\.(md|mdx|snap)$|(^|\/)(CHANGELOG|README)[^/]*$/i;

export function isTestFile(path: string): boolean {
  return TEST_PATH.test(path) || TEST_CLASS.test(path);
}

/**
 * Tests and the material around them (fixtures, examples, snapshots, docs).
 * A contract can't predict every test or fixture location, so these files are
 * reported when they fall outside scope but never raise the verdict on their own.
 */
export function isSupportFile(path: string): boolean {
  return isTestFile(path) || SUPPORT_PATH.test(path);
}
