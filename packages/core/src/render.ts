import type { IntentContract, ProofPacket } from "@vouchdev/spec";

const VERDICT = { pass: "✅ Vouched", attention: "⚠️ Needs attention", fail: "⛔ Not vouched" } as const;
const STATUS = { proven: "✅ proven", weak: "🟡 weak", unproven: "❌ unproven" } as const;

/** Markdown Proof Packet, as posted on a PR. Designed to be read in ~60 seconds. */
export function renderPacketMarkdown(packet: ProofPacket, contract: IntentContract): string {
  const textById = new Map(contract.criteria.map((c) => [c.id, c.text]));
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const lines = [
    `## ${VERDICT[packet.verdict]} — ${contract.title}`,
    "",
    packet.summary,
    "",
    // Risk leads: in backtests, rollbacks came from side effects more often than from unmet criteria.
    `**Risk: ${packet.risk.tier}**${packet.risk.reasons.length ? ` — ${packet.risk.reasons.map((r) => r.trim().replace(/[.;]+$/, "")).join("; ")}` : ""}`,
    ...(packet.risk.blastRadius.length ? ["", "**Could break:**", ...packet.risk.blastRadius.map((b) => `- ${b}`)] : []),
    "",
    ...(packet.verdictReasons.length ? ["**Why this verdict:** " + packet.verdictReasons.join("; "), ""] : []),
    "| | Criterion | Evidence |",
    "|---|---|---|",
    ...packet.criteria.map((c) => {
      const ev = c.evidence.length
        ? c.evidence.map((e) => `\`${e.file}\`${e.test ? ` › ${e.test}` : ""}`).join("<br>")
        : "—";
      return `| ${STATUS[c.status]} | **${c.id}** ${esc(textById.get(c.id) ?? "")} | ${ev} |`;
    }),
    "",
    packet.scope.checked
      ? `**Scope:** ${packet.scope.filesChanged} files changed · ${packet.scope.outOfScope.length} outside scope${packet.scope.outOfScopeSupport?.length ? ` (+${packet.scope.outOfScopeSupport.length} test/support file(s), not counted)` : ""}${packet.scope.denied.length ? ` · ${packet.scope.denied.length} DENIED` : ""}`
      : `**Scope:** ${packet.scope.filesChanged} files changed · no scope declared`,
    ...[...packet.scope.denied.map((f) => `- ⛔ \`${f}\``), ...packet.scope.outOfScope.map((f) => `- \`${f}\``)],
    "",
    "<details><summary>Verifier reasoning</summary>",
    "",
    ...packet.criteria.map((c) => `- **${c.id}** (${c.status}): ${c.reasoning}`),
    "",
    "</details>",
    "",
    `<sub>Vouch ${packet.vouch} · contract \`${packet.contractId}\` · verifier ${packet.verifier.model}</sub>`,
  ];
  return lines.join("\n");
}
