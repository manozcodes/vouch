import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Ctx } from "./context.ts";
import { LocalRepo } from "./repo.ts";
import { VOUCH_CURSOR_RULE, VOUCH_SKILL } from "./skill.ts";

import type { HookAgent } from "./hook.ts";
export type { HookAgent };

/** The command each agent runs when it stops. */
export const HOOK_COMMAND: Record<HookAgent, string> = {
  "claude-code": "vouch hook stop --agent claude-code",
  cursor: "vouch hook stop --agent cursor",
};

type Json = Record<string, unknown>;

function readJson(path: string): Json {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8").trim();
  if (!text) return {};
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Json;
  } catch {
    // fall through
  }
  throw new Error(`${path} isn't valid JSON; fix or remove it, then run this again (Vouch won't overwrite it)`);
}

function writeJson(path: string, value: Json): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeIfMissing(path: string, text: string): boolean {
  if (existsSync(path)) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return true;
}

/**
 * Add Vouch's Stop hook to Claude Code's project settings, keeping every other setting and hook.
 * Idempotent: running it twice adds nothing the second time.
 */
export function installClaudeCode(repo: LocalRepo): string[] {
  const done: string[] = [];
  const path = repo.path(".claude", "settings.json");
  const settings = readJson(path);
  const hooks = ((settings.hooks ??= {}) as Json);
  const stop = ((hooks.Stop ??= []) as { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[]);
  const present = stop.some((g) => g.hooks?.some((h) => h.command === HOOK_COMMAND["claude-code"]));
  if (!present) {
    // Verifying can take a few minutes on a big change; the default hook timeout is shorter.
    stop.push({ hooks: [{ type: "command", command: HOOK_COMMAND["claude-code"], timeout: 600 }] });
    writeJson(path, settings);
    done.push(".claude/settings.json (Stop hook)");
  }
  if (writeIfMissing(repo.path(".claude", "skills", "vouch", "SKILL.md"), VOUCH_SKILL)) done.push(".claude/skills/vouch/SKILL.md");
  return done;
}

/** Add Vouch's stop hook to Cursor's project hooks, keeping the others, plus a rule with the same guidance. */
export function installCursor(repo: LocalRepo): string[] {
  const done: string[] = [];
  const path = repo.path(".cursor", "hooks.json");
  const config = readJson(path);
  config.version ??= 1;
  const hooks = ((config.hooks ??= {}) as Json);
  const stop = ((hooks.stop ??= []) as { command: string }[]);
  if (!stop.some((h) => h.command === HOOK_COMMAND.cursor)) {
    stop.push({ command: HOOK_COMMAND.cursor });
    writeJson(path, config);
    done.push(".cursor/hooks.json (stop hook)");
  }
  if (writeIfMissing(repo.path(".cursor", "rules", "vouch.mdc"), VOUCH_CURSOR_RULE)) done.push(".cursor/rules/vouch.mdc");
  return done;
}

/** `vouch hook install [--agent claude-code|cursor]`: both agents unless one is named. */
export function hookInstall(ctx: Ctx, agents: HookAgent[]): void {
  const repo = new LocalRepo(ctx.cwd);
  const done = agents.flatMap((a) => (a === "claude-code" ? installClaudeCode(repo) : installCursor(repo)));
  ctx.log(done.length ? `Added: ${done.join(", ")}` : "Vouch's hooks and guidance are already installed here.");
  ctx.log(
    [
      "",
      "When the agent says it's done, the hook runs `vouch verify` on the change. If it isn't vouched for, the agent",
      "gets the findings and keeps working, up to 3 rounds; an unchanged change is never checked twice.",
      "The hook calls a model: inside Claude Code it needs the API backend (ANTHROPIC_API_KEY), because Claude Code",
      "won't start a nested Claude Code session. `vouch doctor` checks your setup. Commit these files to share them.",
    ].join("\n"),
  );
}
