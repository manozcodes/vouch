import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "./cli.ts";
import type { Ctx } from "./context.ts";
import { parseLedger, type DecisionEvent } from "@vouchdev/spec";
import { GitHubApi } from "./github.ts";
import { appendEvents, readLedger, settle, updateLedger } from "./ledger.ts";

interface FakePull {
  number: number;
  state: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string };
  base: { ref: string };
  files?: string[];
  reviews?: { state: string; commit_id: string; user: { login: string; type: string } }[];
}

/** In-memory GitHub: branches of files, pulls, and commits on main. Enough for the ledger. */
function fakeGitHub(opts: { pulls?: FakePull[]; commits?: { sha: string; message: string; date: string; files: string[] }[]; policy?: string } = {}) {
  const branches = new Map<string, Map<string, string>>([["main", new Map(opts.policy ? [[".vouch/policy.yml", opts.policy]] : [])]]);
  const openPrs: { head: string; title: string; body: string; state: string; merged_at: string | null; html_url: string }[] = [];
  const tips = new Map<string, string>([["main", "base commit"]]);
  let shaN = 0;
  let conflictOnce = false;
  const sha = (text: string) => `${text.length.toString(16)}${(shaN++).toString(16)}`;
  const fileShas = new Map<string, string>();
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
  const impl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.replace(/^\/repos\/acme\/shop/, ""));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const ref = u.searchParams.get("ref") ?? body?.branch;
    let m: RegExpExecArray | null;
    if ((m = /^\/contents\/?(.*)$/.exec(path))) {
      const files = branches.get(ref);
      const p = m[1]!;
      if (method === "GET") {
        if (!files) return json({}, 404);
        if (p === "") return json([...files.keys()].filter((f) => !f.includes("/")).map((name) => ({ name, type: "file" })));
        const text = files.get(p);
        return text === undefined ? json({}, 404) : json({ content: Buffer.from(text).toString("base64"), sha: fileShas.get(`${ref}:${p}`) });
      }
      if (method === "PUT") {
        if (!files) return json({}, 404);
        if (conflictOnce) {
          conflictOnce = false;
          return json({}, 409);
        }
        if (files.has(p) && body.sha !== fileShas.get(`${ref}:${p}`)) return json({}, 409);
        const text = Buffer.from(body.content, "base64").toString("utf8");
        files.set(p, text);
        fileShas.set(`${ref}:${p}`, sha(text));
        tips.set(ref, body.message);
        return json({});
      }
    }
    if ((m = /^\/git\/refs?\/heads\/(.+)$/.exec(path))) {
      if (method === "GET") return branches.has(m[1]!) ? json({ object: { sha: `tip-${m[1]}` } }) : json({}, 404);
      if (method === "PATCH") {
        branches.set(m[1]!, new Map(branches.get("main")));
        tips.set(m[1]!, "base commit");
        return json({});
      }
    }
    if ((m = /^\/git\/commits\/tip-(.+)$/.exec(path))) return json({ message: tips.get(m[1]!) });
    if (path === "/git/trees" && method === "POST") return json({ sha: "tree" });
    if (path === "/git/commits" && method === "POST") {
      expect(body.parents).toEqual([]); // the ledger branch is an orphan
      return json({ sha: "c0" });
    }
    if (path === "/git/refs" && method === "POST") {
      const name = body.ref.replace("refs/heads/", "");
      if (branches.has(name)) return json({}, 422);
      branches.set(name, name === "vouch-ledger" ? new Map([["README.md", "x"]]) : new Map(branches.get("main")));
      tips.set(name, "base commit");
      return json({});
    }
    if (path === "/pulls" && method === "GET") {
      if (u.searchParams.get("head")) {
        const state = u.searchParams.get("state");
        return json(openPrs.filter((p) => `acme:${p.head}` === u.searchParams.get("head") && (state === "all" || p.state === state)));
      }
      const page = Number(u.searchParams.get("page") ?? 1);
      const all = (opts.pulls ?? []).filter((p) => p.state === "open").map((p) => ({ number: p.number }));
      return json(all.slice((page - 1) * 100, page * 100));
    }
    if (path === "/pulls" && method === "POST") {
      const html_url = `https://github.com/acme/shop/pull/${999 + openPrs.length}`;
      openPrs.push({ ...body, state: "open", merged_at: null, html_url });
      return json({ html_url });
    }
    if ((m = /^\/pulls\/(\d+)(\/reviews|\/files)?$/.exec(path))) {
      const p = opts.pulls?.find((x) => x.number === Number(m![1]));
      if (!p) return json({}, 404);
      if (m[2] === "/reviews") return json(p.reviews ?? []);
      if (m[2] === "/files") return json((p.files ?? []).map((filename) => ({ filename })));
      return json(p);
    }
    if (path === "/commits" && method === "GET") {
      const since = Date.parse(u.searchParams.get("since")!);
      const until = Date.parse(u.searchParams.get("until")!);
      return json(
        (opts.commits ?? []).filter((c) => Date.parse(c.date) >= since && Date.parse(c.date) <= until).map((c) => ({ sha: c.sha, commit: { message: c.message } })),
      );
    }
    if ((m = /^\/commits\/(\w+)$/.exec(path))) {
      const c = opts.commits?.find((x) => x.sha === m![1]);
      return json({ files: (c?.files ?? []).map((filename) => ({ filename })) });
    }
    throw new Error(`fake GitHub: unhandled ${method} ${path}`);
  }) as typeof fetch;
  return {
    gh: new GitHubApi("https://api", "acme/shop", "t", impl, ["vouch-ledger", "vouch/go-live"]),
    branches,
    openPrs,
    tips,
    conflictNext: () => {
      conflictOnce = true;
    },
  };
}

