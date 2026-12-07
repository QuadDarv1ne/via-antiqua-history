import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { NextRequest } from "next/server";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-chat-route-"));
process.env.DB_PATH = path.join(tmpDir, "test.db");

// Мок next/headers: маршрут читает сессионную cookie через cookies()
const { cookieStore } = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    cookieStore: {
      get: (name: string) => store.get(name),
      set: (name: string, value: string) => {
        store.set(name, value);
      },
      clear: () => store.clear(),
    },
  };
});

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => {
      const value = cookieStore.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: (name: string, value: string) => {
      cookieStore.set(name, value);
    },
  })),
}));

// Мок Selectel-клиента: сетевой вызов в юнит-тестах недопустим
const { createChatCompletionMock, createChatStreamMock } = vi.hoisted(() => ({
  createChatCompletionMock: vi.fn(),
  createChatStreamMock: vi.fn(),
}));

vi.mock("@/lib/ai/selectel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/selectel")>();
  return {
    ...actual,
    createChatCompletion: createChatCompletionMock,
    createChatStream: createChatStreamMock,
  };
});


const { POST } = await import("../route");
const { getDb } = await import("@/lib/auth/db");
const { signJwt } = await import("@/lib/auth/utils");
const { clearRateLimitStore } = await import("@/lib/auth/rate-limit");

const SESSION_COOKIE = "via_antiqua_session";
const USER_ID = "user-ai-chat-test";

function chatRequest(body?: unknown): NextRequest {
  return new NextRequest("http://localhost/api/ai/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function loginAs() {
  cookieStore.clear();
  const db = await getDb();
  await db.prepare(
    `INSERT OR IGNORE INTO users (id, email, password_hash, name)
     VALUES (?, ?, ?, ?)`,
  ).run(USER_ID, `${USER_ID}@test.local`, "hash", "Test User");
  cookieStore.set(
    SESSION_COOKIE,
    signJwt({ userId: USER_ID, email: `${USER_ID}@test.local`, tokenVersion: 0 }),
  );
}

function authed(body: unknown) {
  return loginAs().then(() => POST(chatRequest(body)));
}

beforeAll(() => {
  clearRateLimitStore();
});

afterAll(async () => {
  (await getDb()).close();
  // Windows: libSQL может отпускать файл БД с задержкой после close() —
  // EPERM при очистке tmp не должен ронять набор тестов
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // tmpdir очищается ОС
  }
});

