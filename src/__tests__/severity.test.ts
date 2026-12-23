import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { summarizeFindings } from "../utils/severity.ts";
import type { Finding } from "../core/types.ts";

describe("summarizeFindings", () => {
  it("fails when any high finding is present", () => {
    const findings: Finding[] = [
      {
        id: "a",
        severity: "high",
        category: "runtime",
        title: "Broken",
        detail: "Bad",
        recommendation: "Fix"
      }
    ];

    expect(summarizeFindings(findings).status).toBe("fail");
  });

  it("passes with no findings", () => {
    expect(summarizeFindings([]).status).toBe("pass");
  });
});
