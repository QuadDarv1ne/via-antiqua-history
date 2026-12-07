// Локальное хранение истории диалога с ИИ-куратором. На сервере история
// не хранится вовсе (приватность), клиент держит последние сообщения в
// localStorage, чтобы диалог переживал перезагрузку страницы.

export const AI_CHAT_STORAGE_KEY = "via-antiqua-ai-chat";

const MAX_STORED_MESSAGES = 20;
const MAX_MESSAGE_LENGTH = 2000;

export type AiChatRole = "user" | "assistant";

export type AiChatMessage = {
  /** Стабильный ключ для React-рендера; генерируется клиентом при создании. */
  id: string;
  role: AiChatRole;
  content: string;
  /** Модель, сгенерировавшая ответ (только для assistant). */
  model?: string;
};

/** Обрезать историю до допустимого размера с валидацией каждого сообщения. */
function sanitizeMessages(raw: unknown): AiChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const messages: AiChatMessage[] = [];
  let counter = 0;
  for (const item of raw.slice(-MAX_STORED_MESSAGES)) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const m = item as Record<string, unknown>;
    const role = m.role === "user" || m.role === "assistant" ? m.role : null;
    const content = typeof m.content === "string" ? m.content : "";
    if (!role || !content.trim()) continue;
    const message: AiChatMessage = {
      // Старые записи без id получают сгенерированный ключ
      id: typeof m.id === "string" && m.id ? m.id : `m-${++counter}`,
      role,
      content: content.slice(0, MAX_MESSAGE_LENGTH),
    };
    if (typeof m.model === "string" && m.model) {
      message.model = m.model;
    }
    messages.push(message);
  }
  return messages;
}

/**
 * Сохранение истории диалога. Ошибки хранилища молча игнорируются:
 * чат — вспомогательная функция и не должен ломать страницу.
 */
export function saveAiChatHistory(messages: AiChatMessage[]): void {
  try {
    localStorage.setItem(
      AI_CHAT_STORAGE_KEY,
      JSON.stringify({ messages: messages.slice(-MAX_STORED_MESSAGES) }),
    );
  } catch {
    // Storage full or unavailable — silently ignore
  }
}

/** Загрузка истории. null — для отсутствующих или повреждённых данных. */
export function loadAiChatHistory(): AiChatMessage[] | null {
  try {
    const raw = localStorage.getItem(AI_CHAT_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const messages = sanitizeMessages((parsed as Record<string, unknown>).messages);
    return messages.length > 0 ? messages : null;
  } catch {
    return null;
  }
}

export function clearAiChatHistory(): void {
  try {
    localStorage.removeItem(AI_CHAT_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}
