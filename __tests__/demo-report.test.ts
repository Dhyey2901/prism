import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildSummary } from "@/lib/stats";
import { findContradictions } from "@/lib/consistency";
import { demoReport } from "@/lib/demo-report";

// The demo report is hand-written, so nothing at runtime checks it. Run it
// through the same contradiction check the live analysis gets.
function loadSample(): Record<string, unknown>[] {
  const [header, ...lines] = readFileSync(join(process.cwd(), "public/sample.csv"), "utf8")
    .trim()
    .split("\n");
  const cols = header.split(",");
  return lines.map((line) => {
    const cells = line.split(",");
    return Object.fromEntries(cols.map((c, i) => [c, i === 0 ? cells[i] : Number(cells[i])]));
  });
}

describe("demo report", () => {
  it("makes no claim that contradicts the computed facts for sample.csv", () => {
    const { keyMetrics } = buildSummary(loadSample(), "sample.csv", 1000);
    expect(findContradictions(demoReport, keyMetrics)).toEqual([]);
  });

  it("does not call a Jan-to-Dec comparison year-over-year", () => {
    const text = [demoReport.summary, ...demoReport.insights, ...demoReport.charts.map((c) => c.insight)].join(" ");
    expect(text).not.toMatch(/year-over-year/i);
  });
});
