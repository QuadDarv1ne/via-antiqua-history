// Универсальный клиент чата с LLM (OpenAI-compatible /v1/chat/completions)
// с fallback-цепочкой провайдеров.
//
// Цепочка (в порядке приоритета):
//   1. LLM_API_KEY (или SELECTEL_AI_API_KEY) — Selectel AI Router / Ollama /
//      любой OpenAI-совместимый провайдер через LLM_BASE_URL/LLM_MODEL;
//   2. Pollinations (https://text.pollinations.ai/openai) — бесплатный
//      keyless-провайдер, всегда в конце цепочки: чат работает из коробки,
//      даже если ни один ключ не задан.
//
// Если ключевой провайдер недоступен (ошибка/таймаут), запрос автоматически
// уходит в Pollinations — чат не «падает», пока бесплатный сервис полежит.
//
// Переменные окружения:
//   LLM_BASE_URL  — базовый URL ключевого провайдера
//                   (по умолчанию Selectel AI Router);
//   LLM_API_KEY   — ключ провайдера. Для Selectel допускается
//                   SELECTEL_AI_API_KEY (обратная совместимость);
//   LLM_MODEL     — модель (по умолчанию лёгкая z-ai/glm-5.3-flash).
//
// Актуальные модели и цены Selectel: см. selectel-ai.cfg.

export const LLM_BASE_URL = (
  process.env.LLM_BASE_URL || "https://api.selectel.ru/aig/v1"
).replace(/\/+$/, "");

export const LLM_MODEL =
  process.env.LLM_MODEL || "z-ai/glm-5.3-flash";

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

/** Колбэк стриминга: вызывается на каждый инкремент текста ответа. */
export type StreamChunkCallback = (chunk: string) => void;

