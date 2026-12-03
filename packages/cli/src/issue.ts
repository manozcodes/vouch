import { execFileSync } from "node:child_process";

export interface Request {
  title: string;
  body: string;
  url?: string;
  number?: number;
}

/** A GitHub issue via the `gh` CLI, which reuses the user's own login. */
export function fetchIssue(ref: string, cwd: string): Request {
  try {
    const raw = execFileSync("gh", ["issue", "view", ref, "--json", "number,title,body,url"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const j = JSON.parse(raw) as { number: number; title: string; body: string | null; url: string };
    return { title: j.title, body: j.body ?? "", url: j.url, number: j.number };
  } catch (e) {
    const msg = (e as { stderr?: string }).stderr?.trim().split("\n")[0] || (e as Error).message;
    throw new Error(`Could not read issue ${ref} with gh (${msg}). Install gh and run 'gh auth login', or pass --title and --body.`);
  }
}

export function slugify(text: string, words = 5): string {
  return (
    text
      .toLowerCase()
      .replace(/[`'"]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, words)
      .join("-") || "intent"
  );
}
