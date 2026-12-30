import { describe, it, expect } from "vitest";
import { findContradictions, repairContradictions } from "@/lib/consistency";
import type { AnalysisResult, KeyMetric } from "@/types";

const keyMetrics: KeyMetric[] = [
  {
    label: "Down periods in customers",
    value: 3,
    formatted: "3 of 11 period-over-period moves declined: Feb 2024, May 2024, Aug 2024",
  },
  { label: "Down periods in revenue", value: 0, formatted: "0 of 11 period-over-period moves declined" },
];

function result(overrides: Partial<AnalysisResult> = {}): AnalysisResult {
  return {
    summary: "Revenue grew steadily across the year.",
    insights: ["Churn fell by half."],
    charts: [
      {
        type: "line",
        title: "Customer Growth",
        x_key: "month",
        y_key: "customers",
        data: [],
        insight: "Customer growth was consistent, with no month showing a decline.",
      },
    ],
    recommendations: [],
    ...overrides,
  };
}

describe("findContradictions", () => {
  it("flags a chart caption that claims no decline when the column dipped", () => {
    const found = findContradictions(result(), keyMetrics);
    expect(found).toHaveLength(1);
    expect(found[0].where).toBe("charts[0].insight");
    expect(found[0].column).toBe("customers");
  });

  it("flags 'grew every month' in an insight that names the column", () => {
    const found = findContradictions(result({ insights: ["Customers grew every month."] }), keyMetrics);
    expect(found.map((f) => f.where)).toContain("insights[0]");
  });

  it("ignores no-decline claims about columns that really never fell", () => {
    const r = result({
      summary: "Revenue never declined during the year.",
      charts: [],
    });
    expect(findContradictions(r, keyMetrics)).toHaveLength(0);
  });

  it("ignores ordinary sentences", () => {
    const r = result({ charts: [{ ...result().charts[0], insight: "Customers rose 44% overall." }] });
    expect(findContradictions(r, keyMetrics)).toHaveLength(0);
  });
});

describe("repairContradictions", () => {
  it("replaces the false sentence with the computed fact and keeps the rest", () => {
    const r = result({
      charts: [
        {
          ...result().charts[0],
          insight: "Customers rose 44% overall. Customer growth was consistent, with no month showing a decline.",
        },
      ],
    });
    const fixed = repairContradictions(r, keyMetrics);
    expect(fixed.charts[0].insight).toContain("Customers rose 44% overall.");
    expect(fixed.charts[0].insight).toContain("3 of 11 period-over-period moves declined");
    expect(fixed.charts[0].insight).not.toContain("no month showing a decline");
    expect(fixed.summary).toBe(r.summary);
  });

  it("returns the result unchanged when there is nothing to fix", () => {
    const r = result({ charts: [] });
    expect(repairContradictions(r, keyMetrics)).toBe(r);
  });
});
