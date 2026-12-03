# Contributing to Vouch

Thanks for helping. This covers getting a working checkout, how the code is laid out, and the few rules that keep Vouch trustworthy.

## Setup

```bash
git clone https://github.com/manozcodes/vouch.git
cd vouch
nvm use                 # Node 22 from .nvmrc (20+ works)
corepack enable         # pnpm version pinned in package.json
pnpm install
pnpm check              # typecheck + tests + build; the same as CI
```

`pnpm check` needs no API key: the tests use a stand-in model. To try your changes as a user would, run `pnpm vouch <command>` (TypeScript source, no build), or `pnpm run setup` once so the global `vouch` points at your checkout (re-run `pnpm build` after changes).

## Layout

| Path | What lives there |
|---|---|
| `packages/spec` | The open contract and packet format: zod schemas, contract parsing, scope check, verdict policy. Keep it small and dependency-light. |
| `packages/core` | The engine: model calls (`llm.ts`, `claude-code.ts`), drafting, interview, verification, impact analysis, ecosystem packs, repo profile, learning, rendering. |
| `packages/cli` | The `vouch` command and the GitHub Action logic (`action.ts`). Thin wrappers over core. |
| `packages/backtest` | Research harness that runs Vouch on real open-source PRs. |
| `action.yml` | The GitHub Action definition. |
| `scripts/build-cli.mjs` | Bundles the CLI into `packages/cli/dist/vouch.mjs`. |
| `.vouch/` | Vouch dogfooding itself: contracts for its own features. |

## Rules of the road

- **No model calls in tests.** Use the fake-client pattern in `packages/cli/src/cli.test.ts` (`fakeModel(...)`) or a fake `claude` binary (`core/src/claude-code.test.ts`). CI has no secrets.
- **Deterministic where it can be.** The verdict policy, scope check, `vouch refine`, impact signals and packs are rules, not prompts. A rule that can be checked without a model should be.
- **Packets and contracts stay backwards compatible.** New fields are optional; old files must keep parsing.
- **Language knowledge goes in ecosystem packs** (`core/src/ecosystems.ts`), not in `if (file.endsWith(".ts"))` checks. Add a test in `ecosystems.test.ts` with a real-looking line from that language.
- **Measure before claiming.** If a change is meant to make the verifier better, say how you checked it (a backtest, or the before/after on real PRs). Backtests are in the README.
- **Errors say what to do next.** A user who hits an error should know the fix without reading the code; `vouch doctor` should catch it first if it's a setup problem.

## Using Vouch on Vouch

Changes to Vouch are a good place to use Vouch:

```bash
pnpm vouch new --title "what you're changing"   # writes .vouch/intents/<id>.md
# ...make the change...
pnpm vouch verify                              # Proof Packet for your branch
```

Commit the contract with the change. The verifier has caught real bugs in Vouch this way.

## Model access while developing

- Tests: none needed.
- Trying `vouch new` / `vouch verify` for real: an API key, `ant auth login`, or your Claude plan with `--backend claude-code` (run from a normal terminal, not inside Claude Code). `vouch doctor` tells you which you have.
- Backtests run dozens of model calls. Use `--backend claude-code` to use your plan's limits instead of API credits, and try `--limit 2` first.

## Pull requests

1. Branch from `main`, keep the change focused, and add tests for new behaviour.
2. `pnpm check` passes locally (CI runs the same on Node 20 and 22).
3. In the PR description, say what changed, why, and how you verified it. Include the Proof Packet if you used Vouch.

## Adding an ecosystem pack

Built-in packs live in `BUILTIN_PACKS` in `packages/core/src/ecosystems.ts`. A pack is data: file extensions, test globs, manifests and lockfiles, load-affecting manifest keys, and regexes for imports, declarations, top-level declarations and public API. Start from the closest existing pack, add tests with real lines from the language, and check that it doesn't change results on other stacks (`pnpm test`). A team can also add a pack to its own repository without changing Vouch: see "Any language, framework or stack" in the README.
