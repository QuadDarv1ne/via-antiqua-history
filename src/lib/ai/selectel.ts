// Клиент Selectel AI Router (OpenAI-compatible /v1/chat/completions).
// Модель по умолчанию — лёгкая GLM 5.3 Flash: дешёвая, с поддержкой
// tool calling и reasoning; для «курирования» по сайту этого достаточно.
// Актуальные модели и цены: см. selectel-ai.cfg.

export const SELECTEL_AI_BASE_URL =
  process.env.SELECTEL_AI_BASE_URL || "https://api.selectel.ru/aig/v1";

export const SELECTEL_AI_MODEL =
  process.env.SELECTEL_AI_MODEL || "z-ai/glm-5.3-flash";

const CHAT_TIMEOUT_MS = 60_000;

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface ChatCompletionResult {
  content: string;
  model: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export function isSelectelAiConfigured(): boolean {
  return Boolean(process.env.SELECTEL_AI_API_KEY);
}

interface RawChoice {
  message?: { role?: string; content?: string | null };
  finish_reason?: string;
}

interface RawResponse {
  model?: string;
  choices?: RawChoice[];
  usage?: ChatCompletionResult["usage"];
  error?: { message?: string };
}

/**
 * Запрос к chat/completions. Бросает Error с понятным сообщением при
 * конфигурационной ошибке, таймауте или не-2xx ответе роутера.
 */
export async function createChatCompletion(
  messages: ChatMessage[],
  opts: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  } = {},
): Promise<ChatCompletionResult> {
  const apiKey = process.env.SELECTEL_AI_API_KEY;
  if (!apiKey) {
    throw new Error("SELECTEL_AI_API_KEY is not configured");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
  // Внешний signal (от запроса клиента) тоже прерывает fetch
  const onOuterAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    const res = await fetch(`${SELECTEL_AI_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: SELECTEL_AI_MODEL,
        messages,
        temperature: opts.temperature ?? 0.6,
        max_tokens: opts.maxTokens ?? 1024,
        stream: false,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let detail = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text) as RawResponse;
        detail = parsed.error?.message ?? detail;
      } catch {
        // не JSON — оставляем сырой текст
      }
      throw new Error(
        `Selectel AI Router error ${res.status}: ${detail || "unknown"}`,
      );
    }

    const data = (await res.json()) as RawResponse;
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
      throw new Error("Selectel AI Router: пустой ответ модели");
    }

    return {
      content,
      model: data.model ?? SELECTEL_AI_MODEL,
      usage: data.usage,
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      const outer = opts.signal;
      throw outer?.aborted
        ? new Error("Запрос отменён клиентом")
        : new Error("Таймаут запроса к ИИ (60 c)");
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}
