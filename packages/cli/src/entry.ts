import { join } from "node:path";
import { main } from "./cli.ts";
import { loadDotEnv } from "./entry-env.ts";
import { defaultCtx } from "./context.ts";

// Under `pnpm vouch`, scripts run from the workspace root; INIT_CWD is where the user actually was.
const cwd = process.env.INIT_CWD ?? process.cwd();
loadDotEnv(join(cwd, ".env"));

process.exitCode = await main(process.argv.slice(2), (llm) => ({ ...defaultCtx(llm), cwd }));
