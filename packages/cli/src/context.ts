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
  /** Show that a slow step is running; returns a function that ends the indicator. Optional. */
  progress?: (label: string) => () => void;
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
    progress: process.stderr.isTTY ? ttyProgress : (label) => (process.stderr.write(`${label}…\n`), () => {}),
  };
}

/** "Drafting the contract… 12s", updated in place on a terminal; cleared when done. */
function ttyProgress(label: string): () => void {
  const start = Date.now();
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  const draw = () => process.stderr.write(`\r${frames[i++ % frames.length]} ${label}… ${Math.round((Date.now() - start) / 1000)}s `);
  draw();
  const timer = setInterval(draw, 250);
  return () => {
    clearInterval(timer);
    process.stderr.write(`\r✓ ${label} (${Math.round((Date.now() - start) / 1000)}s)\x1b[K\n`);
  };
}

/** Run `work` under the context's progress indicator, or a plain log line if it has none. */
export async function withProgress<T>(ctx: Ctx, label: string, work: () => Promise<T>): Promise<T> {
  const done = ctx.progress ? ctx.progress(label) : (ctx.log(`${label}…`), () => {});
  try {
    return await work();
  } finally {
    done();
  }
}

/** One line of what a run used. API runs show an approximate price at Opus 5.5 list rates (USD per million tokens). */
/** Approximate API cost in USD, or undefined when it isn't billed as API credits or the price isn't known. */
export function estimateUsd(usage: { inputTokens: number; outputTokens: number }, model: string, backend: Backend = "api"): number | undefined {
  if (backend === "claude-code" || !model.startsWith("claude-opus-5")) return undefined;
  return (usage.inputTokens * 4 + usage.outputTokens * 20) / 1e6;
}

export function costLine(usage: { inputTokens: number; outputTokens: number }, model: string, backend: Backend = "api"): string {
  const tokens = `${usage.inputTokens.toLocaleString()} in / ${usage.outputTokens.toLocaleString()} out tokens (${model})`;
  if (backend === "claude-code") return `${tokens} · on your Claude plan via Claude Code, no API credits`;
  const usd = estimateUsd(usage, model, backend);
  return `${tokens}${usd !== undefined ? ` · ~$${usd.toFixed(3)}` : ""}`;
}
