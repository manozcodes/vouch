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
    ...(packet.risk.signals?.length ? ["", "**Side-effect signals** (computed):", ...packet.risk.signals.map((s) => `- ${s}`)] : []),
    ...(packet.risk.dependents?.length
      ? [
          "",
          "**Used elsewhere** (computed): " +
            packet.risk.dependents
              .slice(0, 5)
              .map((d) => `\`${d.name}\` in ${d.count} file${d.count === 1 ? "" : "s"}`)
              .join(" · "),
        ]
      : []),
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
    ...(packet.suggestedTests?.length
      ? [
          `**Missing tests:** ${packet.suggestedTests.length} drafted for unproven criteria. They are not evidence until they run and pass.`,
          "",
          ...packet.suggestedTests.flatMap((t) => [
            `<details><summary>${t.criterionIds.join(", ")} · <code>${t.path}</code> — ${t.note.replace(/</g, "&lt;")}</summary>`,
            "",
            "```" + (t.path.split(".").pop() ?? ""),
            t.code.trimEnd(),
            "```",
            "",
            "</details>",
            "",
          ]),
        ]
      : []),
    ...(packet.manualChecks?.length
      ? ["**Manual checks:**", ...packet.manualChecks.map((m) => `- **${m.criterionId}:** ${m.steps.replace(/\n/g, " ")}`), ""]
      : []),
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
