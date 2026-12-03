import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { claudeCodeArgs, claudeCodeEnv, fixEscapedNewlines, LlmError, structuredCall } from "./index.ts";

/**
 * A stand-in `claude` binary: records its args, stdin and whether an API key reached it,
 * then prints whatever JSON the test put in FAKE_CLAUDE_OUT.
 */
const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({
    args: process.argv.slice(2),
    input,
    cwd: process.cwd(),
    sawApiKey: "ANTHROPIC_API_KEY" in process.env,
  }));
  process.stdout.write(process.env.FAKE_CLAUDE_OUT);
  process.exit(Number(process.env.FAKE_CLAUDE_EXIT || 0));
});
`;

const Schema = z.object({ answer: z.string(), score: z.number() });

let dir: string;
let bin: string;
let log: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vouch-fake-claude-"));
  bin = join(dir, "claude");
  log = join(dir, "log.json");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  process.env.FAKE_CLAUDE_LOG = log;
  process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
  delete process.env.CLAUDECODE; // these tests may themselves run inside Claude Code
});
afterEach(() => {
  process.env = { ...saved };
});

const respond = (out: unknown, exit = 0) => {
  process.env.FAKE_CLAUDE_OUT = typeof out === "string" ? out : JSON.stringify(out);
  process.env.FAKE_CLAUDE_EXIT = String(exit);
};
const call = () =>
  structuredCall(Schema, { system: "You grade things.", user: "the diff ".repeat(5000) }, { backend: "claude-code", claudeBin: bin, effort: "max" });

describe("claude-code backend", () => {
  it("runs claude -p with the schema, no tools, the prompt on stdin, and no API key", async () => {
    respond({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      structured_output: { answer: "ok", score: 3 },
      usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 7 },
      // a small Haiku side call is listed first; the model that wrote the answer should win
      modelUsage: { "claude-haiku-5-5": { outputTokens: 12 }, "claude-opus-5-5": { outputTokens: 700 } },
    });
    const r = await call();
    expect(r).toEqual({ data: { answer: "ok", score: 3 }, model: "claude-opus-5-5", usage: { inputTokens: 100, outputTokens: 7 }, backend: "claude-code" });

    const seen = JSON.parse(readFileSync(log, "utf8"));
    expect(seen.sawApiKey).toBe(false); // would bill API credits instead of the plan
    expect(seen.input).toBe("the diff ".repeat(5000));
    expect(seen.args).toContain("-p");
    expect(seen.args[seen.args.indexOf("--tools") + 1]).toBe("");
    expect(seen.args[seen.args.indexOf("--effort") + 1]).toBe("high"); // max is clamped to what the CLI accepts
    expect(seen.args[seen.args.indexOf("--system-prompt") + 1]).toBe("You grade things.");
    const schema = JSON.parse(seen.args[seen.args.indexOf("--json-schema") + 1]);
    expect(schema.properties).toHaveProperty("answer");
    expect(schema).not.toHaveProperty("$schema"); // the CLI rejects the draft-2020-12 meta-schema reference
    expect(seen.args).not.toContain("--bare"); // bare mode ignores the subscription login
  });

  it("turns failures into clear errors", async () => {
    respond({ type: "result", subtype: "error_max_turns", is_error: true, result: "ran out" });
    await expect(call()).rejects.toThrow(/claude -p failed \(error_max_turns\): ran out/);

    respond({ type: "result", subtype: "success", is_error: true, result: "API Error: 400 version too old" });
    await expect(call()).rejects.toThrow(/claude -p failed \(error\): API Error: 400/);

    respond({ type: "result", subtype: "success", is_error: false, result: "hi" });
    await expect(call()).rejects.toThrow(/without structured output/);

    respond({ type: "result", subtype: "success", is_error: false, structured_output: { answer: 1 } });
    await expect(call()).rejects.toThrow(/did not match the schema/);

    respond("Not logged in · Please run /login", 1);
    await expect(call()).rejects.toThrow(/did not return JSON: Not logged in/);

    await expect(
      structuredCall(Schema, { system: "s", user: "u" }, { backend: "claude-code", claudeBin: join(dir, "missing") }),
    ).rejects.toThrow(LlmError);
  });

  it("refuses to nest inside a Claude Code session instead of overriding its guard", async () => {
    respond({ type: "result", subtype: "success", structured_output: { answer: "x", score: 1 } });
    process.env.CLAUDECODE = "1";
    await expect(call()).rejects.toThrow(/can't run inside a Claude Code session/);
    expect(() => readFileSync(log)).toThrow(); // never launched
  });

  it("is selected by VOUCH_BACKEND and rejects unknown backends", async () => {
    respond({ type: "result", subtype: "success", structured_output: { answer: "env", score: 1 } });
    process.env.VOUCH_BACKEND = "claude-code";
    process.env.VOUCH_CLAUDE_BIN = bin;
    expect((await structuredCall(Schema, { system: "s", user: "u" })).data.answer).toBe("env");
    await expect(structuredCall(Schema, { system: "s", user: "u" }, { backend: "nope" as never })).rejects.toThrow(/Unknown backend "nope"/);
  });

  it("unescapes double-escaped newlines but leaves real backslashes alone", () => {
    expect(fixEscapedNewlines({ a: ["- one\\n- two\\n- three"], b: "match /\\n/ in a regex", c: "real\nline \\n kept", n: 3 })).toEqual({
      a: ["- one\n- two\n- three"],
      b: "match /\\n/ in a regex",
      c: "real\nline \\n kept",
      n: 3,
    });
  });

  it("builds args and env without side effects", () => {
    expect(claudeCodeArgs(Schema, "sys", { model: "claude-sonnet-5-5" })).toEqual(expect.arrayContaining(["--model", "claude-sonnet-5-5", "--no-session-persistence"]));
    expect(claudeCodeEnv({ ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });
});
