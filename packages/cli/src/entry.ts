import { join } from "node:path";
import { main } from "./cli.ts";
import { DOTENV_ALLOWED, loadDotEnv } from "./entry-env.ts";
import { defaultCtx } from "./context.ts";

// Under `pnpm vouch`, scripts run from the workspace root; INIT_CWD is where the user actually was.
const cwd = process.env.INIT_CWD ?? process.cwd();
const ignored = loadDotEnv(join(cwd, ".env"));
if (ignored.length) {
  // stderr, so `vouch mcp` (stdout = protocol) stays clean.
  process.stderr.write(`vouch: ignored ${ignored.join(", ")} from .env (only ${DOTENV_ALLOWED.join(", ")} are read from a .env; set others in your shell)\n`);
}

process.exitCode = await main(process.argv.slice(2), (llm) => ({ ...defaultCtx(llm), cwd }));
