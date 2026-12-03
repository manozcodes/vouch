import { existsSync, readFileSync } from "node:fs";

/**
 * The only variables Vouch reads from a `.env` file. A `.env` comes with whatever repository you
 * run in, possibly one you just cloned, so anything that changes *where* data goes or *what runs*
 * (ANTHROPIC_BASE_URL, VOUCH_CLAUDE_BIN, proxies, NODE_OPTIONS…) must come from your own shell.
 */
export const DOTENV_ALLOWED = ["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "VOUCH_MODEL", "VOUCH_BACKEND"] as const;

/**
 * Read KEY=value lines from a .env file into `env`. Only DOTENV_ALLOWED keys are taken, and
 * variables already set in the shell always win. Returns the keys it ignored, so the caller can
 * say so.
 */
export function loadDotEnv(path: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!existsSync(path)) return [];
  const ignored: string[] = [];
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m || raw.trimStart().startsWith("#")) continue;
    const key = m[1]!;
    if (!(DOTENV_ALLOWED as readonly string[]).includes(key)) {
      ignored.push(key);
      continue;
    }
    const value = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
    if (env[key] === undefined && value !== "") env[key] = value;
  }
  return ignored;
}
