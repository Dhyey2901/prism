import { describe, it, expect } from "vitest";
import { inferColumnType, buildSummary, isNonAdditiveColumn } from "@/lib/stats";

// ── inferColumnType ───────────────────────────────────────────────────────────

describe("inferColumnType", () => {
  it("returns unknown for empty array", () => {
    expect(inferColumnType([])).toBe("unknown");
  });

  it("returns unknown for all-null values", () => {
    expect(inferColumnType([null, null, undefined, ""])).toBe("unknown");
  });

  it("detects numbers", () => {
    expect(inferColumnType([1, 2, 3])).toBe("number");
    expect(inferColumnType(["100", "200.5", "0"])).toBe("number");
  });

  it("detects numbers with currency/percent formatting", () => {
    expect(inferColumnType(["$1,000", "$2,500"])).toBe("number");
    expect(inferColumnType(["50%", "75%"])).toBe("number");
  });

  it("detects booleans", () => {
    expect(inferColumnType(["true", "false"])).toBe("boolean");
    expect(inferColumnType(["yes", "no"])).toBe("boolean");
    // "1"/"0" are valid numbers so the number check wins — boolean check
    // only applies to non-numeric values like "yes"/"no"/"true"/"false"
    expect(inferColumnType(["1", "0"])).toBe("number");
  });

  it("detects ISO dates", () => {
    expect(inferColumnType(["2024-01-15", "2024-02-20"])).toBe("date");
  });

  it("detects quarter dates", () => {
    expect(inferColumnType(["Q1 2024", "Q2 2024"])).toBe("date");
  });

  it("detects month-year dates", () => {
    expect(inferColumnType(["Jan 2024", "Feb 2024"])).toBe("date");
  });

  it("falls back to string for mixed values", () => {
    expect(inferColumnType(["apple", "123", "banana"])).toBe("string");
  });

  it("returns string for plain text", () => {
    expect(inferColumnType(["New York", "London", "Sydney"])).toBe("string");
  });
});

// ── buildSummary ──────────────────────────────────────────────────────────────

describe("buildSummary", () => {
  it("throws on empty rows", () => {
    expect(() => buildSummary([], "test.csv", 100)).toThrow(/empty/);
  });

  it("returns correct row and column counts", () => {
    const rows = [{ a: 1, b: "x" }, { a: 2, b: "y" }];
    const result = buildSummary(rows, "data.csv", 512);
    expect(result.rowCount).toBe(2);
    expect(result.columnCount).toBe(2);
    expect(result.fileName).toBe("data.csv");
    expect(result.fileSizeBytes).toBe(512);
  });

  it("caps sampleRows at 20", () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ val: i }));
    const result = buildSummary(rows, "big.csv", 1000);
    expect(result.sampleRows).toHaveLength(20);
    expect(result.rowCount).toBe(50);
  });

  it("computes nullCount correctly", () => {
    const rows = [{ a: 1 }, { a: null }, { a: "" }, { a: 3 }];
    const result = buildSummary(rows, "f.csv", 100);
    const col = result.columns[0];
    expect(col.nullCount).toBe(2);
  });

  it("computes uniqueCount correctly", () => {
    const rows = [{ city: "NYC" }, { city: "LA" }, { city: "NYC" }];
    const result = buildSummary(rows, "f.csv", 100);
    expect(result.columns[0].uniqueCount).toBe(2);
  });

  it("assigns a name to blank header columns", () => {
    const rows = [{ "": "value1" }, { "": "value2" }];
    const result = buildSummary(rows, "f.csv", 100);
    expect(result.columns[0].name).toBe("column_1");
  });

  it("converts numeric strings to numbers in sampleRows", () => {
    const rows = [{ revenue: "1000" }, { revenue: "2000" }];
    const result = buildSummary(rows, "f.csv", 100);
    expect(result.sampleRows[0].revenue).toBe(1000);
    expect(typeof result.sampleRows[0].revenue).toBe("number");
  });

  it("infers correct column types", () => {
    const rows = [
      { name: "Alice", age: 30, joined: "2024-01-01", active: "true" },
    ];
    const result = buildSummary(rows, "f.csv", 100);
    const types = Object.fromEntries(result.columns.map((c) => [c.name, c.type]));
    expect(types.name).toBe("string");
    expect(types.age).toBe("number");
    expect(types.joined).toBe("date");
    expect(types.active).toBe("boolean");
  });
});

// ── computeKeyMetrics (via buildSummary) ──────────────────────────────────────

