// Bundle the vouch CLI into one dependency-free file: packages/cli/dist/vouch.mjs
import { build } from "esbuild";
import { chmodSync, readFileSync } from "node:fs";

const out = "packages/cli/dist/vouch.mjs";
const { version } = JSON.parse(readFileSync("packages/cli/package.json", "utf8"));

await build({
  entryPoints: ["packages/cli/src/entry.ts"],
  outfile: out,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: false,
  legalComments: "none",
  define: { "process.env.VOUCH_CLI_VERSION": JSON.stringify(version) },
  // Some bundled CommonJS dependencies call require(); give ESM a require.
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __vouchCreateRequire } from 'node:module';\nconst require = __vouchCreateRequire(import.meta.url);" },
});
chmodSync(out, 0o755);
console.log(`built ${out} (v${version})`);
