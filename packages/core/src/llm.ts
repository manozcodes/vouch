import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import { claudeCodeCall } from "./claude-code.ts";

export const DEFAULT_MODEL = process.env.VOUCH_MODEL ?? "claude-opus-5-5";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Where model calls go.
 * - api: the Anthropic API (ANTHROPIC_API_KEY or an `ant auth login` profile), billed as API credits.
 * - claude-code: the local `claude` CLI in print mode, which uses your own Claude Pro/Max login.
 *   For your own local runs only: products may not offer claude.ai login to their users.
 */
export type Backend = "api" | "claude-code";

export interface LlmOptions {
  backend?: Backend;
  client?: Anthropic;
  model?: string;
  effort?: Effort;
  /** claude-code backend: the CLI to run (default VOUCH_CLAUDE_BIN or "claude"). */
  claudeBin?: string;
}

export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmError";
  }
}

export interface StructuredResult<T> {
  data: T;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
  backend: Backend;
}

/**
 * Turn the API failures new users hit into the next step to take. Anything unrecognised is
 * passed through unchanged.
 */
export function friendlyApiError(e: unknown, model: string): Error {
  const status = (e as { status?: number }).status;
  const msg = e instanceof Error ? e.message : String(e);
  const check = "Run `vouch doctor` to check your setup.";
  if (status === 401 || /authentication|api[-_ ]?key|x-api-key|auth token/i.test(msg)) {
    return new LlmError(
      `No working Anthropic credentials. Set ANTHROPIC_API_KEY (console.anthropic.com → API keys), run \`ant auth login\`, or use your Claude plan with --backend claude-code. ${check}`,
    );
  }
  if (/credit balance is too low/i.test(msg)) {
    return new LlmError(`Your Anthropic API credit balance is too low. Add credits at console.anthropic.com → Billing, or use your Claude plan with --backend claude-code.`);
  }
  if (status === 429) return new LlmError("Rate limited by the Anthropic API. Wait a minute and retry, or lower --concurrency.");
  if (status === 404 || /not_found_error|model.*not (found|available)/i.test(msg)) {
    return new LlmError(`Model "${model}" isn't available to your account. Pass --model with one you can use, or set VOUCH_MODEL.`);
  }
  if (status === 529 || status === 503) return new LlmError("The Anthropic API is overloaded right now. Retry in a minute.");
  return e instanceof Error ? e : new Error(msg);
}

export function resolveBackend(opts: LlmOptions = {}): Backend {
  const b = opts.backend ?? (process.env.VOUCH_BACKEND as Backend | undefined) ?? "api";
  if (b !== "api" && b !== "claude-code") throw new LlmError(`Unknown backend "${b}" (expected api or claude-code)`);
  return b;
}

/**
 * One structured-output call. On the API backend, server-side refusal fallback is on
 * ("default" routing), so a safety decline on the primary model is retried on a fallback
 * model inside the same request instead of failing the verification run.
 */
export async function structuredCall<S extends z.ZodType>(
  schema: S,
  params: { system: string; user: string },
  opts: LlmOptions = {},
): Promise<StructuredResult<z.infer<S>>> {
  if (resolveBackend(opts) === "claude-code") return claudeCodeCall(schema, params, opts);

  let response;
  try {
    const client = opts.client ?? new Anthropic();
    response = await client.beta.messages.parse({
      model: opts.model ?? DEFAULT_MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: opts.effort ?? "high", format: zodOutputFormat(schema) },
      system: params.system,
      messages: [{ role: "user", content: params.user }],
    });
  } catch (e) {
    throw friendlyApiError(e, opts.model ?? DEFAULT_MODEL);
  }

  if (response.stop_reason === "refusal") {
    throw new LlmError(`Model declined the request (${response.stop_details?.category ?? "unspecified"}).`);
  }
  if (response.stop_reason === "max_tokens") {
    throw new LlmError("Model output hit max_tokens before completing the structured result.");
  }
  if (response.parsed_output == null) {
    throw new LlmError("Model returned output that did not match the expected schema.");
  }
  return {
    data: response.parsed_output as z.infer<S>,
    model: response.model,
    usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
    backend: "api",
  };
}