/** Hex commit ids for PR n: head and merge commit. */
const hs = (n: number) => `a${n}`.padEnd(8, "0");
const ms = (n: number) => `d${n}`.padEnd(10, "d");

const decision = (pr: number, over: Partial<DecisionEvent> = {}): DecisionEvent => ({
  ledger: 1,
  type: "decision",
  at: "2026-11-02T10:00:00.000Z",
  pr,
  headSha: hs(pr),
  contract: "c",
  decision: "auto",
  mode: "shadow",
  verdict: "pass",
  risk: "low",
  agent: { agent: "claude-code", via: "trailer" },
  ...over,
});
const merged = (number: number, over: Partial<FakePull> = {}): FakePull => ({
  number,
  state: "closed",
  merged_at: "2026-11-02T12:00:00Z",
  merge_commit_sha: ms(number),
  head: { sha: hs(number) },
  base: { ref: "main" },
  files: ["src/cart.ts"],
  ...over,
});

describe("ledger writes", () => {
  it("creates the orphan branch on first use and appends one line per event, per month", async () => {
    const f = fakeGitHub();
    await appendEvents(f.gh, [decision(1)]);
    await appendEvents(f.gh, [decision(2), decision(3, { at: "2026-12-01T00:00:00.000Z" })]);
    const ledger = f.branches.get("vouch-ledger")!;
    expect([...ledger.keys()].sort()).toEqual(["2026-11.jsonl", "2026-12.jsonl", "README.md"]);
    expect(parseLedger(ledger.get("2026-11.jsonl")!).events.map((e) => e.pr)).toEqual([1, 2]);
    expect((await readLedger(f.gh)).events.map((e) => e.pr)).toEqual([1, 2, 3]);
  });

  it("retries when another run wrote first, and refuses events the reader would skip", async () => {
    const f = fakeGitHub();
    await appendEvents(f.gh, [decision(1)]);
    f.conflictNext();
    await appendEvents(f.gh, [decision(2)]);
    expect((await readLedger(f.gh)).events).toHaveLength(2);
    await expect(appendEvents(f.gh, [{ ...decision(4), headSha: "not a sha" }])).rejects.toThrow();
  });
});

describe("write guard", () => {
  it("refuses to write to any branch but the ledger and go-live branches", async () => {
    const f = fakeGitHub();
    await expect(f.gh.putFile("src/a.ts", "main", "x", "m")).rejects.toThrow(/refuses to write to branch "main"/);
    await expect(f.gh.createBranch("main", "abc")).rejects.toThrow(/refuses/);
    await expect(f.gh.resetBranch("release", "abc")).rejects.toThrow(/refuses/);
    await expect(new GitHubApi("https://api", "acme/shop", "t").ensureOrphanBranch("vouch-ledger", "x")).rejects.toThrow(/allowed: none/);
  });
});

