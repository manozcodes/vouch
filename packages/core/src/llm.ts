import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";

export const DEFAULT_MODEL = process.env.VOUCH_MODEL ?? "claude-opus-5-5";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface LlmOptions {
  client?: Anthropic;
  model?: string;
  effort?: Effort;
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
}

/**
 * One structured-output call. Server-side refusal fallback is on ("default"
 * routing), so a safety decline on the primary model is retried on a fallback
 * model inside the same request instead of failing the verification run.
 */
export async function structuredCall<S extends z.ZodType>(
  schema: S,
  params: { system: string; user: string },
  opts: LlmOptions = {},
): Promise<StructuredResult<z.infer<S>>> {
  const client = opts.client ?? new Anthropic();
  const response = await client.beta.messages.parse({
    model: opts.model ?? DEFAULT_MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: opts.effort ?? "high", format: zodOutputFormat(schema) },
    system: params.system,
    messages: [{ role: "user", content: params.user }],
  });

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
  };
}
