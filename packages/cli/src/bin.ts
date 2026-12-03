#!/usr/bin/env -S npx tsx
import { main } from "./cli.ts";
import { defaultCtx } from "./context.ts";

// Under `pnpm vouch`, scripts run from the workspace root; INIT_CWD is where the user actually was.
process.exitCode = await main(process.argv.slice(2), (llm) => ({
  ...defaultCtx(llm),
  cwd: process.env.INIT_CWD ?? process.cwd(),
}));