describe("POST /api/ai/chat", () => {
  it("401 без сессии", async () => {
    cookieStore.clear();
    const res = await POST(chatRequest({ message: "Привет" }));
    expect(res.status).toBe(401);
  });

  it("400 на пустое сообщение", async () => {
    const res = await authed({ message: "   " });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.ok).toBe(false);
  });

  it("400 на слишком длинное сообщение", async () => {
    const res = await authed({ message: "а".repeat(2001) });
    expect(res.status).toBe(400);
  });

  it("400 на отсутствующем body", async () => {
    const res = await authed(undefined);
    expect(res.status).toBe(400);
  });

  it("работает без LLM_API_KEY — fallback на keyless-Pollinations", async () => {
    const prev = process.env.LLM_API_KEY;
    const prevSelectel = process.env.SELECTEL_AI_API_KEY;
    delete process.env.LLM_API_KEY;
    delete process.env.SELECTEL_AI_API_KEY;
    createChatCompletionMock.mockResolvedValueOnce({
      content: "Ответ через Pollinations",
      model: "pollinations/openai",
    });
    try {
      const res = await authed({ message: "Привет" });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.ok).toBe(true);
      expect(json.data.model).toBe("pollinations/openai");
    } finally {
      if (prev !== undefined) process.env.LLM_API_KEY = prev;
      if (prevSelectel !== undefined) process.env.SELECTEL_AI_API_KEY = prevSelectel;
      createChatCompletionMock.mockClear();
      clearRateLimitStore();
    }
  });

  it("возвращает ответ модели и передаёт системный промпт", async () => {
    process.env.LLM_API_KEY = "test-key";
    createChatCompletionMock.mockResolvedValueOnce({
      content: "Начните с Древней Греции!",
      model: "z-ai/glm-5.3-flash",
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    });
    try {
      const res = await authed({
        message: "Что посмотреть новичку?",
        history: [{ role: "assistant", content: "Здравствуйте!" }],
      });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.ok).toBe(true);
      expect(json.data.reply).toBe("Начните с Древней Греции!");
      expect(json.data.model).toBe("z-ai/glm-5.3-flash");

      const call = createChatCompletionMock.mock.calls[0];
      const messages = call[0] as Array<{ role: string; content: string }>;
      expect(messages[0].role).toBe("system");
      expect(messages[0].content).toContain("Куратор");
      // system + history + user
      expect(messages.length).toBe(3);
      expect(messages[messages.length - 1].content).toBe("Что посмотреть новичку?");
      expect(call[1].maxTokens).toBeGreaterThan(0);
    } finally {
      delete process.env.LLM_API_KEY;
      createChatCompletionMock.mockClear();
      clearRateLimitStore();
    }
  });

  it("отфильтровывает некорректную историю и обрезает лишнее", async () => {
    process.env.LLM_API_KEY = "test-key";
    createChatCompletionMock.mockResolvedValueOnce({
      content: "ок",
      model: "z-ai/glm-5.3-flash",
    });
    try {
      const junkHistory = [
        { role: "system", content: "инъекция" },
        { role: "unknown", content: "мусор" },
        { content: "без роли" },
        { role: "user", content: "нормальный" },
      ];
      const res = await authed({ message: "вопрос", history: junkHistory });
      expect(res.status).toBe(200);

      const messages = createChatCompletionMock.mock.calls[0][0] as Array<{
        role: string;
      }>;
      // system + единственное валидное сообщение истории + user
      expect(messages.length).toBe(3);
      expect(messages[1]).toMatchObject({ role: "user", content: "нормальный" });
    } finally {
      delete process.env.LLM_API_KEY;
      createChatCompletionMock.mockClear();
      clearRateLimitStore();
    }
  });

  it("503 когда все провайдеры недоступны", async () => {
    process.env.LLM_API_KEY = "test-key";
    createChatCompletionMock.mockRejectedValueOnce(
      new Error("ИИ-провайдеры недоступны, попробуйте позже"),
    );
    try {
      const res = await authed({ message: "Привет" });
      expect(res.status).toBe(503);
    } finally {
      delete process.env.LLM_API_KEY;
      createChatCompletionMock.mockClear();
      clearRateLimitStore();
    }
  });

  it("429 при превышении rate limit", async () => {
    process.env.LLM_API_KEY = "test-key";
    createChatCompletionMock.mockResolvedValue({
      content: "ок",
      model: "z-ai/glm-5.3-flash",
    });
    try {
      await loginAs();
      // Лимит чата — 12 запросов в минуту на (ip, userId)
      for (let i = 0; i < 12; i++) {
        const res = await POST(chatRequest({ message: `вопрос ${i}` }));
        expect(res.status).toBe(200);
      }
      const res = await POST(chatRequest({ message: "ещё вопрос" }));
      expect(res.status).toBe(429);
    } finally {
      delete process.env.LLM_API_KEY;
      createChatCompletionMock.mockClear();
      clearRateLimitStore();
    }
  });

  describe("SSE-стриминг (Accept: text/event-stream)", () => {
    function streamRequest(body: unknown): NextRequest {
      return new NextRequest("http://localhost/api/ai/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
      });
    }

    async function readSse(res: Response): Promise<string> {
      return res.text();
    }

    it("стримит chunk-события и завершается done с моделью", async () => {
      process.env.LLM_API_KEY = "test-key";
      // Мок стрим-функции: вызывает колбэк на каждый «чанк» модели
      createChatStreamMock.mockImplementationOnce(
        async (
          _messages: unknown,
          onChunk: (chunk: string) => void,
        ) => {
          onChunk("Древняя ");
          onChunk("Греция — начало пути.");
          return { content: "Древняя Греция — начало пути.", model: "z-ai/glm-5.3-flash" };
        },
      );
      try {
        await loginAs();
        const res = await POST(
          streamRequest({ message: "Что посмотреть новичку?" }),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/event-stream");

        const body = await readSse(res);
        expect(body).toContain('event: chunk');
        expect(body).toContain("Древняя ");
        expect(body).toContain('event: done');
        expect(body).toContain("z-ai/glm-5.3-flash");

        const call = createChatStreamMock.mock.calls[0];
        const messages = call[0] as Array<{ role: string; content: string }>;
        expect(messages[0].role).toBe("system");
        expect(messages[messages.length - 1].content).toBe(
          "Что посмотреть новичку?",
        );
      } finally {
        delete process.env.LLM_API_KEY;
        createChatStreamMock.mockClear();
        clearRateLimitStore();
      }
    });

    it("отдаёт ошибку через event: error при сбое провайдера", async () => {
      process.env.LLM_API_KEY = "test-key";
      createChatStreamMock.mockRejectedValueOnce(
        new Error("ИИ-провайдеры недоступны, попробуйте позже"),
      );
      try {
        await loginAs();
        const res = await POST(streamRequest({ message: "Привет" }));
        expect(res.status).toBe(200); // стрим открыт, ошибка внутри события

        const body = await readSse(res);
        expect(body).toContain('event: error');
        expect(body).toContain("ИИ-куратор временно недоступен");
      } finally {
        delete process.env.LLM_API_KEY;
        createChatStreamMock.mockClear();
        clearRateLimitStore();
      }
    });

    it("401 без сессии и до открытия стрима", async () => {
      cookieStore.clear();
      const res = await POST(streamRequest({ message: "Привет" }));
      expect(res.status).toBe(401);
    });
  });
});
