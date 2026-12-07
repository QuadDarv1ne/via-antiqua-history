import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Мок глобального fetch: сетевых вызовов в юнит-тестах быть не должно
const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

const { createChatCompletion } = await import("../selectel");

function okResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function errResponse(status: number, body = "error") {
  return {
    ok: false,
    status,
    json: async () => ({ error: { message: body } }),
    text: async () => body,
  };
}

const MESSAGES = [
  { role: "system" as const, content: "sys" },
  { role: "user" as const, content: "привет" },
];

describe("createChatCompletion (fallback-цепочка)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    delete process.env.LLM_API_KEY;
    delete process.env.SELECTEL_AI_API_KEY;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("без ключей идёт сразу в Pollinations", async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({
        model: "openai",
        choices: [{ message: { role: "assistant", content: "ответ" } }],
      }),
    );

    const res = await createChatCompletion(MESSAGES);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe("https://text.pollinations.ai/openai");
    expect(res.content).toBe("ответ");
    expect(res.model).toBe("openai");
  });

  it("с ключом идёт в ключевой провайдер и не трогает Pollinations", async () => {
    process.env.LLM_API_KEY = "test-key";
    fetchMock.mockResolvedValueOnce(
      okResponse({
        model: "z-ai/glm-5.3-flash",
        choices: [{ message: { role: "assistant", content: "ответ" } }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }),
    );

    const res = await createChatCompletion(MESSAGES);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain("api.selectel.ru");
    expect(res.usage).toEqual({
      prompt_tokens: 5,
      completion_tokens: 3,
      total_tokens: 8,
    });
  });

  it("падение ключевого провайдера → fallback на Pollinations", async () => {
    process.env.LLM_API_KEY = "test-key";
    fetchMock
      .mockResolvedValueOnce(errResponse(500, "boom"))
      .mockResolvedValueOnce(
        okResponse({
          model: "openai",
          choices: [{ message: { role: "assistant", content: "фолбэк" } }],
        }),
      );

    const res = await createChatCompletion(MESSAGES);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("https://text.pollinations.ai/openai");
    expect(res.content).toBe("фолбэк");
  });

  it("ошибка всех провайдеров → понятное сообщение", async () => {
    process.env.LLM_API_KEY = "test-key";
    fetchMock
      .mockResolvedValueOnce(errResponse(500, "boom"))
      .mockResolvedValueOnce(errResponse(503, "unavailable"));

    await expect(createChatCompletion(MESSAGES)).rejects.toThrow(
      "ИИ-провайдеры недоступны",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("пустой ответ Pollinations считается ошибкой", async () => {
    fetchMock.mockResolvedValueOnce(
      okResponse({ model: "openai", choices: [{ message: { content: "" } }] }),
    );

    await expect(createChatCompletion(MESSAGES)).rejects.toThrow(
      "ИИ-провайдеры недоступны",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
