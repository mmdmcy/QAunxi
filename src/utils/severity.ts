import type { Finding, Severity } from "../core/types.ts";

const order: Record<Severity, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4
};

export function compareSeverity(a: Severity, b: Severity): number {
  return order[b] - order[a];
}

export function summarizeFindings(findings: Finding[]): {
  status: "pass" | "warn" | "fail";
  findingCounts: Record<Severity, number>;
} {
  const findingCounts: Record<Severity, number> = {
    info: 0,
    low: 0,
    medium: 0,
    high: 0,
    critical: 0
  };

  for (const finding of findings) {
    findingCounts[finding.severity] += 1;
  }

  const status =
    findingCounts.critical > 0 || findingCounts.high > 0
      ? "fail"
      : findingCounts.medium > 0 || findingCounts.low > 0
        ? "warn"
        : "pass";

  return { status, findingCounts };
}

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => compareSeverity(a.severity, b.severity));
}
