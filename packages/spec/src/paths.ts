const TEST_PATH =
  /(^|\/)(__tests__|tests?|spec|specs|e2e|integration)(\/|$)|[._-](test|spec)\.[^/]+$|_test\.(go|py|rs|exs?)$|^test_[^/]+\.py$|\/test_[^/]+\.py$/i;

/** Paths that hold tests, fixtures, examples, snapshots or docs rather than shipped code. */
const SUPPORT_PATH =
  /(^|\/)(__mocks__|__fixtures__|__snapshots__|fixtures?|examples?|docs?|\.changeset)(\/|$)|\.(md|mdx|snap)$|(^|\/)(CHANGELOG|README)[^/]*$/i;

export function isTestFile(path: string): boolean {
  return TEST_PATH.test(path);
}

/**
 * Tests and the material around them (fixtures, examples, snapshots, docs).
 * A contract can't predict every test or fixture location, so these files are
 * reported when they fall outside scope but never raise the verdict on their own.
 */
export function isSupportFile(path: string): boolean {
  return isTestFile(path) || SUPPORT_PATH.test(path);
}
