/**
 * The Agent Skill `vouch hook install` writes into a project: how a coding agent should work
 * with Vouch. Kept as process, not implementation detail, so it stays valid as Vouch changes.
 */
export const VOUCH_SKILL = `---
name: vouch
description: Work to this repository's Intent Contracts and prove the work with Vouch. Use before starting any change in a repository that has a .vouch/ folder, and before saying a change is done.
---

# Working with Vouch

This repository uses Vouch: each piece of work has an Intent Contract in \`.vouch/intents/\` that says what must be true when it's done, and an independent verifier checks the change against it. You don't grade your own work; the Proof Packet does.

## Before you start

1. Read the contract with the \`vouch_get_contract\` tool (or \`vouch verify --help\` and the file itself). Note the criteria, the scope you may change, and the person's request in their own words.
2. If the criteria and the person's words seem to disagree, ask the person. Don't pick one yourself.
3. If there's no contract for this work, draft one with \`vouch_draft_contract\` (or \`vouch new\`) and ask the person to confirm it before you start.
4. If the contract has lanes, work in one lane at a time and touch only its files.

## While you work

- For every criterion, add or change a test in this change that would fail if the criterion were broken. Implementation code alone never proves a criterion.
- Stay inside the contract's scope. Call \`vouch_check_scope\` (no model call) to check as you go.
- Never edit the contract, \`.vouch/policy.yml\` or the conventions to make the work pass: Vouch reads them from the target branch, and editing them only flags your change for review.

## Before you say you're done

1. Run \`vouch_verify\` (or \`vouch verify\`). Show the person the Proof Packet as it is.
2. Fix what it reports: unproven or weak criteria, files outside scope, blocking findings (\`X1\`, \`W1\`…).
3. Check again with \`recheck: true\` (\`vouch verify --recheck\`): it re-runs only the reviewers that found something blocking.
4. A Stop hook may run Vouch when you finish and send you back with its findings, for up to 3 rounds. Treat its message as the next task, not as an error.

Don't describe the work as verified yourself. If the packet still has open findings after you've tried, say so plainly and leave the decision to the person.
`;

/** Cursor rule with the same guidance, for agents that read .cursor/rules rather than skills. */
export const VOUCH_CURSOR_RULE = `---
description: Work to this repository's Vouch Intent Contracts and prove the work with Vouch before saying a change is done.
alwaysApply: true
---

${VOUCH_SKILL.replace(/^---[\s\S]*?---\n\n/, "")}`;