describe("buildSummary key metrics", () => {
  const rows = [
    { month: "Jan", revenue: 100 },
    { month: "Feb", revenue: 90 },
    { month: "Mar", revenue: 130 },
  ];

  it("computes total, average, highest, and lowest", () => {
    const { keyMetrics } = buildSummary(rows, "f.csv", 100);
    const byLabel = Object.fromEntries(keyMetrics.map((m) => [m.label, m]));
    expect(byLabel["Total revenue"].value).toBe(320);
    expect(byLabel["Average revenue"].value).toBeCloseTo(106.67, 1);
    expect(byLabel["Highest revenue"].value).toBe(130);
    expect(byLabel["Highest revenue"].formatted).toContain("Mar");
    expect(byLabel["Lowest revenue"].value).toBe(90);
    expect(byLabel["Lowest revenue"].formatted).toContain("Feb");
  });

  it("finds the largest period-over-period increase and decrease", () => {
    const { keyMetrics } = buildSummary(rows, "f.csv", 100);
    const byLabel = Object.fromEntries(keyMetrics.map((m) => [m.label, m]));
    expect(byLabel["Largest increase in revenue"].value).toBe(40);
    expect(byLabel["Largest increase in revenue"].formatted).toContain("Feb");
    expect(byLabel["Largest increase in revenue"].formatted).toContain("Mar");
    expect(byLabel["Largest decrease in revenue"].value).toBe(-10);
  });

  it("uses the full dataset, not just the capped sample", () => {
    const bigRows = Array.from({ length: 50 }, (_, i) => ({
      idx: `Row ${i}`,
      val: i === 40 ? 10_000 : i, // the biggest value sits past row 20
    }));
    const { keyMetrics } = buildSummary(bigRows, "big.csv", 1000);
    const highest = keyMetrics.find((m) => m.label === "Highest val");
    expect(highest?.value).toBe(10_000);
  });

  it("returns no metrics for datasets with no numeric columns", () => {
    const { keyMetrics } = buildSummary(
      [{ city: "NYC" }, { city: "LA" }],
      "f.csv",
      100
    );
    expect(keyMetrics).toHaveLength(0);
  });

  it("computes start-to-end percentage change", () => {
    const { keyMetrics } = buildSummary(
      [{ month: "Jan", revenue: 100 }, { month: "Dec", revenue: 172 }],
      "f.csv",
      100
    );
    const change = keyMetrics.find((m) => m.label === "Change in revenue (start to end)");
    expect(change?.value).toBeCloseTo(72, 5);
    expect(change?.formatted).toContain("+72.0%");
  });

  it("includes a percentage alongside the largest increase and decrease", () => {
    const { keyMetrics } = buildSummary(rows, "f.csv", 100);
    const byLabel = Object.fromEntries(keyMetrics.map((m) => [m.label, m]));
    expect(byLabel["Largest increase in revenue"].formatted).toMatch(/%\)/);
    expect(byLabel["Largest decrease in revenue"].formatted).toMatch(/%\)/);
  });

  it("surfaces every tied period when the largest increase repeats", () => {
    const tiedRows = [
      { month: "Jan", revenue: 100 },
      { month: "Feb", revenue: 110 },
      { month: "Mar", revenue: 90 },
      { month: "Apr", revenue: 100 },
    ];
    const { keyMetrics } = buildSummary(tiedRows, "f.csv", 100);
    const increase = keyMetrics.find((m) => m.label === "Largest increase in revenue");
    expect(increase?.formatted).toContain("Jan → Feb");
    expect(increase?.formatted).toContain("Mar → Apr");
  });

  it("lists every declining period, not just the single largest drop", () => {
    const dippyRows = [
      { month: "Jan", revenue: 100 },
      { month: "Feb", revenue: 90 },
      { month: "Mar", revenue: 120 },
      { month: "Apr", revenue: 80 },
    ];
    const { keyMetrics } = buildSummary(dippyRows, "f.csv", 100);
    const down = keyMetrics.find((m) => m.label === "Down periods in revenue");
    expect(down?.value).toBe(2);
    expect(down?.formatted).toContain("Feb");
    expect(down?.formatted).toContain("Apr");
  });

  it("computes a ratio against a count-like denominator column", () => {
    const orderRows = [
      { month: "Jan", revenue: 1000, orders: 10 },
      { month: "Feb", revenue: 2200, orders: 20 },
    ];
    const { keyMetrics } = buildSummary(orderRows, "f.csv", 100);
    const perOrder = keyMetrics.find((m) => m.label === "Revenue per order");
    expect(perOrder?.value).toBeCloseTo(106.67, 1);
  });

  it("flags a dataset whose periods fall within a single calendar year", () => {
    const yearRows = [
      { month: "Jan 2024", revenue: 100 },
      { month: "Dec 2024", revenue: 200 },
    ];
    const { keyMetrics } = buildSummary(yearRows, "f.csv", 100);
    const span = keyMetrics.find((m) => m.label === "Time span");
    expect(span?.formatted).toContain("single calendar year");
  });

  it("flags a dataset whose periods span multiple calendar years", () => {
    const yearRows = [
      { month: "Jan 2023", revenue: 100 },
      { month: "Dec 2024", revenue: 200 },
    ];
    const { keyMetrics } = buildSummary(yearRows, "f.csv", 100);
    const span = keyMetrics.find((m) => m.label === "Time span");
    expect(span?.formatted).toContain("spans 2 calendar years");
  });

  it("does not add a time span fact when the label column isn't date-like", () => {
    const { keyMetrics } = buildSummary(rows, "f.csv", 100); // labels are "Jan"/"Feb"/"Mar", no year
    expect(keyMetrics.find((m) => m.label === "Time span")).toBeUndefined();
  });

  it("surfaces the largest % move separately when it differs from the largest absolute move", () => {
    // P1→P2 is +8 off a base of 10 (+80%, the % leader). P2→P3 is +12 off a
    // base of 18 (+66.7%, smaller % but the bigger absolute move).
    const pctRows = [
      { period: "P1", value: 10 },
      { period: "P2", value: 18 },
      { period: "P3", value: 30 },
    ];
    const { keyMetrics } = buildSummary(pctRows, "f.csv", 100);
    const byLabel = Object.fromEntries(keyMetrics.map((m) => [m.label, m]));
    expect(byLabel["Largest increase in value"].value).toBe(12);
    expect(byLabel["Largest increase in value"].formatted).toContain("P2 → P3");
    expect(byLabel["Largest % increase in value"].formatted).toContain("+80.0%");
    expect(byLabel["Largest % increase in value"].formatted).toContain("P1 → P2");
  });

  it("omits the % leader fact when it's the same period as the absolute leader", () => {
    const { keyMetrics } = buildSummary(rows, "f.csv", 100);
    expect(keyMetrics.find((m) => m.label === "Largest % increase in revenue")).toBeUndefined();
  });

  it("formats a small ratio as a rate and shows its start-to-end trend and range", () => {
    const returnRows = [
      { month: "Jan", orders: 1000, returns: 29 },
      { month: "Feb", orders: 1500, returns: 42 },
      { month: "Mar", orders: 2000, returns: 56 },
    ];
    const { keyMetrics } = buildSummary(returnRows, "f.csv", 100);
    const byLabel = Object.fromEntries(keyMetrics.map((m) => [m.label, m]));

    expect(byLabel["Return rate"].formatted).toBe("2.8%");
    expect(byLabel["Return rate (start → end)"].formatted).toBe("2.9% → 2.8%");
    expect(byLabel["Highest return rate"].formatted).toContain("Jan");
    expect(byLabel["Lowest return rate"].formatted).toContain("Feb");
  });

  it("formats a large ratio as a per-unit amount, not a percentage", () => {
    const orderRows = [
      { month: "Jan", orders: 10, revenue: 1000 },
      { month: "Feb", orders: 20, revenue: 2200 },
    ];
    const { keyMetrics } = buildSummary(orderRows, "f.csv", 100);
    const perOrder = keyMetrics.find((m) => m.label === "Revenue per order");
    expect(perOrder?.formatted).not.toContain("%");
  });

  it("computes an explicit range fact for a plain numeric column", () => {
    const { keyMetrics } = buildSummary(rows, "f.csv", 100); // Jan 100, Feb 90, Mar 130
    const range = keyMetrics.find((m) => m.label === "Range in revenue");
    expect(range?.value).toBe(40);
    expect(range?.formatted).toBe("90–130 (spread of 40)");
  });

  it("computes an explicit range fact for a rate, even when start and end are close", () => {
    // Start (2.9%) and end (2.8%) are nearly identical, but the rate swung
    // through 2.8% in between too — the range fact should still show up.
    const returnRows = [
      { month: "Jan", orders: 1000, returns: 29 },
      { month: "Feb", orders: 1500, returns: 42 },
      { month: "Mar", orders: 2000, returns: 56 },
    ];
    const { keyMetrics } = buildSummary(returnRows, "f.csv", 100);
    const range = keyMetrics.find((m) => m.label === "Return rate range");
    expect(range?.formatted).toBe("2.8%–2.9% (spread of 0.1%)");
  });
});

