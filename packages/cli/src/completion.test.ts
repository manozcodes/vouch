import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { completionSpec, main } from "./cli.ts";
import { completionScript } from "./completion.ts";
import type { Ctx } from "./context.ts";

/** Runs the bash script's _vouch for a command line (the last word is the one being completed). */
function complete(script: string, ...words: string[]): string[] {
  return completeIn(process.cwd(), script, ...words);
}

function completeIn(cwd: string, script: string, ...words: string[]): string[] {
  const harness = `${script}
COMP_WORDS=("$@"); COMP_CWORD=$((\${#COMP_WORDS[@]} - 1)); COMPREPLY=(); _vouch; printf '%s\\n' "\${COMPREPLY[@]}"`;
  return execFileSync("bash", ["-c", harness, "vouch-test", ...words], { cwd, encoding: "utf8" }).split("\n").filter(Boolean);
}

describe("vouch completion", () => {
  const spec = completionSpec();

  it("describes every command from the help text, with its own options", () => {
    const verify = spec.commands.find((c) => c.name === "verify")!;
    expect(verify.about).toBe("verify this branch's change against its contract");
    expect(spec.commands.find((c) => c.name === "rank")!.about).toMatch(/^best of N/);
    expect(verify.options).toContain("fail-on");
    expect(spec.values["fail-on"]).toEqual(["fail", "attention", "never"]);
    expect(spec.global).toEqual(["cwd", "help"]);
    for (const c of spec.commands) expect(c.about, c.name).not.toBe("");
  });

  it("completes commands, a command's options and option values in bash", () => {
    const bash = completionScript("bash", spec);
    expect(complete(bash, "vouch", "ve")).toEqual(["verify"]);
    // A value after --cwd is not mistaken for the command.
    expect(complete(bash, "vouch", "--cwd", "/tmp", "ledger", "--j")).toEqual(["--json"]);
    expect(complete(bash, "vouch", "verify", "--fail-on", "a")).toEqual(["attention"]);
    expect(complete(bash, "vouch", "new", "--dr")).toEqual(["--dry-run"]);
    expect(complete(bash, "vouch", "new", "--fail")).toEqual([]);
    expect(complete(bash, "vouch", "feedback", "R1", "d")).toEqual(["dismiss"]);
    expect(complete(bash, "vouch", "completion", "f")).toEqual(["fish"]);
  });

  it("completes contract ids and branch names from the repository", () => {
    const bash = completionScript("bash", spec);
    const repo = mkdtempSync(join(tmpdir(), "vouch-complete-"));
    const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
    git("branch", "attempt-a");
    git("branch", "attempt-b");
    mkdirSync(join(repo, ".vouch", "intents"), { recursive: true });
    for (const id of ["142-refund-flow", "143-search"]) writeFileSync(join(repo, ".vouch", "intents", `${id}.md`), "");
    mkdirSync(join(repo, "sub"));
    const sub = join(repo, "sub");
    expect(completeIn(sub, bash, "vouch", "verify", "")).toEqual(["142-refund-flow", "143-search"]);
    expect(completeIn(sub, bash, "vouch", "refine", "143")).toEqual(["143-search"]);
    // Only the first argument of verify is a contract.
    expect(completeIn(sub, bash, "vouch", "verify", "143-search", "14")).toEqual([]);
    // rank: a contract, then any number of branches.
    expect(completeIn(sub, bash, "vouch", "rank", "14")).toEqual(["142-refund-flow", "143-search"]);
    expect(completeIn(sub, bash, "vouch", "rank", "142-refund-flow", "attempt-a", "att")).toEqual(["attempt-a", "attempt-b"]);
    expect(completeIn(sub, bash, "vouch", "feedback", "R1", "confirm", "--contract", "142")).toEqual(["142-refund-flow"]);
    // --cwd points the lookup at another repository; outside any repository there is nothing to offer.
    expect(complete(bash, "vouch", "--cwd", repo, "verify", "142")).toEqual(["142-refund-flow"]);
    expect(completeIn(tmpdir(), bash, "vouch", "verify", "14")).toEqual([]);
  });

  it("prints the script for the named shell, or says which shells it knows", async () => {
    const out: string[] = [];
    const log: string[] = [];
    const ctxFor = (): Ctx => ({ cwd: process.cwd(), llm: {}, out: (t) => out.push(t), log: (t) => log.push(t), ask: null });
    expect(await main(["completion", "fish"], ctxFor)).toBe(0);
    expect(out[0]).toContain("complete -c vouch -n \"__fish_seen_subcommand_from verify\" -l fail-on -x -a 'fail attention never'");
    expect(out[0]).toContain("-a verify -d 'verify this branch\\'s change against its contract'");
    expect(await main(["completion", "zsh"], ctxFor)).toBe(0);
    expect(out[1]).toContain("bashcompinit");
    expect(await main(["completion", "tcsh"], ctxFor)).toBe(2);
    expect(log.join("\n")).toContain("vouch completion bash|zsh|fish");
  });
});
