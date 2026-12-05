import type { IntentContract, ProofPacket } from "@vouchdev/spec";

const VERDICT = { pass: "✅ Vouched", attention: "⚠️ Needs attention", fail: "⛔ Not vouched" } as const;
const OUTCOME = { auto: "🟢 Auto-merge OK", sample: "🟡 Merge, then sample", "needs-you": "🔴 Needs you" } as const;
const STATUS = { proven: "✅ proven", weak: "🟡 weak", unproven: "❌ unproven" } as const;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const html = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** A folded section. GitHub renders markdown inside only with a blank line after <summary>. */
function fold(summary: string, body: string[], open = false): string[] {
  return [`<details${open ? " open" : ""}><summary>${summary}</summary>`, "", ...body, "", "</details>", ""];
}

/**
 * The first lines of a packet, readable in 30 seconds: the decision, the facts behind it, and one
 * line of why. Shadow mode says "would", because it only reports; the team still merges by hand.
 */
export function renderOutcomeHeadline(packet: ProofPacket, title: string): string[] {
  const o = packet.outcome;
  const proven = packet.criteria.filter((c) => c.status === "proven").length;
  const tier = `${packet.risk.tier[0]!.toUpperCase()}${packet.risk.tier.slice(1)} risk`;
  const facts = [
    ...(o ? [`**${VERDICT[packet.verdict]}**`] : []),
    tier,
    `${proven}/${packet.criteria.length} criteria proven`,
    plural(packet.scope.filesChanged, "file"),
    ...(packet.cost?.usd !== undefined ? [`~$${packet.cost.usd.toFixed(2)}`] : []),
  ].join(" · ");

  // The verdict's own reasons explain "verdict is attention"; show them in place of that line.
  const verdictWhy = packet.verdictReasons.length ? `verdict is ${packet.verdict} (${packet.verdictReasons.join("; ")})` : `verdict is ${packet.verdict}`;
  const why = !o
    ? packet.verdictReasons.length
      ? packet.verdictReasons.join("; ")
      : "every criterion is proven by a test in the change, in scope, not high risk."
    : o.decision === "auto"
      ? "every criterion is proven by tests that ran and passed, the risk is low, and no rule asks for a person."
      : o.reasons
          .filter((r) => !packet.verdictReasons.includes(r)) // already said inside the verdict's reasons
          .map((r) => (r === `verdict is ${packet.verdict}` ? verdictWhy : r))
          .join("; ");
  const whyLabel = !o ? "Why" : o.decision === "auto" ? "Why" : o.decision === "sample" ? "Why not auto" : "Why a person";

  return [
    `## ${o ? OUTCOME[o.decision] : VERDICT[packet.verdict]} — ${title}`,
    ...(o?.mode === "shadow" ? ["<sub>Shadow mode: what Vouch would decide. Nothing is enforced yet: the check passes either way.</sub>"] : []),
    "",
    facts,
    "",
    `**${whyLabel}:** ${why}`,
    ...(o?.overrides.length ? ["", `**⚠ Rules turned off by this repo's policy:** ${o.overrides.map((r) => `\`${r.rule}\` (${r.reason})`).join("; ")}`] : []),
    "",
  ];
}

/**
 * Markdown Proof Packet, as posted on a PR. The decision, its facts and one line of why come
 * first; everything else is folded. A section opens by itself when it holds the problem.
 */
export function renderPacketMarkdown(packet: ProofPacket, contract: IntentContract): string {
  const textById = new Map(contract.criteria.map((c) => [c.id, c.text]));
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const { risk, scope, criteria } = packet;
  const lines: string[] = [...renderOutcomeHeadline(packet, contract.title), packet.summary, ""];
  if (packet.budget?.overBudget) {
    lines.push(
      `**⚠ Not fully verified: over the cost budget.** The full checks were estimated at about ${Math.round(packet.budget.estimatedTokens / 1000)}k tokens, over this repo's ${Math.round(packet.budget.maxTokens / 1000)}k limit, so only a triage check ran (${packet.budget.triageModel ?? "a smaller model"}). Raise \`budget.maxTokens\` in \`.vouch/policy.yml\` or split the change to check it in full.`,
      "",
    );
  }
  const im = packet.intentMatch;
  if (im && im.status !== "no-request") {
    const label = { matches: "✅ matches", partial: "🟡 partly matches", diverges: "⚠️ diverges from" }[im.status];
    lines.push(`**What was asked:** the change ${label} the original request. ${im.note}`, "");
  }
  if (contract.request) {
    // The person's words can contain anything; a fence that can't be closed early keeps them inert.
    const tick = "`".repeat(Math.max(3, ...[...contract.request.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    lines.push(...fold("<b>Original request</b> (verbatim)", [tick + "text", contract.request, tick], im?.status === "diverges"));
  }

  // Contract edits can loosen the rules: always shown, never folded away.
  if (packet.contractCheck?.status === "changed") {
    lines.push(
      ...fold(
        "<b>⚠ Contract edited in this change</b>",
        [`Judged against the version on \`${packet.contractCheck.ref ?? "the target branch"}\`. Edits to review:`, ...packet.contractCheck.edits.map((e) => `- ${e}`)],
        true,
      ),
    );
  }

  // Risk leads: in backtests, rollbacks came from side effects more often than from unmet criteria.
  const breakCount = risk.reasons.length + (risk.signals?.length ?? 0);
  lines.push(
    ...fold(
      `<b>What could break</b> (${breakCount}) · ${risk.tier} risk`,
      [
        `**Risk: ${risk.tier}**`,
        // Finding ids (R1, S1, T1…) let reviewers confirm or dismiss one: `vouch feedback R2 dismiss "reason"`.
        ...risk.reasons.map((r, i) => `- \`R${i + 1}\` ${r.trim().replace(/[.;]+$/, "")}`),
        ...(risk.blastRadius.length ? ["", "**Could break:**", ...risk.blastRadius.map((b) => `- ${b}`)] : []),
        ...(risk.signals?.length ? ["", "**Side-effect signals** (computed):", ...risk.signals.map((s, i) => `- \`S${i + 1}\` ${s}`)] : []),
        ...(risk.dependents?.length
          ? [
              "",
              "**Used elsewhere** (computed): " +
                risk.dependents
                  .slice(0, 5)
                  .map((d) => `\`${d.name}\` in ${plural(d.count, "file")}`)
                  .join(" · "),
            ]
          : []),
      ],
      risk.tier === "high",
    ),
  );

  const count = (s: string) => criteria.filter((c) => c.status === s).length;
  const tally = [
    count("proven") ? `${count("proven")} proven` : "",
    count("weak") ? `${count("weak")} weak` : "",
    count("unproven") ? `${count("unproven")} unproven` : "",
  ].filter(Boolean);
  lines.push(
    ...fold(
      `<b>Criteria</b>: ${tally.join(" · ")}`,
      [
        ...(packet.testRun
          ? [
              `**CI test results:** ${packet.testRun.passed} passed · ${packet.testRun.failed} failed · ${packet.testRun.skipped} skipped${packet.testRun.failing.length ? ` — failed: ${packet.testRun.failing.slice(0, 5).map((n) => `\`${n}\``).join(", ")}` : ""}`,
              "",
            ]
          : []),
        "| | Criterion | Evidence |",
        "|---|---|---|",
        ...criteria.map((c) => {
          const ev = c.evidence.length ? c.evidence.map((e) => `\`${e.file}\`${e.test ? ` › ${e.test}` : ""}`).join("<br>") : "—";
          return `| ${STATUS[c.status]} | **${c.id}** ${esc(textById.get(c.id) ?? "")} | ${ev} |`;
        }),
        "",
        "**Verifier reasoning**",
        ...criteria.map((c) => `- **${c.id}** (${c.status}): ${c.reasoning}`),
      ],
      criteria.some((c) => c.status !== "proven") || (packet.testRun?.failed ?? 0) > 0,
    ),
  );

  const outside = scope.outOfScope.length + scope.denied.length;
  const scopeLine = scope.checked
    ? `${plural(scope.filesChanged, "file")} changed · ${scope.outOfScope.length} outside scope${scope.outOfScopeSupport?.length ? ` (+${scope.outOfScopeSupport.length} test/support file(s), not counted)` : ""}${scope.denied.length ? ` · ${scope.denied.length} DENIED` : ""}`
    : `${plural(scope.filesChanged, "file")} changed · no scope declared`;
  lines.push(
    ...fold(
      `<b>Scope</b>: ${scopeLine}`,
      [
        `**Scope:** ${scopeLine}`,
        ...[...scope.denied.map((f) => `- ⛔ \`${f}\``), ...scope.outOfScope.map((f) => `- \`${f}\``)],
        ...(scope.overFileLimit ? ["", "Over the contract's file limit."] : []),
      ],
      outside > 0 || scope.overFileLimit,
    ),
  );

  if (packet.lanes) {
    const L = packet.lanes;
    const trouble = L.unlaned.length + L.shared.length;
    lines.push(
      ...fold(
        `<b>Lanes</b>: ${L.lanes.length}${trouble ? ` · ${trouble} file(s) outside or between lanes` : ""}`,
        [
          "| Lane | Files changed | Criteria proven |",
          "|---|---|---|",
          ...L.lanes.map(
            (l) => `| ${l.id} | ${l.files.length} | ${l.criteria.length ? `${l.criteria.filter((c) => c.status === "proven").length}/${l.criteria.length} (${l.criteria.map((c) => `${c.id} ${c.status}`).join(", ")})` : "—"} |`,
          ),
          ...(L.unlaned.length ? ["", "**Outside every lane:**", ...L.unlaned.map((f) => `- \`${f}\``)] : []),
          ...(L.shared.length ? ["", "**Claimed by several lanes:**", ...L.shared.map((s) => `- \`${s.file}\` (${s.lanes.join(", ")})`)] : []),
        ],
        trouble > 0,
      ),
    );
  }

  if (packet.commands?.length || packet.mutation) {
    const cmds = packet.commands ?? [];
    const m = packet.mutation;
    const failed = cmds.filter((c) => !c.ok).length;
    const tried = m && m.baseline === "passed" ? m.total - m.notRun : 0;
    const summary = [
      cmds.length ? `${cmds.length - failed}/${cmds.length} checks passed` : "",
      m ? (m.baseline === "passed" ? `tests caught ${m.killed}/${tried} deliberate bugs` : "deliberate bugs not tried") : "",
    ].filter(Boolean);
    lines.push(
      ...fold(
        `<b>Checks run</b>: ${summary.join(" · ")}`,
        [
          ...cmds.map((c) => `- ${c.ok ? "✅" : "❌"} **${c.name}** \`${c.run}\` ${c.ok ? "passed" : c.timedOut ? "timed out" : `failed (exit ${c.exitCode})`} in ${Math.round(c.durationMs / 1000)}s`),
          ...(m
            ? [
                "",
                m.baseline === "passed"
                  ? `**Deliberate bugs** in the changed lines: the tests caught ${m.killed} of ${tried}${m.notRun ? ` (${m.notRun} not tried: out of time)` : ""}.`
                  : `**Deliberate bugs** not tried: ${m.reason ?? m.baseline}.`,
                ...(m.survived.length ? ["Not caught (the tests still passed with the bug in):", ...m.survived.map((s) => `- \`${s.file}:${s.line}\` \`${s.from}\` → \`${s.to}\``)] : []),
              ]
            : []),
        ],
        failed > 0 || (m?.survived.length ?? 0) > 0 || m?.baseline === "failed",
      ),
    );
  }

  if (packet.reviews?.length) {
    const ROLE = { security: "Security", "side-effects": "Side effects", "test-strength": "Test strength" } as const;
    const blocking = packet.reviews.flatMap((r) => r.findings.filter((f) => f.severity === "blocking")).length;
    lines.push(
      ...fold(
        `<b>Specialist reviews</b>: ${packet.reviews.map((r) => `${ROLE[r.role]} (${r.findings.length})`).join(" · ")}${blocking ? ` · ${blocking} blocking` : ""}`,
        packet.reviews.flatMap((r) => [
          `**${ROLE[r.role]}**${r.reused ? " (reused from the previous run; nothing blocking then)" : ""}${r.findings.length ? "" : ": nothing found"}${
            r.votes ? ` · risk calls from ${r.votes.length} independent seats: ${r.votes.map((v) => v.tier).join(", ")} → **${r.votes.map((v) => v.tier).reduce((a, b) => (["low", "medium", "high"].indexOf(b) > ["low", "medium", "high"].indexOf(a) ? b : a))}** (strictest)` : ""
          }`,
          ...r.findings.map((f) => `- \`${f.id}\` ${f.severity === "blocking" ? "⛔ " : ""}${f.text}`),
          "",
        ]),
        blocking > 0,
      ),
    );
  }

  if (packet.suggestedTests?.length || packet.manualChecks?.length) {
    const tests = packet.suggestedTests ?? [];
    lines.push(
      ...fold(
        `<b>Missing tests</b>: ${tests.length} drafted${packet.manualChecks?.length ? ` · ${plural(packet.manualChecks.length, "manual check")}` : ""}`,
        [
          ...(tests.length ? [`**Missing tests:** ${tests.length} drafted for unproven criteria. They are not evidence until they run and pass.`, ""] : []),
          ...tests.flatMap((t, i) => [
            `<details><summary><code>T${i + 1}</code> ${t.criterionIds.join(", ")} · <code>${t.path}</code> — ${html(t.note)}</summary>`,
            "",
            "```" + (t.path.split(".").pop() ?? ""),
            t.code.trimEnd(),
            "```",
            "",
            "</details>",
            "",
          ]),
          ...(packet.manualChecks?.length ? ["**Manual checks:**", ...packet.manualChecks.map((m) => `- **${m.criterionId}:** ${m.steps.replace(/\n/g, " ")}`)] : []),
        ],
      ),
    );
  }

  const checked = packet.checks ? ` · checked by the verifier${packet.checks.roles.length ? ` + ${packet.checks.roles.join(", ")}` : ""} (${packet.checks.reason})` : "";
  const tokens = packet.cost ? ` · ${packet.cost.inputTokens.toLocaleString("en-US")} in / ${packet.cost.outputTokens.toLocaleString("en-US")} out tokens` : "";
  lines.push(`<sub>Vouch ${packet.vouch} · contract \`${packet.contractId}\` · verifier ${packet.verifier.model}${checked}${tokens}</sub>`);
  return lines.join("\n");
}

/** Look up a finding by the id shown in the packet: AC1 (criterion), R1 (risk), S1 (computed signal), T1 (drafted test), X1/E1/W1 (specialist reviews). */
export function findingById(packet: ProofPacket, id: string): { kind: "criterion" | "risk" | "signal" | "test" | "review"; text: string } | undefined {
  const review = packet.reviews?.flatMap((r) => r.findings).find((f) => f.id.toLowerCase() === id.trim().toLowerCase());
  if (review) return { kind: "review", text: review.text };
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