// ── Rate-like columns (non-additive) ──────────────────────────────────────────

describe("rate-like columns", () => {
  const rows = [
    { month: "Jan", customers: 1240, churn_rate: 2.1 },
    { month: "Feb", customers: 1198, churn_rate: 2.4 },
    { month: "Mar", customers: 1345, churn_rate: 1.8 },
  ];

  it("detects rate, margin and average columns but not plain counts", () => {
    expect(isNonAdditiveColumn("churn_rate")).toBe(true);
    expect(isNonAdditiveColumn("profit margin")).toBe(true);
    expect(isNonAdditiveColumn("growthRate")).toBe(true);
    expect(isNonAdditiveColumn("avg_order_value")).toBe(true);
    expect(isNonAdditiveColumn("returns %")).toBe(true);
    expect(isNonAdditiveColumn("revenue")).toBe(false);
    expect(isNonAdditiveColumn("customers")).toBe(false);
    expect(isNonAdditiveColumn("accurate")).toBe(false);
    expect(isNonAdditiveColumn("corporate_sales")).toBe(false);
  });

  it("does not sum a rate column", () => {
    const { keyMetrics } = buildSummary(rows, "f.csv", 100);
    const labels = keyMetrics.map((m) => m.label);
    expect(labels).not.toContain("Total churn_rate");
    expect(labels).toContain("Average churn_rate");
    expect(labels).toContain("Total customers");
  });

  it("does not divide a rate column by a count", () => {
    const { keyMetrics } = buildSummary(rows, "f.csv", 100);
    expect(keyMetrics.some((m) => /churn_rate rate|churn_rate per/i.test(m.label))).toBe(false);
  });
});
