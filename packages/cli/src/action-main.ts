import { readActionEnv, runAction } from "./action.ts";
import { defaultCtx } from "./context.ts";

// Entry point for action.yml. Never interactive: no one can answer questions in CI.
process.exitCode = await runAction(readActionEnv(), (llm) => ({ ...defaultCtx(llm), ask: null }));
