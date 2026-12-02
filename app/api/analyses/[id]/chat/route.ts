import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { streamText } from "ai";
import { groq } from "@ai-sdk/groq";
import { getAnalysisById, getMessages, createMessage } from "@/lib/db";
import { buildChatSystemPrompt } from "@/lib/prompt";
import type { ModelMessage } from "ai";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: RouteContext) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  try {
    const analysis = await getAnalysisById(id);
    if (!analysis) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (analysis.userId !== userId) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const messages = await getMessages(id);
    return NextResponse.json(messages);
  } catch (err) {
    console.error("[GET /api/analyses/[id]/chat]", err);
    return NextResponse.json({ error: "Failed to load messages" }, { status: 500 });
  }
}

export async function POST(req: Request, { params }: RouteContext) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  try {
    const analysis = await getAnalysisById(id);
    if (!analysis) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (analysis.userId !== userId) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const body = (await req.json()) as { message?: string };
    const userMessage = body.message?.trim();
    if (!userMessage) return NextResponse.json({ error: "Message required" }, { status: 400 });

    await createMessage(id, userId, "user", userMessage);

    const history = await getMessages(id);
    const aiMessages: ModelMessage[] = history.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const result = streamText({
      model: groq("openai/gpt-oss-120b"),
      system: buildChatSystemPrompt(analysis.filename, analysis.result),
      messages: aiMessages,
      // Chat replies are short (2-4 sentences per the system prompt), so
      // truncation is unlikely, but cap reasoning effort anyway for
      // consistency with /api/analyze — see the comment there for why it
      // matters.
      providerOptions: {
        groq: { reasoningEffort: "low", reasoningFormat: "hidden" },
      },
      // No outer retry loop here (unlike /api/analyze), so this keeps the
      // SDK's own default retries but still bounds total latency.
      timeout: 50_000,
      onFinish: async ({ text, finishReason }) => {
        if (finishReason !== "stop") {
          console.warn(`[POST /api/analyses/${id}/chat] finished with reason "${finishReason}"`);
        }
        await createMessage(id, userId, "assistant", text);
      },
    });

    return result.toTextStreamResponse();
  } catch (err) {
    console.error("[POST /api/analyses/[id]/chat]", err);
    return NextResponse.json({ error: "Chat failed. Try again." }, { status: 500 });
  }
}
