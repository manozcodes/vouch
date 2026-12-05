import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "./context.ts";

/**
 * `vouch doctor`: is this machine and repository ready to use Vouch? Checks everything a new
 * developer trips over, in plain language with the exact fix. No model calls, nothing written.
 */

/** Everything doctor looks at, injectable so tests don't depend on the machine. */
export interface Probe {
  node: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  /** Run a command; null if it isn't installed or fails. */
  run: (cmd: string, args: string[], cwd?: string) => string | null;
  exists: (path: string) => boolean;
  list: (dir: string) => string[];
}

export function realProbe(cwd: string): Probe {
  return {
    node: process.versions.node,
    env: process.env,
    cwd,
    home: homedir(),
    run: (cmd, args, dir) => {
      try {
        return execFileSync(cmd, args, { cwd: dir ?? cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 }).trim();
      } catch {
        return null;
      }
    },
    exists: existsSync,
    list: (dir) => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    },
  };
}

type Level = "ok" | "warn" | "fail" | "info";
interface Check {
  level: Level;
  label: string;
  detail: string;
  fix?: string;
}

const MIN_CLAUDE = [2, 1, 280];
const newer = (v: number[], min: number[]) => {
  for (let i = 0; i < min.length; i++) if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i]!;
  return true;
};

/** `backend` is the one chosen with --backend, which wins over VOUCH_BACKEND, as it does for real runs. */
export function diagnose(p: Probe, chosen?: string): { checks: Check[]; ready: boolean; backend: string } {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);

  // Toolchain
  const major = Number(p.node.split(".")[0]);
  add(
    major >= 20
      ? { level: "ok", label: "Node.js", detail: `v${p.node}` }
      : { level: "fail", label: "Node.js", detail: `v${p.node}; Vouch needs 20 or newer`, fix: "Install Node 22 (e.g. `nvm install 22`; the repo has an .nvmrc)" },
  );
  const gitV = p.run("git", ["--version"]);
  add(gitV ? { level: "ok", label: "git", detail: gitV.replace("git version ", "") } : { level: "fail", label: "git", detail: "not found", fix: "Install git: https://git-scm.com/downloads" });

  // Repository
  const root = gitV ? p.run("git", ["rev-parse", "--show-toplevel"]) : null;
  if (!root) {
    add({ level: "info", label: "Repository", detail: "not inside a git repository", fix: "cd into the project you want Vouch to check, then run `vouch doctor` again" });
  } else {
    const intents = join(root, ".vouch", "intents");
    const contracts = p.list(intents).filter((f) => f.endsWith(".md")).length;
    add(
      p.exists(intents)
        ? { level: "ok", label: "Repository", detail: `${root} · ${contracts} contract(s) in .vouch/intents/` }
        : { level: "info", label: "Repository", detail: `${root} · Vouch not set up here yet`, fix: "vouch init" },
    );
    const base = p.run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root) ?? (p.run("git", ["rev-parse", "--verify", "main"], root) ? "main" : p.run("git", ["rev-parse", "--verify", "master"], root) ? "master" : null);
    add(
      base
        ? { level: "ok", label: "Base branch", detail: `${base} (vouch verify compares against it; override with --base)` }
        : { level: "warn", label: "Base branch", detail: "no origin/HEAD, main or master found", fix: "Pass --base <branch> to vouch verify, or run `git remote set-head origin --auto`" },
    );
  }

  // GitHub (only for --issue and the backtest)
  const ghAuthed = p.run("gh", ["auth", "status"]) !== null;
  const ghInstalled = ghAuthed || p.run("gh", ["--version"]) !== null;
  add(
    ghAuthed || p.env.GITHUB_TOKEN
      ? { level: "ok", label: "GitHub", detail: ghAuthed ? "gh is logged in" : "GITHUB_TOKEN is set" }
      : {
          level: "info",
          label: "GitHub",
          detail: ghInstalled ? "gh is installed but not logged in" : "gh not installed",
          fix: ghInstalled ? "gh auth login (only needed for `vouch new --issue` and backtests)" : "Optional: install gh (https://cli.github.com) for `vouch new --issue`",
        },
  );

  // Model access: API key / ant profile, or the local Claude Code CLI on your own plan
  const fromFlag = Boolean(chosen?.trim());
  const backend = (fromFlag ? chosen! : (p.env.VOUCH_BACKEND ?? "api")).trim() || "api";
  if (backend !== "api" && backend !== "claude-code") {
    add({
      level: "fail",
      label: "Backend",
      detail: `unknown backend "${backend}" (from ${fromFlag ? "--backend" : "VOUCH_BACKEND"}); every model call would fail`,
      fix: fromFlag ? "Use --backend api or --backend claude-code" : "Set VOUCH_BACKEND to api or claude-code, or unset it",
    });
  }
  const antProfile = p.exists(join(p.home, ".config", "anthropic"));
  const apiOk = Boolean(p.env.ANTHROPIC_API_KEY) || antProfile;
  add(
    apiOk
      ? { level: "ok", label: "Anthropic API", detail: p.env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY is set (uses API credits)" : "`ant auth login` profile found (uses API credits)" }
      : { level: backend === "api" ? "fail" : "info", label: "Anthropic API", detail: "no API key or `ant` profile", fix: "export ANTHROPIC_API_KEY=… (from console.anthropic.com), or `ant auth login` — or use your Claude plan: --backend claude-code" },
  );
  const claudeOut = p.run(p.env.VOUCH_CLAUDE_BIN ?? "claude", ["--version"]);
  const claudeV = claudeOut ? (/(\d+)\.(\d+)\.(\d+)/.exec(claudeOut)?.slice(1).map(Number) ?? null) : null;
  const claudeOk = claudeV !== null && newer(claudeV, MIN_CLAUDE);
  add(
    !claudeOut
      ? { level: backend === "claude-code" ? "fail" : "info", label: "Claude Code", detail: "not installed", fix: "Optional: npm i -g @anthropic-ai/claude-code, then run `claude` once to log in with your Claude plan" }
      : claudeOk
        ? { level: "ok", label: "Claude Code", detail: `${claudeV!.join(".")} · --backend claude-code uses your Claude plan instead of API credits` }
        : { level: backend === "claude-code" ? "fail" : "warn", label: "Claude Code", detail: `${claudeV?.join(".") ?? claudeOut} is too old for current models (needs 2.1.280+)`, fix: "claude update  (or: npm i -g @anthropic-ai/claude-code@latest)" },
  );
  if (p.env.CLAUDECODE && backend === "claude-code") {
    add({ level: "fail", label: "Claude Code session", detail: "you're inside a Claude Code session, where the claude-code backend can't start", fix: "Run vouch from a normal terminal, or use --backend api" });
  }

  const ready = checks.every((c) => c.level !== "fail") && (backend === "claude-code" ? claudeOk : apiOk);
  return { checks, ready, backend };
}

const ICON: Record<Level, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" };

export function doctor(ctx: Ctx, probe: Probe = realProbe(ctx.cwd)): number {
  const { checks, ready, backend } = diagnose(probe, ctx.llm.backend);
  const width = Math.max(...checks.map((c) => c.label.length));
  for (const c of checks) {
    ctx.out(`${ICON[c.level]} ${c.label.padEnd(width)}  ${c.detail}`);
    if (c.fix && c.level !== "ok") ctx.out(`  ${" ".repeat(width)}  → ${c.fix}`);
  }
  ctx.out(
    ready
      ? `\nReady. Model calls go to the ${backend === "claude-code" ? "Claude Code CLI (your Claude plan)" : "Anthropic API"}. Try: vouch new`
      : `\nNot ready yet: fix the ✗ items above. (Using the "${backend}" backend; set VOUCH_BACKEND or pass --backend to switch.)`,
  );
  return ready ? 0 : 1;
}
