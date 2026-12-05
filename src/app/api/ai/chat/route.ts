import { NextRequest } from "next/server";
import { getSession } from "@/lib/auth/utils";
import { apiOk, apiError } from "@/lib/auth/api-response";
import { checkRateLimit, rateLimitResponse } from "@/lib/auth/rate-limit";
import { getClientIp } from "@/lib/auth/get-ip";
import { readJsonBody } from "@/lib/auth/request";
import {
  createChatCompletion,
  isSelectelAiConfigured,
  type ChatMessage,
} from "@/lib/ai/selectel";
import {
  CURATOR_SYSTEM_PROMPT,
  MAX_HISTORY_MESSAGES,
  MAX_MESSAGE_LENGTH,
} from "@/lib/ai/curator";

// Диалог с моделью сам по себе не быстрый; лимит умеренный, чтобы
// чат нельзя было использовать как бесплатный генератор трафика к роутеру
const RATE_LIMIT = { windowMs: 60 * 1000, max: 12 };

const MAX_TOKENS = 700;

interface IncomingMessage {
  role: string;
  content: string;
}

function sanitizeHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(-MAX_HISTORY_MESSAGES)
    .filter(
      (m): m is IncomingMessage =>
        typeof m === "object" &&
        m !== null &&
        ((m as IncomingMessage).role === "user" ||
          (m as IncomingMessage).role === "assistant") &&
        typeof (m as IncomingMessage).content === "string" &&
        (m as IncomingMessage).content.trim().length > 0,
    )
    .map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content.slice(0, MAX_MESSAGE_LENGTH),
    }));
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return apiError("Не авторизован", 401);
    }

    const ip = getClientIp(req);
    const rl = checkRateLimit(`ai-chat:${ip}:${session.userId}`, RATE_LIMIT);
    if (!rl.allowed) {
      return rateLimitResponse(rl.resetMs);
    }

    const body = await readJsonBody(req);
    const message =
      typeof body?.message === "string" ? body.message.trim() : "";
    if (!message || message.length > MAX_MESSAGE_LENGTH) {
      return apiError(
        `Сообщение должно быть непустым и не длиннее ${MAX_MESSAGE_LENGTH} символов`,
        400,
      );
    }

    if (!isSelectelAiConfigured()) {
      return apiError("ИИ-куратор временно недоступен", 503);
    }

    const history = sanitizeHistory(body?.history);

    const completion = await createChatCompletion(
      [
        { role: "system", content: CURATOR_SYSTEM_PROMPT },
        ...history,
        { role: "user", content: message },
      ],
      { maxTokens: MAX_TOKENS, signal: req.signal },
    );

    return apiOk({
      reply: completion.content,
      model: completion.model,
      usage: completion.usage ?? null,
    });
  } catch (err) {
    console.error("AI chat POST error:", err);
    const text = err instanceof Error ? err.message : "";
    // Ошибку конфигурации/роутера показываем как «недоступен», не раскрывая
    // внутренности; таймаут и отмена — отдельные понятные сообщения
    if (text.includes("Таймаут")) {
      return apiError("ИИ не успел ответить, попробуйте ещё раз", 504);
    }
    if (text.includes("отменён")) {
      return apiError("Запрос отменён", 499);
    }
    return apiError("ИИ-куратор временно недоступен", 503);
  }
}