describe("settling a PR", () => {
  const now = new Date("2026-11-20T00:00:00Z");

  it("waits while open or inside the 7-day window", async () => {
    const f = fakeGitHub({ pulls: [merged(1, { state: "open", merged_at: null }), merged(2, { merged_at: "2026-11-15T00:00:00Z" })] });
    expect(await settle(f.gh, 1, now)).toBeUndefined();
    expect(await settle(f.gh, 2, now)).toBeUndefined();
  });

  it("finds closed, changes requested, reverted, hot-fixed and plain merged PRs", async () => {
    const f = fakeGitHub({
      pulls: [
        merged(1, { merged_at: null }),
        merged(2, { reviews: [{ state: "CHANGES_REQUESTED", commit_id: hs(2), user: { login: "maya", type: "User" } }] }),
        merged(3),
        merged(4),
        merged(5),
        merged(6),
      ],
      commits: [
        { sha: "r1", message: 'Revert "Speed up cart (#3)"', date: "2026-11-03T00:00:00Z", files: ["src/cart.ts"] },
        { sha: "r2", message: `Revert\n\nThis reverts commit ${ms(4)}.`, date: "2026-11-04T00:00:00Z", files: [] },
        { sha: "f1", message: "fix: cart total rounding after #5", date: "2026-11-05T00:00:00Z", files: ["src/cart.ts"] },
        { sha: "f2", message: "fix: unrelated, mentions #6", date: "2026-11-05T00:00:00Z", files: ["src/other.ts"] },
        { sha: "late", message: 'Revert "x (#6)"', date: "2026-11-15T00:00:00Z", files: [] }, // after 7 days: doesn't count
      ],
    });
    expect(await settle(f.gh, 1, now)).toMatchObject({ result: "closed" });
    expect(await settle(f.gh, 2, now)).toMatchObject({ result: "changes-requested", detail: "changes requested by maya" });
    expect(await settle(f.gh, 3, now)).toMatchObject({ result: "reverted", detail: expect.stringContaining("r1") });
    expect(await settle(f.gh, 4, now)).toMatchObject({ result: "reverted" });
    expect(await settle(f.gh, 5, now)).toMatchObject({ result: "hot-fixed" });
    expect(await settle(f.gh, 6, now)).toMatchObject({ result: "merged" });
  });
});

