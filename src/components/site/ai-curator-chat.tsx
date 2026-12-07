"use client";

import * as React from "react";
import {
  Sparkles,
  X,
  SendHorizontal,
  Loader2,
  Eraser,
  Bot,
  Copy,
  Check,
  SquarePen,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import { useAuth } from "@/contexts/AuthContext";
import {
  loadAiChatHistory,
  saveAiChatHistory,
  clearAiChatHistory,
  type AiChatMessage,
} from "@/lib/ai-chat-storage";
import { cn } from "@/lib/utils";

const SUGGESTIONS = [
  "Что посмотреть на сайте новичку?",
  "Расскажи про законы Хаммурапи",
  "Чем Спарта отличалась от Афин?",
  "Какие чудеса света сохранились до наших дней?",
] as const;

const WELCOME: AiChatMessage = {
  id: "welcome",
  role: "assistant",
  content:
    "Здравствуйте! Я — Куратор «Исторического Лабиринта». Помогу разобраться в истории Древнего мира и подскажу, что посмотреть на сайте. Спросите что-нибудь!",
};

/** Ответы куратора содержат лёгкий markdown; санитайзер отсекает HTML/JS. */
function AssistantContent({ content }: { content: string }) {
  return (
    <div className="assistant-markdown text-sm leading-relaxed">
      <ReactMarkdown
        rehypePlugins={[rehypeSanitize]}
        components={{
          a: (props) => (
            <a
              {...props}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary underline underline-offset-2 hover:opacity-80"
            />
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

function MessageBubble({
  message,
  showMeta,
  streaming,
}: {
  message: AiChatMessage;
  showMeta?: boolean;
  streaming?: boolean;
}) {
  const isUser = message.role === "user";
  const [copied, setCopied] = React.useState(false);

  const copy = React.useCallback(async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard недоступен (permission/HTTP) — молча игнорируем
    }
  }, [message.content]);

  return (
    <div
      className={cn(
        "flex w-full gap-2",
        isUser ? "justify-end" : "justify-start",
      )}
    >
      {!isUser && (
        <span className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-accent text-primary-foreground">
          <Bot className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      )}
      <div
        className={cn(
          "max-w-[85%] min-w-0 flex flex-col",
          isUser && "items-end",
        )}
      >
        <div
          className={cn(
            "rounded-2xl px-3.5 py-2 break-words",
            isUser
              ? "bg-primary text-primary-foreground rounded-br-sm whitespace-pre-wrap text-sm leading-relaxed"
              : "bg-muted/60 text-foreground rounded-bl-sm border border-border/50",
            streaming && "animate-pulse-none",
          )}
        >
          {isUser ? (
            message.content
          ) : (
            <AssistantContent content={message.content} />
          )}
        </div>
        <div
          className={cn(
            "flex items-center gap-1.5 mt-0.5 px-1",
            isUser && "flex-row-reverse",
          )}
        >
          {showMeta && message.model && !isUser && !streaming && (
            <span className="text-[10px] text-muted-foreground/60">
              {message.model}
            </span>
          )}
          {!isUser && !streaming && (
            <button
              type="button"
              onClick={copy}
              className="flex items-center gap-1 text-[10px] text-muted-foreground/60 hover:text-foreground transition-colors"
              aria-label="Скопировать ответ"
              title="Скопировать"
            >
              {copied ? (
                <>
                  <Check className="h-3 w-3 text-emerald-500" aria-hidden="true" />
                  Скопировано
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" aria-hidden="true" />
                  Копировать
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function AiCuratorChat() {
  const { user } = useAuth();
  const [open, setOpen] = React.useState(false);
  const [messages, setMessages] = React.useState<AiChatMessage[]>([]);
  const [input, setInput] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const [streamingText, setStreamingText] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLTextAreaElement | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const idCounter = React.useRef(0);
  const nextId = () => `msg-${++idCounter.current}-${Date.now()}`;

  // История подгружается при открытии панели: чтение localStorage на SSR
  // невозможно, а монтирование компонента на странице не должно её трогать
  React.useEffect(() => {
    if (!open) return;
    const stored = loadAiChatHistory();
    // Старые записи без id получают его на подгрузке
    const withIds = (stored ?? []).map((m, i) => ({
      ...m,
      id: m.id ?? `stored-${i}`,
    }));
    setMessages(withIds.length > 0 ? [WELCOME, ...withIds] : [WELCOME]);
  }, [open]);

  // Автоскролл к последнему сообщению; во время стриминга — на каждый чанк
  React.useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streamingText, open]);

  // Прерывание незавершённого запроса при закрытии панели
  React.useEffect(() => {
    if (!open) abortRef.current?.abort();
  }, [open]);
  React.useEffect(() => () => abortRef.current?.abort(), []);

  // Не даём отправить запрос, пока пользователь не авторизован: API всё равно
  // отвечает 401, но кнопка без блокировки вводит в заблуждение
  const canSend = Boolean(user) && input.trim().length > 0 && !sending;

  const persist = React.useCallback((next: AiChatMessage[]) => {
    // В localStorage — без WELCOME-заставки
    saveAiChatHistory(next.filter((m) => m.id !== WELCOME.id));
  }, []);

  /** SSE-запрос: читает поток событий chunk/done/error, собирает ответ. */
  const request = React.useCallback(
    async (text: string, outgoing: AiChatMessage[]) => {
      const history = outgoing
        .filter((m) => m.id !== WELCOME.id)
        .slice(-12)
        .map(({ role, content }) => ({ role, content }));

      const userMsg: AiChatMessage = { id: nextId(), role: "user", content: text };
      setMessages((prev) => [...prev, userMsg]);
      setSending(true);
      setError(null);

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const res = await fetch("/api/ai/chat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({ message: text, history }),
          signal: controller.signal,
        });

        // Fallback: сервер вернул JSON вместо SSE (старый деплой, ошибка аутентификации)
        const contentType = res.headers.get("content-type") || "";
        if (!contentType.includes("text/event-stream")) {
          const data: {
            ok: boolean;
            data?: { reply?: string; model?: string };
            error?: string;
          } = await res
            .json()
            .catch(() => ({ ok: false, error: "Ошибка сети" }));
          if (!res.ok || !data.ok || !data.data?.reply) {
            setError(data.error || "ИИ-куратор временно недоступен");
          } else {
            const reply: AiChatMessage = {
              id: nextId(),
              role: "assistant",
              content: data.data.reply,
              model: data.data.model,
            };
            setMessages((prev) => {
              const next = [...prev, reply];
              persist(next);
              return next;
            });
          }
          return;
        }

        // SSE-стриминг: парсим события вручную (fetch-body, без EventSource —
        // EventSource не умеет POST)
        const reader = res.body?.getReader();
        if (!reader) {
          setError("Стриминг недоступен в этом браузере");
          return;
        }
        const decoder = new TextDecoder();
        let buffer = "";
        let full = "";
        let model: string | undefined;

        const handleEvent = (raw: string) => {
          const lines = raw.split("\n");
          let event = "message";
          let data = "";
          for (const line of lines) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (!data) return;
          try {
            const payload = JSON.parse(data) as {
              text?: string;
              model?: string;
              error?: string;
            };
            if (event === "chunk" && payload.text) {
              full += payload.text;
              setStreamingText(full);
            } else if (event === "done" && payload.model) {
              model = payload.model;
            } else if (event === "error" && payload.error) {
              setError(payload.error);
            }
          } catch {
            // неполный JSON — пропускаем
          }
        };

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sep;
          while ((sep = buffer.indexOf("\n\n")) !== -1) {
            handleEvent(buffer.slice(0, sep));
            buffer = buffer.slice(sep + 2);
          }
        }
        if (buffer) handleEvent(buffer);

        if (full.length > 0) {
          const reply: AiChatMessage = {
            id: nextId(),
            role: "assistant",
            content: full,
            model,
          };
          setMessages((prev) => {
            const next = [...prev, reply];
            persist(next);
            return next;
          });
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          // Отмена пользователем/закрытием панели — не ошибка
        } else {
          setError("Ошибка сети. Проверьте подключение");
        }
      } finally {
        abortRef.current = null;
        setStreamingText(null);
        setSending(false);
        inputRef.current?.focus();
      }
    },
    [persist],
  );

  const send = React.useCallback(() => {
    const text = input.trim();
    if (!text || sending || !user) return;
    setInput("");
    void request(text, messages);
  }, [input, sending, user, messages, request]);

  // Подсказка отправляется сразу одним кликом — вставка в поле лишний шаг
  const sendSuggestion = React.useCallback(
    (text: string) => {
      if (sending || !user) return;
      void request(text, messages);
    },
    [sending, user, messages, request],
  );

  // Стоп-кнопка во время стриминга: прерывает запрос, частичный текст
  // сохраняется как обычный ответ (куратору можно «дописать» новым вопросом)
  const stop = React.useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const reset = React.useCallback(() => {
    abortRef.current?.abort();
    clearAiChatHistory();
    setMessages([WELCOME]);
    setError(null);
  }, []);

  const onKeydown = React.useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        send();
      }
    },
    [send],
  );

  // Закрытие панели по Escape — стандартное поведение диалогов
  React.useEffect(() => {
    if (!open) return;
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [open]);

  // Auto-resize textarea: растёт с контентом до max-h-28 (Tailwind), затем скролл
  React.useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [input]);

  // Чат виден только авторизованным: conversation-курирование привязано
  // к аккаунту (rate limit по userId), для гостей кнопка скрыта
  if (!user) return null;

  const lastAssistantId = [...messages]
    .reverse()
    .find((m) => m.role === "assistant")?.id;

  return (
    <>
      {/* Плавающая кнопка: правый нижний угол, не пересекается с закладками
          (слева внизу) и scroll-to-top (правый низ, появляется при скролле) */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={open ? "Закрыть чат с куратором" : "Открыть чат с куратором"}
        aria-expanded={open}
        className="ai-curator-button fixed bottom-4 right-4 sm:bottom-6 sm:right-6 z-45 flex h-11 w-11 sm:h-12 sm:w-12 items-center justify-center rounded-full bg-gradient-to-br from-primary to-accent text-primary-foreground shadow-lg shadow-primary/25 hover:shadow-xl hover:scale-105 active:scale-95 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
      >
        {open ? (
          <X className="h-5 w-5" aria-hidden="true" />
        ) : (
          <Sparkles className="h-5 w-5" aria-hidden="true" />
        )}
        {!open && (
          <span
            className="absolute -top-0.5 -right-0.5 flex h-2.5 w-2.5 rounded-full bg-emerald-400 ring-2 ring-background"
            aria-hidden="true"
          />
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Чат с ИИ-куратором"
          className="fixed bottom-18 right-4 sm:right-6 z-45 flex h-[min(560px,calc(100dvh-6rem))] w-[min(400px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl animate-in fade-in-0 slide-in-from-bottom-4"
        >
          {/* Шапка */}
          <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-gradient-to-r from-primary/8 to-accent/8 px-4 py-3">
            <div className="flex items-center gap-2 min-w-0">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-accent text-primary-foreground">
                <Sparkles className="h-4 w-4" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-semibold leading-tight truncate">
                  Куратор
                </p>
                <p className="text-[11px] text-muted-foreground leading-tight">
                  ИИ-помощник по истории Древнего мира
                </p>
              </div>
            </div>
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={reset}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors"
                aria-label="Очистить историю чата"
                title="Очистить историю"
              >
                <Eraser className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors"
                aria-label="Закрыть чат"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Сообщения */}
          <div
            ref={scrollRef}
            className="flex-1 space-y-3 overflow-y-auto px-3 py-4"
          >
            {messages.map((m) => (
              <MessageBubble
                key={m.id}
                message={m}
                showMeta={m.id === lastAssistantId}
              />
            ))}
            {streamingText !== null && (
              <MessageBubble
                message={{
                  id: "streaming",
                  role: "assistant",
                  content: streamingText,
                }}
                streaming
              />
            )}
            {sending && streamingText === null && (
              <div className="flex items-center gap-2 text-muted-foreground text-xs px-1">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                Куратор думает…
              </div>
            )}
            {error && (
              <div
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {error}
              </div>
            )}
          </div>

          {/* Подсказки — только в начале диалога, клик сразу отправляет */}
          {messages.length <= 1 && !sending && (
            <div className="px-3 pb-2 flex flex-wrap gap-1.5">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => sendSuggestion(s)}
                  className="rounded-full border border-border/70 bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent/60 hover:border-border transition-colors"
                >
                  {s}
                </button>
              ))}
            </div>
          )}

          {/* Ввод */}
          <div className="border-t border-border/60 p-2.5">
            <div className="flex items-end gap-2">
              <textarea
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value.slice(0, 2000))}
                onKeyDown={onKeydown}
                placeholder={
                  user
                    ? "Спросите куратора…"
                    : "Войдите, чтобы общаться с куратором"
                }
                rows={1}
                maxLength={2000}
                className="max-h-28 min-h-9 flex-1 resize-none rounded-xl border border-border bg-background px-3 py-2 text-sm placeholder:text-muted-foreground/60 focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:opacity-50"
                disabled={!user || sending}
              />
              {sending ? (
                <button
                  type="button"
                  onClick={stop}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-background text-foreground shadow-sm transition-all hover:bg-accent/60 active:scale-95"
                  aria-label="Остановить генерацию"
                  title="Остановить"
                >
                  <SquarePen className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={send}
                  disabled={!canSend}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm transition-all hover:shadow-md hover:scale-105 active:scale-95 disabled:opacity-40 disabled:pointer-events-none"
                  aria-label="Отправить сообщение"
                >
                  <SendHorizontal className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
            <p className="mt-1.5 px-1 text-[10px] text-muted-foreground/50">
              История хранится только в вашем браузере. Enter — отправить,
              Shift+Enter — новая строка.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
