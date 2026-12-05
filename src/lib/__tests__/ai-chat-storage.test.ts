import { describe, it, expect, beforeEach } from "vitest";
import {
  AI_CHAT_STORAGE_KEY,
  loadAiChatHistory,
  saveAiChatHistory,
  clearAiChatHistory,
  type AiChatMessage,
} from "@/lib/ai-chat-storage";

function stored(raw: unknown) {
  localStorage.setItem(AI_CHAT_STORAGE_KEY, JSON.stringify(raw));
}

describe("ai-chat-storage", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("saves and loads a valid history", () => {
    const messages: AiChatMessage[] = [
      { role: "user", content: "Привет!" },
      { role: "assistant", content: "Здравствуйте!", model: "z-ai/glm-5.3-flash" },
    ];
    saveAiChatHistory(messages);
    expect(loadAiChatHistory()).toEqual(messages);
  });

  it("returns null when nothing is stored", () => {
    expect(loadAiChatHistory()).toBeNull();
  });

  it("returns null for invalid JSON", () => {
    localStorage.setItem(AI_CHAT_STORAGE_KEY, "{not json");
    expect(loadAiChatHistory()).toBeNull();
  });

  it("returns null for non-object payloads", () => {
    stored([1, 2, 3]);
    expect(loadAiChatHistory()).toBeNull();
    stored(42);
    expect(loadAiChatHistory()).toBeNull();
    stored(null);
    expect(loadAiChatHistory()).toBeNull();
  });

  it("returns null when history is empty after sanitizing", () => {
    stored({ messages: [{ role: "user", content: "   " }] });
    expect(loadAiChatHistory()).toBeNull();
  });

  it("drops messages with invalid roles or empty content", () => {
    stored({
      messages: [
        { role: "system", content: "внутренний промпт" },
        { role: "user", content: "" },
        { role: "nope", content: "текст" },
        { role: "assistant", content: "ответ" },
        "мусор",
      ],
    });
    expect(loadAiChatHistory()).toEqual([
      { role: "assistant", content: "ответ" },
    ]);
  });

  it("truncates overly long content", () => {
    const long = "а".repeat(3000);
    stored({ messages: [{ role: "user", content: long }] });
    const loaded = loadAiChatHistory();
    expect(loaded?.[0].content.length).toBe(2000);
  });

  it("keeps only the last 20 messages", () => {
    const messages: AiChatMessage[] = [];
    for (let i = 0; i < 30; i++) {
      messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` });
    }
    saveAiChatHistory(messages);
    const loaded = loadAiChatHistory();
    expect(loaded?.length).toBe(20);
    expect(loaded?.[0].content).toBe("m10");
    expect(loaded?.[19].content).toBe("m29");
  });

  it("drops model field when it is missing or invalid", () => {
    stored({
      messages: [
        { role: "assistant", content: "a", model: "" },
        { role: "assistant", content: "b", model: 123 },
      ],
    });
    expect(loadAiChatHistory()).toEqual([
      { role: "assistant", content: "a" },
      { role: "assistant", content: "b" },
    ]);
  });

  it("clearAiChatHistory removes the stored history", () => {
    saveAiChatHistory([{ role: "user", content: "тест" }]);
    clearAiChatHistory();
    expect(loadAiChatHistory()).toBeNull();
  });
});
