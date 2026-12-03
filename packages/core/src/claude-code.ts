import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { z } from "zod";
import { DEFAULT_MODEL, LlmError, type LlmOptions, type StructuredResult } from "./llm.ts";

/** The part of `claude -p --output-format json` output Vouch reads. */
interface PrintResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  modelUsage?: Record<string, { outputTokens?: number }>;
}

/** Claude Code makes small side calls (e.g. on Haiku); the model that did the work wrote the most. */
function mainModel(modelUsage: PrintResult["modelUsage"], fallback: string): string {
  const entries = Object.entries(modelUsage ?? {});
  if (!entries.length) return fallback;
  return entries.sort((a, b) => (b[1]?.outputTokens ?? 0) - (a[1]?.outputTokens ?? 0))[0]![0];
}

/**
 * Structured output sometimes arrives with newlines double-escaped ("a\\nb") inside strings.
 * Unescape only strings that contain no real newline and at least two literal "\n" sequences,
 * so genuine backslashes (regexes, code) in ordinary text are left alone.
 */
export function fixEscapedNewlines<T>(value: T): T {
  if (typeof value === "string") {
    const literal = value.split("\\n").length - 1;
    return (!value.includes("\n") && literal >= 2 ? value.replace(/\\n/g, "\n").replace(/\\"/g, '"') : value) as T;
  }
  if (Array.isArray(value)) return value.map(fixEscapedNewlines) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fixEscapedNewlines(v)])) as T;
  }
  return value;
}

/** Claude Code's --effort accepts low, medium and high. */
const EFFORT = { low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" } as const;

/**
 * Build the `claude` arguments for one structured call: no tools, no MCP servers, no
 * settings or slash commands from the machine, no saved session, and Vouch's own system
 * prompt in place of Claude Code's. The user message goes in on stdin (diffs can be large).
 */
export function claudeCodeArgs(schema: z.ZodType, system: string, opts: LlmOptions): string[] {
  // The CLI's validator doesn't load the draft-2020-12 meta-schema that zod names in "$schema"; the schema itself is plain.
  const { $schema: _metaSchema, ...jsonSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
  return [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(jsonSchema),
    "--system-prompt", system,
    "--model", opts.model ?? DEFAULT_MODEL,
    "--effort", EFFORT[opts.effort ?? "high"],
    "--tools", "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
  ];
}

/**
 * Environment for the CLI. API keys are removed: if present, Claude Code would bill
 * API credits instead of using the subscription login, which defeats this backend.
 */
export function claudeCodeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out.ANTHROPIC_API_KEY;
  delete out.ANTHROPIC_AUTH_TOKEN;
  return out;
}

function run(bin: string, args: string[], input: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Run outside any project so its CLAUDE.md and settings don't leak into the prompt.
    const child = spawn(bin, args, { cwd: tmpdir(), env: claudeCodeEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(
        (e as NodeJS.ErrnoException).code === "ENOENT"
          ? new LlmError(`Could not run "${bin}". Install Claude Code and run 'claude' once to log in, or set VOUCH_CLAUDE_BIN.`)
          : e,
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

/** One structured call through the local Claude Code CLI, on the user's own Claude plan. */
export async function claudeCodeCall<S extends z.ZodType>(
  schema: S,
  params: { system: string; user: string },
  opts: LlmOptions,
): Promise<StructuredResult<z.infer<S>>> {
  // Claude Code refuses to nest (it can crash the running sessions), and Vouch won't override that guard.
  if (process.env.CLAUDECODE) {
    throw new LlmError(
      "The claude-code backend can't run inside a Claude Code session. Run vouch from your own terminal, or use --backend api.",
    );
  }
  const bin = opts.claudeBin ?? process.env.VOUCH_CLAUDE_BIN ?? "claude";
  const { code, stdout, stderr } = await run(bin, claudeCodeArgs(schema, params.system, opts), params.user, 15 * 60_000);

  let out: PrintResult;
  try {
    out = JSON.parse(stdout) as PrintResult;
  } catch {
    const why = (stderr || stdout).trim().split("\n").slice(-3).join(" ") || `exit code ${code}`;
    throw new LlmError(`claude -p did not return JSON: ${why}`);
  }
  if (out.is_error || (out.subtype && out.subtype !== "success")) {
    const kind = out.subtype && out.subtype !== "success" ? out.subtype : "error";
    throw new LlmError(`claude -p failed (${kind}): ${(out.result ?? stderr).trim().slice(0, 300)}`);
  }
  if (out.structured_output === undefined) {
    throw new LlmError("claude -p finished without structured output matching the schema.");
  }
  const parsed = schema.safeParse(fixEscapedNewlines(out.structured_output));
  if (!parsed.success) throw new LlmError(`claude -p output did not match the schema: ${parsed.error.message.slice(0, 300)}`);

  const u = out.usage ?? {};
  return {
    data: parsed.data as z.infer<S>,
    model: mainModel(out.modelUsage, opts.model ?? DEFAULT_MODEL),
    usage: {
      inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      outputTokens: u.output_tokens ?? 0,
    },
    backend: "claude-code",
  };
}
