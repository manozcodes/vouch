import { createInterface } from "node:readline/promises";
import type { LlmOptions } from "@vouchdev/core";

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
            const answer = (await rl.question(`${question}\n  [${fallback}] › `)).trim();
            return answer || fallback;
          } finally {
            rl.close();
          }
        }
      : null,
  };
}

/** Opus 5.5 list price, USD per million tokens. Shown so users see what a run cost. */
export function costLine(usage: { inputTokens: number; outputTokens: number }, model: string): string {
  const usd = (usage.inputTokens * 4 + usage.outputTokens * 20) / 1e6;
  const price = model.startsWith("claude-opus-5") ? ` · ~$${usd.toFixed(3)}` : "";
  return `${usage.inputTokens.toLocaleString()} in / ${usage.outputTokens.toLocaleString()} out tokens (${model})${price}`;
}
