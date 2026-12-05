import { describe, expect, it } from "vitest";
import { closest, editDistance } from "./typos.ts";

describe("closest", () => {
  const commands = ["doctor", "init", "new", "verify", "refine", "check", "feedback", "learn", "rank", "ledger", "mcp"];

  it("counts a swap of neighbours as one edit", () => {
    expect(editDistance("verfiy", "verify")).toBe(1);
    expect(editDistance("", "abc")).toBe(3);
  });

  it("finds the meant word from a typo or a unique prefix", () => {
    expect(closest("verfy", commands)).toBe("verify");
    expect(closest("Verify", commands)).toBe("verify");
    expect(closest("ver", commands)).toBe("verify");
    expect(closest("docter", commands)).toBe("doctor");
    expect(closest("fial-on", ["fail-on", "base"])).toBe("fail-on");
  });

  it("stays quiet when nothing is close or a prefix is ambiguous", () => {
    expect(closest("deploy", commands)).toBeUndefined();
    expect(closest("le", commands)).toBeUndefined(); // learn or ledger
    expect(closest("", commands)).toBeUndefined();
  });
});
