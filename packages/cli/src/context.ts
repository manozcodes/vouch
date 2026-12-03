import { createInterface } from "node:readline/promises";
import type { Backend, LlmOptions } from "@vouchdev/core";

/** Everything a command touches outside its arguments, so tests can swap it out. */
export interface Ctx {
  cwd: string;
  llm: LlmOptions;
  /** stdout: the command's result (contract, packet). */
  out: (text: string) => void;
  /** stderr: progress, prompts, cost. */
  log: (text: string) => void;
  /** Ask a question; empty input returns `fallback`. Null when no human is present (CI, pipes). */
  ask: ((question: string, fallback: string) => Promise<string>) | null;
}

export function defaultCtx(llm: LlmOptions): Ctx {
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  return {
    cwd: process.cwd(),
    llm,
    out: (t) => process.stdout.write(t.endsWith("\n") ? t : `${t}\n`),
    log: (t) => process.stderr.write(`${t}\n`),
    ask: interactive
      ? async (question, fallback) => {
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          try {
            // Show the suggested answer only when there is one; an empty "[]" reads like a broken prompt.
            const answer = (await rl.question(`${question}\n  ${fallback ? `[${fallback}] ` : ""}› `)).trim();
            return answer || fallback;
          } finally {
            rl.close();
          }
        }
      : null,
  };
}

/** One line of what a run used. API runs show an approximate price at Opus 5.5 list rates (USD per million tokens). */
export function costLine(usage: { inputTokens: number; outputTokens: number }, model: string, backend: Backend = "api"): string {
  const tokens = `${usage.inputTokens.toLocaleString()} in / ${usage.outputTokens.toLocaleString()} out tokens (${model})`;
  if (backend === "claude-code") return `${tokens} · on your Claude plan via Claude Code, no API credits`;
  const usd = (usage.inputTokens * 4 + usage.outputTokens * 20) / 1e6;
  return `${tokens}${model.startsWith("claude-opus-5") ? ` · ~$${usd.toFixed(3)}` : ""}`;
}
