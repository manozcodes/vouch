// Test locations and names across ecosystems (JS/TS, Python, Go, Rust, Ruby, Elixir, Dart, C/C++,
// Java/Kotlin src/test, .NET *.Tests projects, Swift Tests/, Android androidTest, Terraform tests).
//
// A test *folder* counts only when it isn't the root of a package (followed by src/, lib/, pkg/…):
// packages/spec/src/contract.ts is shipped code, spec/models/order_spec.rb is a test. Generic
// module names that are often production code ("integration") are not test folders by themselves.
const TEST_DIR = /(^|\/)(__tests__|tests?|specs?|e2e|androidTest)\/(?!(?:src|lib|pkg|internal|app|main)\/)|(^|\/)src\/test\//i;
const TEST_NAME =
  /[._-](test|spec)\.[^/]+$|_(test|spec)\.(go|py|rs|exs?|rb|dart|c|cc|cpp)$|(^|\/)test_[^/]+\.py$|(^|\/)conftest\.py$|\.(Unit|Integration)?Tests?\/|\.tftest\.hcl$/i;
// Case-sensitive on purpose: FooTest.java and BarTests.cs are tests; Latest.java is not.
const TEST_CLASS = /[a-z0-9](Tests?|IT|Spec)\.(java|kt|kts|cs|fs|vb|php|swift|scala|groovy|m)$/;

/**
 * Test data and documentation. Fixtures, mocks and snapshots are test data wherever they live.
 * Example and doc *folders* count only at the top of the repository (examples/, docs/): an
 * `examples/` folder inside src/payments is shipped code and stays inside the scope check.
 */
const SUPPORT_PATH =
  /(^|\/)(__mocks__|__fixtures__|__snapshots__|fixtures?|\.changeset)\/|^(examples?|docs?|documentation)\/|\.(md|mdx|rst|snap)$|(^|\/)(CHANGELOG|README|LICENSE|CONTRIBUTING)[^/]*$/i;

export function isTestFile(path: string): boolean {
  return TEST_DIR.test(path) || TEST_NAME.test(path) || TEST_CLASS.test(path);
}

/**
 * Tests and the material around them (fixtures, snapshots, top-level docs and examples).
 * A contract can't predict every test or fixture location, so these files are
 * reported when they fall outside scope but never raise the verdict on their own.
 */
export function isSupportFile(path: string): boolean {
  return isTestFile(path) || SUPPORT_PATH.test(path);
}