export function isLlmConfigured(): boolean {
  // Ключи опциональны: без них чат работает через keyless-Pollinations
  return true;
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

/** Событие SSE-стрима OpenAI-совместимого API. */
interface RawStreamEvent {
  model?: string;
  choices?: Array<{
    delta?: { role?: string; content?: string | null };
    finish_reason?: string | null;
  }>;
  error?: { message?: string };
}

/**
 * Запрос к ключевому провайдеру (LLM_API_KEY / SELECTEL_AI_API_KEY).
 * Бросает Error с понятным сообщением при конфигурационной ошибке,
 * таймауте или не-2xx ответе провайдера.
 */
async function keyedProviderRequest(
  messages: ChatMessage[],
  apiKey: string,
  opts: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  },
): Promise<ChatCompletionResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
  // Внешний signal (от запроса клиента) тоже прерывает fetch
  const onOuterAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: LLM_MODEL,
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
      throw new Error(`LLM API error ${res.status}: ${detail || "unknown"}`);
    }

    const data = (await res.json()) as RawResponse;
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
      throw new Error("LLM API: пустой ответ модели");
    }

    return {
      content,
      model: data.model ?? LLM_MODEL,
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

/**
 * Keyless-провайдер Pollinations — бесплатный OpenAI-совместимый API
 * без регистрации. Резервная цепочка: чат работает даже без ключей.
 */
async function pollinationsRequest(
  messages: ChatMessage[],
  opts: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  },
): Promise<ChatCompletionResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
  const onOuterAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    const res = await fetch("https://text.pollinations.ai/openai", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        // «openai» — быстрая лёгкая модель Pollinations, достаточная для куратора
        model: "openai",
        messages,
        temperature: opts.temperature ?? 0.6,
        // Некоторые бэкенды Pollinations не принимают max_tokens —
        // мягкое ограничение через подсказку в последнем сообщении
        max_tokens: opts.maxTokens,
        referrer: "via-antiqua-history",
        stream: false,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Pollinations error ${res.status}: ${text.slice(0, 300)}`);
    }

    const data = (await res.json()) as RawResponse;
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
      throw new Error("Pollinations: пустой ответ модели");
    }

    return {
      content,
      model: data.model ?? "pollinations/openai",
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

/**
 * Стриминговый запрос к OpenAI-совместимому провайдеру (SSE).
 * Вызывает onChunk на каждый инкремент контента, возвращает итог
 * (полный текст + модель). Работает с тем же fallback-цепочкой,
 * что и createChatCompletion.
 */
export async function createChatStream(
  messages: ChatMessage[],
  onChunk: StreamChunkCallback,
  opts: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  } = {},
): Promise<ChatCompletionResult> {
  const apiKey = process.env.LLM_API_KEY || process.env.SELECTEL_AI_API_KEY;
  const errors: string[] = [];

  if (apiKey) {
    try {
      return await streamProviderRequest(
        `${LLM_BASE_URL}/chat/completions`,
        {
          Authorization: `Bearer ${apiKey}`,
        },
        {
          model: LLM_MODEL,
          messages,
          temperature: opts.temperature ?? 0.6,
          max_tokens: opts.maxTokens ?? 1024,
          stream: true,
        },
        onChunk,
        opts.signal,
      );
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      console.warn("[ai] ключевой провайдер недоступен, fallback на Pollinations:", err);
    }
  }

  try {
    return await streamProviderRequest(
      "https://text.pollinations.ai/openai",
      {},
      {
        model: "openai",
        messages,
        temperature: opts.temperature ?? 0.6,
        max_tokens: opts.maxTokens,
        referrer: "via-antiqua-history",
        stream: true,
      },
      onChunk,
      opts.signal,
    );
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    console.error("[ai] все провайдеры недоступны (stream):", errors.join(" | "));
    throw new Error("ИИ-провайдеры недоступны, попробуйте позже");
  }
}

/**
 * Общий стриминговый запрос: POST с stream:true, парсинг SSE-строки
 * (data: {...}), инкремент контента через onChunk.
 */
async function streamProviderRequest(
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  onChunk: StreamChunkCallback,
  outerSignal?: AbortSignal,
): Promise<ChatCompletionResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
  const onOuterAbort = () => controller.abort();
  outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`LLM stream error ${res.status}: ${text.slice(0, 300)}`);
    }
    if (!res.body) {
      throw new Error("LLM stream: пустой body ответа");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let model = "";

    // SSE-строки приходят кусками; буфер аккумулирует незавершённые строки
    const flushLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") return;
      try {
        const parsed = JSON.parse(data) as RawStreamEvent;
        const delta = parsed.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta.length > 0) {
          content += delta;
          onChunk(delta);
        }
        if (parsed.model) model = parsed.model;
        if (parsed.error?.message) {
          throw new Error(`LLM stream: ${parsed.error.message}`);
        }
      } catch (e) {
        if (e instanceof SyntaxError) return; // неполный JSON — пропускаем
        throw e;
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        flushLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    }
    // Хвост буфера (последняя строка без \n)
    if (buffer) flushLine(buffer);

    if (content.length === 0) {
      throw new Error("LLM stream: пустой ответ модели");
    }

    return {
      content,
      model: model || String(payload.model ?? "unknown"),
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw outerSignal?.aborted
        ? new Error("Запрос отменён клиентом")
        : new Error("Таймаут запроса к ИИ (60 c)");
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Диалог с ИИ: ключевой провайдер → fallback на Pollinations.
 * Бросает ошибку только если недоступны ВСЕ провайдеры.
 */
export async function createChatCompletion(
  messages: ChatMessage[],
  opts: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  } = {},
): Promise<ChatCompletionResult> {
  const apiKey = process.env.LLM_API_KEY || process.env.SELECTEL_AI_API_KEY;
  const errors: string[] = [];

  if (apiKey) {
    try {
      return await keyedProviderRequest(messages, apiKey, opts);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      console.warn("[ai] ключевой провайдер недоступен, fallback на Pollinations:", err);
    }
  }

  try {
    return await pollinationsRequest(messages, opts);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    console.error("[ai] все провайдеры недоступны:", errors.join(" | "));
    throw new Error("ИИ-провайдеры недоступны, попробуйте позже");
  }
}