describe("the scheduled update", () => {
  const now = new Date("2026-11-20T00:00:00Z");
  const SHADOW = "# comments stay\npolicy: 1\nmode: shadow # try it first\n";

  it("records each settled PR once, and opens one go-live PR when shadow mode has earned it", async () => {
    const pulls = Array.from({ length: 20 }, (_, i) => merged(i + 1));
    const f = fakeGitHub({ pulls, policy: SHADOW });
    await appendEvents(f.gh, pulls.map((p) => decision(p.number)));
    const r = await updateLedger(f.gh, { now, defaultBranch: "main" });
    expect(r.settled).toHaveLength(20);
    expect(r.stats).toMatchObject({ judged: 20, right: 20, readyForLive: true });
    expect(r.goLivePr).toBe("https://github.com/acme/shop/pull/999");
    expect(f.branches.get("vouch/go-live")!.get(".vouch/policy.yml")).toBe("# comments stay\npolicy: 1\nmode: live\n");
    expect(f.openPrs[0]!.body).toContain("20 of 20");

    const again = await updateLedger(f.gh, { now, defaultBranch: "main" });
    expect(again.settled).toEqual([]); // already recorded
    expect(again.goLivePr).toBeUndefined(); // already proposed
  });

  it("skips open PRs without per-PR calls, so they can't starve merged ones of the run budget", async () => {
    const open = Array.from({ length: 60 }, (_, i) => merged(i + 1, { state: "open", merged_at: null }));
    const f = fakeGitHub({ pulls: [...open, merged(61)] });
    await appendEvents(f.gh, [...open, merged(61)].map((p) => decision(p.number)));
    const r = await updateLedger(f.gh, { now, defaultBranch: "main", maxPrs: 5 });
    expect(r.settled.map((o) => o.pr)).toEqual([61]);
  });

  it("doesn't ask again after the team closed the go-live PR, and leaves a branch it didn't make alone", async () => {
    const pulls = Array.from({ length: 20 }, (_, i) => merged(i + 1));
    const f = fakeGitHub({ pulls, policy: SHADOW });
    await appendEvents(f.gh, pulls.map((p) => decision(p.number)));
    expect((await updateLedger(f.gh, { now, defaultBranch: "main" })).goLivePr).toBeDefined();
    f.openPrs[0]!.state = "closed"; // the team said "not yet"
    const after = await updateLedger(f.gh, { now, defaultBranch: "main" });
    expect(after.goLivePr).toBeUndefined();
    expect(after.goLiveSkipped).toMatch(/the team closed .*pull\/999; reopen it, or delete the vouch\/go-live branch/);
    expect(f.openPrs).toHaveLength(1);

    const g = fakeGitHub({ pulls, policy: SHADOW });
    await appendEvents(g.gh, pulls.map((p) => decision(p.number)));
    g.branches.set("vouch/go-live", new Map([["notes.md", "someone's work"]]));
    g.tips.set("vouch/go-live", "WIP: my own experiment");
    const r = await updateLedger(g.gh, { now, defaultBranch: "main" });
    expect(r.goLiveSkipped).toMatch(/exists that Vouch didn't make/);
    expect(g.branches.get("vouch/go-live")!.get("notes.md")).toBe("someone's work");

    // A stale branch Vouch made itself (its PR deleted with no record) is reused.
    const h = fakeGitHub({ pulls, policy: SHADOW });
    await appendEvents(h.gh, pulls.map((p) => decision(p.number)));
    h.branches.set("vouch/go-live", new Map());
    h.tips.set("vouch/go-live", "Vouch: switch the merge policy to live");
    expect((await updateLedger(h.gh, { now, defaultBranch: "main" })).goLivePr).toBeDefined();
  });

  it("doesn't propose going live below the bar, or when the policy is already live", async () => {
    const f = fakeGitHub({ pulls: [merged(1)], policy: SHADOW });
    await appendEvents(f.gh, [decision(1)]);
    expect((await updateLedger(f.gh, { now, defaultBranch: "main" })).goLivePr).toBeUndefined();

    const pulls = Array.from({ length: 20 }, (_, i) => merged(i + 1));
    const live = fakeGitHub({ pulls, policy: "policy: 1\nmode: live\n" });
    await appendEvents(live.gh, pulls.map((p) => decision(p.number)));
    expect((await updateLedger(live.gh, { now, defaultBranch: "main" })).goLivePr).toBeUndefined();
  });
});

describe("vouch ledger", () => {
  const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });

  it("summarises origin's vouch-ledger branch without a token, and says when there is none", async () => {
    const origin = mkdtempSync(join(tmpdir(), "vouch-ledger-origin-"));
    git(origin, "init", "-q", "--bare", "-b", "main");
    const root = mkdtempSync(join(tmpdir(), "vouch-ledger-"));
    git(root, "init", "-q", "-b", "main");
    git(root, "commit", "-q", "--allow-empty", "-m", "base");
    git(root, "remote", "add", "origin", origin);
    git(root, "push", "-q", "origin", "main");
    const out: string[] = [];
    const log: string[] = [];
    const ctx = (): Ctx => ({ cwd: root, llm: {}, out: (t) => out.push(t), log: (t) => log.push(t), ask: null });
    expect(await main(["ledger"], ctx)).toBe(0);
    expect(log.join("\n")).toContain("No vouch-ledger branch");

    git(root, "checkout", "-q", "--orphan", "vouch-ledger");
    git(root, "rm", "-rq", "--cached", ".", "--ignore-unmatch");
    const lines = [JSON.stringify(decision(1)), JSON.stringify({ ledger: 1, type: "outcome", at: "2026-11-10T00:00:00Z", pr: 1, headSha: hs(1), result: "merged" }), "junk"];
    writeFileSync(join(root, "2026-11.jsonl"), `${lines.join("\n")}\n`);
    git(root, "add", "2026-11.jsonl");
    git(root, "commit", "-q", "-m", "ledger");
    git(root, "push", "-q", "origin", "vouch-ledger");
    git(root, "checkout", "-q", "main");
    expect(await main(["ledger"], ctx)).toBe(0);
    expect(out.at(-1)).toContain("1 of 1 settled");
    expect(out.at(-1)).toContain("| not recorded | 1 | 100% |");
    expect(log.at(-1)).toContain("1 line(s) skipped");
  });
});
