import type { IntentContract, ProofPacket } from "@vouchdev/spec";

const VERDICT = { pass: "✅ Vouched", attention: "⚠️ Needs attention", fail: "⛔ Not vouched" } as const;
const STATUS = { proven: "✅ proven", weak: "🟡 weak", unproven: "❌ unproven" } as const;

const OUTCOME = { auto: "🟢 Auto-merge OK", sample: "🟡 Merge, then sample", "needs-you": "🔴 Needs you" } as const;

/**
 * The first lines of a packet: what the merge policy decides, at a glance. Shadow mode says
 * "would", because it only reports; the team still merges by hand.
 */
export function renderOutcomeHeadline(packet: ProofPacket): string[] {
  const o = packet.outcome;
  if (!o) return [];
  const proven = packet.criteria.filter((c) => c.status === "proven").length;
  const head = `### ${OUTCOME[o.decision]}${o.mode === "shadow" ? " (shadow: what Vouch would decide; nothing is gated)" : ""}`;
  const facts = `${packet.risk.tier[0]!.toUpperCase()}${packet.risk.tier.slice(1)} risk · ${proven}/${packet.criteria.length} criteria proven · policy from ${o.source === "defaults" ? "built-in defaults" : "the target branch"}`;
  const why =
    o.decision === "auto"
      ? "**Why:** every criterion is proven by tests that ran and passed, the risk is low, and no rule asks for a person."
      : `**Why not ${o.decision === "sample" ? "auto" : "auto or sample"}:** ${o.reasons.join("; ")}`;
  return [
    head,
    facts,
    "",
    why,
    ...(o.overrides.length ? ["", `**⚠ Rules turned off by this repo's policy:** ${o.overrides.map((r) => `\`${r.rule}\` (${r.reason})`).join("; ")}`] : []),
    "",
    "---",
    "",
  ];
}

/** Markdown Proof Packet, as posted on a PR. Designed to be read in ~60 seconds. */
export function renderPacketMarkdown(packet: ProofPacket, contract: IntentContract): string {
  const textById = new Map(contract.criteria.map((c) => [c.id, c.text]));
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const lines = [
    ...renderOutcomeHeadline(packet),
    `## ${VERDICT[packet.verdict]} — ${contract.title}`,
    "",
    packet.summary,
    "",
    // Risk leads: in backtests, rollbacks came from side effects more often than from unmet criteria.
    `**Risk: ${packet.risk.tier}**`,
    // Finding ids (R1, S1, T1…) let reviewers confirm or dismiss one: `vouch feedback R2 dismiss "reason"`.
    ...packet.risk.reasons.map((r, i) => `- \`R${i + 1}\` ${r.trim().replace(/[.;]+$/, "")}`),
    ...(packet.risk.blastRadius.length ? ["", "**Could break:**", ...packet.risk.blastRadius.map((b) => `- ${b}`)] : []),
    ...(packet.risk.signals?.length ? ["", "**Side-effect signals** (computed):", ...packet.risk.signals.map((s, i) => `- \`S${i + 1}\` ${s}`)] : []),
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
    ...(packet.contractCheck?.status === "changed"
      ? [`**⚠ Contract edited in this change.** Judged against the version on \`${packet.contractCheck.ref ?? "the target branch"}\`. Edits to review:`, ...packet.contractCheck.edits.map((e) => `- ${e}`), ""]
      : packet.contractCheck?.status === "new"
        ? ["**New contract.** It only exists in this change, so nobody has reviewed it yet: read it before trusting this packet.", ""]
        : []),
    ...(packet.testRun
      ? [`**CI test results:** ${packet.testRun.passed} passed · ${packet.testRun.failed} failed · ${packet.testRun.skipped} skipped${packet.testRun.failing.length ? ` — failed: ${packet.testRun.failing.slice(0, 5).map((n) => `\`${n}\``).join(", ")}` : ""}`, ""]
      : []),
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
            `<details><summary><code>T${packet.suggestedTests!.indexOf(t) + 1}</code> ${t.criterionIds.join(", ")} · <code>${t.path}</code> — ${t.note.replace(/</g, "&lt;")}</summary>`,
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

/** Look up a finding by the id shown in the packet: AC1 (criterion), R1 (risk), S1 (computed signal), T1 (drafted test). */
export function findingById(packet: ProofPacket, id: string): { kind: "criterion" | "risk" | "signal" | "test"; text: string } | undefined {
  const m = /^(AC\d+|[RST])(\d*)$/i.exec(id.trim());
  if (!m) return undefined;
  const crit = packet.criteria.find((c) => c.id.toLowerCase() === id.trim().toLowerCase());
  if (crit) return { kind: "criterion", text: `${crit.id} (${crit.status}): ${crit.reasoning}` };
  const n = Number(m[2]) - 1;
  if (!(n >= 0)) return undefined;
  const letter = m[1]!.toUpperCase();
  const text =
    letter === "R" ? packet.risk.reasons[n] : letter === "S" ? packet.risk.signals?.[n] : letter === "T" ? packet.suggestedTests?.[n]?.path : undefined;
  return text === undefined ? undefined : { kind: letter === "R" ? "risk" : letter === "S" ? "signal" : "test", text };
}
