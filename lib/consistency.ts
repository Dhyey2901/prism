import type { AnalysisResult, KeyMetric } from "@/types";

// Checks the model's prose against the facts computed in code. The prompt
// already hands the model a "Down periods in X" fact for every numeric
// column, but it still sometimes writes "no month showing a decline" about a
// column that dipped three times. These helpers catch that one class of
// contradiction: a claim that a column never fell, when the computed facts
// say it did.

const NO_DECLINE_CLAIM =
  /\b(no|never|not (?:a|one|a single)|without (?:a|any)?)\b[^.;!?]{0,40}?\b(declin\w*|dips?|dipped|drops?|dropped|decreas\w*|fall\w*|fell|downturns?)\b/i;
const EVERY_PERIOD_UP_CLAIM =
  /\b(every|each)\s+(single\s+)?(month|period|quarter|week|year|day)\b[^.;!?]{0,30}?\b(grew|rose|increas\w*|gain\w*|climb\w*|went up)\b|\b(grew|rose|increased|climbed)\s+(every|each)\s+(single\s+)?(month|period|quarter|week|year|day)\b/i;

interface DownFact {
  column: string;
  count: number;
  formatted: string;
}

function normalise(s: string): string {
  return s.toLowerCase().replace(/[_-]+/g, " ").trim();
}

// "customers" should match "customer growth"; "churn_rate" should match
// "churn rate". Drop a trailing plural "s" for the match.
function stem(column: string): string {
  const n = normalise(column);
  return /[^s]s$/.test(n) ? n.slice(0, -1) : n;
}

function downFacts(keyMetrics: KeyMetric[]): DownFact[] {
  return keyMetrics
    .filter((m) => m.label.startsWith("Down periods in ") && m.value > 0)
    .map((m) => ({
      column: m.label.slice("Down periods in ".length),
      count: m.value,
      formatted: m.formatted,
    }));
}

function splitSentences(text: string): string[] {
  return text.match(/[^.!?]+[.!?]*/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
}

function claimsNoDecline(sentence: string): boolean {
  return NO_DECLINE_CLAIM.test(sentence) || EVERY_PERIOD_UP_CLAIM.test(sentence);
}

function mentions(sentence: string, fact: DownFact): boolean {
  return normalise(sentence).includes(stem(fact.column));
}

export interface Contradiction {
  where: string; // e.g. "summary", "insights[2]", "charts[1].insight"
  sentence: string;
  column: string;
  fact: string;
}

function checkText(
  text: string,
  where: string,
  facts: DownFact[],
  chartColumn?: string
): Contradiction[] {
  const found: Contradiction[] = [];
  for (const sentence of splitSentences(text)) {
    if (!claimsNoDecline(sentence)) continue;
    // A chart caption is about the chart's own y column even when it
    // doesn't name it; other text has to name the column.
    const fact =
      facts.find((f) => mentions(sentence, f)) ??
      (chartColumn ? facts.find((f) => stem(f.column) === stem(chartColumn)) : undefined);
    if (fact) found.push({ where, sentence, column: fact.column, fact: fact.formatted });
  }
  return found;
}

export function findContradictions(result: AnalysisResult, keyMetrics: KeyMetric[]): Contradiction[] {
  const facts = downFacts(keyMetrics);
  if (facts.length === 0) return [];

  return [
    ...checkText(result.summary, "summary", facts),
    ...result.insights.flatMap((t, i) => checkText(t, `insights[${i}]`, facts)),
    ...result.charts.flatMap((c, i) => checkText(c.insight, `charts[${i}].insight`, facts, c.y_key)),
  ];
}

function capitalise(s: string): string {
  return s.length === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1);
}

// Last resort when retries still contradict the facts: swap each offending
// sentence for the computed fact, so the user never sees a false claim.
export function repairContradictions(result: AnalysisResult, keyMetrics: KeyMetric[]): AnalysisResult {
  const contradictions = findContradictions(result, keyMetrics);
  if (contradictions.length === 0) return result;

  const fix = (text: string, where: string): string =>
    contradictions
      .filter((c) => c.where === where)
      .reduce(
        (t, c) => t.replace(c.sentence, `${capitalise(normalise(c.column))}: ${c.fact}.`),
        text
      );

  return {
    ...result,
    summary: fix(result.summary, "summary"),
    insights: result.insights.map((t, i) => fix(t, `insights[${i}]`)),
    charts: result.charts.map((c, i) => ({ ...c, insight: fix(c.insight, `charts[${i}].insight`) })),
  };
}
