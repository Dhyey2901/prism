import { NextRequest, NextResponse } from "next/server";
import { generateText, APICallError } from "ai";
import { groq } from "@ai-sdk/groq";
import { buildAnalysisPrompt } from "@/lib/prompt";
import { validateDatasetSummary, validateAnalysisResult } from "@/lib/validate";
import { rateLimit, getClientKey } from "@/lib/rate-limit";
import { findContradictions, repairContradictions } from "@/lib/consistency";

// A real DatasetSummary (20 sample rows + column metadata) is a few KB.
// Anything near this cap means raw data is being sent — reject it.
const MAX_BODY_BYTES = 256 * 1024;

// gpt-oss models spend part of maxOutputTokens on hidden "reasoning" tokens
// before the visible answer — a low cap here was leaving too few tokens for
// a chart-heavy JSON response and truncating it mid-object, which is what
// the client's "AI returned an incomplete response" error was actually
// seeing (finishReason "length", not a malformed model). This was true of
// Gemini too — the fix carries over.
const MAX_OUTPUT_TOKENS = 8192;

// Two retries (3 attempts total) — cheap insurance against the occasional
// MAX_TOKENS cutoff or non-JSON reply, and against a provider overload spike
// that outlasts a single backoff wait (a 2-attempt budget with one 8s wait
// was still losing to spikes longer than ~8s — see OVERLOAD_BACKOFF_MS),
// without silently retrying forever on a real, persistent failure.
const MAX_ATTEMPTS = 3;

// Bounds a single generateText call so a hung attempt fails fast and moves
// to the retry instead of silently eating the whole request budget.
const PER_ATTEMPT_TIMEOUT_MS = 50_000;

// A 429/503 from the provider is usually transient but retrying it
// back-to-back (the default, with no wait) just hits the same overload
// again — confirmed on Gemini via prod logs, and the same shape of error
// (shared free-tier capacity) applies to Groq. The wait grows with each
// attempt (8s, then 16s) since a spike that survives the first wait is
// likely to need longer than the same wait again. A message naming an
// hours/days-long retry delay (a hard quota reset, not a capacity blip)
// won't recover within this request, so don't burn a later attempt's
// timeout waiting on it.
const OVERLOAD_BACKOFF_MS = 8000;

function classifyApiFailure(e: unknown): { retryableOverload: boolean; unrecoverable: boolean } {
  if (!APICallError.isInstance(e)) return { retryableOverload: false, unrecoverable: false };
  if (/\b\d+\s*(hour|hours|day|days)\b/i.test(e.message)) {
    return { retryableOverload: false, unrecoverable: true };
  }
  return { retryableOverload: e.statusCode === 429 || e.statusCode === 503, unrecoverable: false };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function stripFences(text: string): string {
  return text
    .replace(/^```(?:json)?\s*/m, "")
    .replace(/\s*```\s*$/m, "")
    .trim();
}

export async function POST(req: NextRequest) {
  const limit = await rateLimit(getClientKey(req));
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many requests — try again in a few minutes." },
      {
        status: 429,
        headers: { "Retry-After": String(limit.retryAfterSeconds) },
      }
    );
  }

  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return NextResponse.json({ error: "Unreadable request body" }, { status: 400 });
  }

  if (raw.length > MAX_BODY_BYTES) {
    return NextResponse.json(
      { error: "Request body too large — send a dataset summary, not raw data." },
      { status: 413 }
    );
  }

  let dataset;
  let focusText: string | undefined;
  try {
    const body = JSON.parse(raw) as Record<string, unknown>;
    focusText =
      typeof body.focusText === "string" && body.focusText.trim()
        ? body.focusText.trim().slice(0, 500)
        : undefined;
    dataset = validateDatasetSummary(body);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Invalid request body";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const prompt = buildAnalysisPrompt(dataset, focusText);

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const { text, finishReason, usage } = await generateText({
        model: groq("openai/gpt-oss-120b"),
        prompt,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        providerOptions: {
          groq: { reasoningEffort: "low", reasoningFormat: "hidden" },
        },
        // generateText's own default (maxRetries: 2, i.e. 3 attempts) was
        // stacking with our retry loop — up to 6 real provider calls with no
        // per-call time bound, which is what was turning into 50s+ total
        // latency and occasional timeouts. We already retry at this level,
        // so let each individual attempt fail fast instead.
        maxRetries: 0,
        timeout: PER_ATTEMPT_TIMEOUT_MS,
      });

      if (finishReason !== "stop") {
        console.warn(
          `[/api/analyze] attempt ${attempt}/${MAX_ATTEMPTS} finished with reason "${finishReason}"`,
          { usage }
        );
      }

      // Validate before committing to this attempt — a truncated or
      // malformed response should trigger the retry below, not reach the
      // client as a stream it can't parse.
      const json = stripFences(text);
      const result = validateAnalysisResult(JSON.parse(json));

      // The model occasionally claims a column "never declined" when the
      // facts computed in code say it did. A retry costs another 25–35s
      // and often repeats the claim, so swap the false sentence for the
      // computed fact instead.
      const contradictions = findContradictions(result, dataset.keyMetrics);
      let body = text;
      if (contradictions.length > 0) {
        console.warn("[/api/analyze] replaced claims that contradict computed facts", contradictions);
        body = JSON.stringify(repairContradictions(result, dataset.keyMetrics));
      }

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(body));
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    } catch (e) {
      const level = attempt < MAX_ATTEMPTS ? console.warn : console.error;
      level(`[/api/analyze] attempt ${attempt}/${MAX_ATTEMPTS} failed`, e);

      const { retryableOverload, unrecoverable } = classifyApiFailure(e);
      if (unrecoverable) break; // won't recover within this request
      if (attempt < MAX_ATTEMPTS && retryableOverload) {
        await sleep(OVERLOAD_BACKOFF_MS * attempt);
      }
    }
  }

  return NextResponse.json(
    { error: "Analysis failed after retrying. Try again in a moment." },
    { status: 502 }
  );
}
