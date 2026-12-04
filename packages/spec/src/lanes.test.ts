import { describe, expect, it } from "vitest";
import { parseContract, serializeContract } from "./contract.ts";
import { checkLanes, overlappingLanes } from "./scope.ts";

const LANED = `---
vouch: "0.1"
id: 9-checkout
title: Faster checkout
intent: Checkout takes one page instead of three.
risk: medium
scope:
  allow: [web/**, api/**, docs/**]
  deny: []
criteria:
  - id: AC1
    text: The checkout page submits in one request.
  - id: AC2
    text: The API accepts the combined payload.
  - id: AC3
    text: The docs describe the new flow.
lanes:
  - id: frontend
    allow: [web/**]
    criteria: [AC1]
  - id: backend
    allow: [api/**]
    criteria: [AC2]
  - id: docs
    allow: [docs/**, web/help/**]
    criteria: [AC3]
---
`;

describe("lanes in a contract", () => {
  it("parse, round-trip, and stay optional", () => {
    const c = parseContract(LANED);
    expect(c.lanes!.map((l) => l.id)).toEqual(["frontend", "backend", "docs"]);
    expect(parseContract(serializeContract(c)).lanes).toEqual(c.lanes);
  });

  it("reject duplicate lanes, unknown criteria and a single lane", () => {
    expect(() => parseContract(LANED.replace("id: backend", "id: frontend"))).toThrow(/Duplicate lane ids: frontend/);
    expect(() => parseContract(LANED.replace("criteria: [AC2]", "criteria: [AC9]"))).toThrow(/Lanes name criteria that don't exist: backend: AC9/);
    const one = LANED.slice(0, LANED.indexOf("  - id: backend")) + "---\n";
    expect(() => parseContract(one)).toThrow(/lanes/);
  });

  it("sort the change's files into lanes, flagging files outside every lane and files several lanes claim", () => {
    const c = parseContract(LANED);
    const report = checkLanes(c, ["web/cart.tsx", "api/order.ts", "web/help/checkout.md", "scripts/deploy.sh", "test/order.test.ts"], [
      { id: "AC1", status: "proven" },
      { id: "AC2", status: "weak" },
    ])!;
    expect(report.lanes).toEqual([
      { id: "frontend", files: ["web/cart.tsx", "web/help/checkout.md"], criteria: [{ id: "AC1", status: "proven" }] },
      { id: "backend", files: ["api/order.ts"], criteria: [{ id: "AC2", status: "weak" }] },
      { id: "docs", files: ["web/help/checkout.md"], criteria: [{ id: "AC3", status: "unproven" }] },
    ]);
    expect(report.unlaned).toEqual(["scripts/deploy.sh"]); // the test file isn't counted against the lanes
    expect(report.shared).toEqual([{ file: "web/help/checkout.md", lanes: ["frontend", "docs"] }]);
    expect(checkLanes(parseContract(LANED.slice(0, LANED.indexOf("lanes:")) + "---\n"), ["x"], [])).toBeUndefined();
  });

  it("find tracked files that several lanes claim, before any work starts", () => {
    expect(overlappingLanes(parseContract(LANED), ["web/cart.tsx", "web/help/a.md", "api/x.ts"])).toEqual([{ file: "web/help/a.md", lanes: ["frontend", "docs"] }]);
  });
});
