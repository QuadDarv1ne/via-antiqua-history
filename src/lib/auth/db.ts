// Асинхронный слой доступа к БД на @libsql/client (диалект SQLite).
// Заменяет better-sqlite3 ради serverless-деплоя (Vercel/Netlify):
// нативный модуль не работает в Lambda, libSQL ходит по HTTP.
//
// Два режима по окружению (см. .env.example):
// 1) Локальный SQLite-файл (dev, Docker, VM) — file: URL, данные в файле;
// 2) Turso (libSQL over HTTP) — libsql:// URL + TURSO_AUTH_TOKEN.
//
// API-обёртка Db имитирует привычный better-sqlite3-стиль (.prepare().get()/
// .all()/.run(), .transaction()), но все методы асинхронные. Схема
// инициализируется идемпотентно при первом обращении (CREATE IF NOT EXISTS),
// как и в исходной реализации, — отдельные файлы миграций не требуются.
//
// ⚠️ better-sqlite3-транзакции синхронны и защищали от гонок внутри одного
// process'а. libSQL batch атомарен как единый SQL-батч, но между await'ами
// соседних запросов возможны interleaving'и. Для критичных к конкурентности
// мест (CAS-обновления, уникальные индексы) логика оставлена прежней — она
// уже рассчитана на конкурентный доступ со стороны нескольких инстансов.

import { createClient, type Client, type InValue } from "@libsql/client";

export type SqlValue = InValue;

export interface SqlRunResult {
  changes: number;
  lastInsertRowid: number | bigint | null;
}

export class Db {
  constructor(private readonly client: Client) {}

  prepare(sql: string) {
    // Row у @libsql/client не iterable (только индексный доступ + columns),
    // поэтому парсим через Object.entries
    return {
      get: async (...args: SqlValue[]): Promise<Record<string, unknown> | undefined> => {
        const res = await this.client.execute({ sql, args });
        return res.rows.length > 0
          ? (Object.fromEntries(Object.entries(res.rows[0])) as Record<string, unknown>)
          : undefined;
      },
      all: async (...args: SqlValue[]): Promise<Record<string, unknown>[]> => {
        const res = await this.client.execute({ sql, args });
        return res.rows.map(
          (r) => Object.fromEntries(Object.entries(r)) as Record<string, unknown>,
        );
      },
      run: async (...args: SqlValue[]): Promise<SqlRunResult> => {
        const res = await this.client.execute({ sql, args });
        return {
          changes: Number(res.rowsAffected),
          lastInsertRowid: res.lastInsertRowid ?? null,
        };
      },
    };
  }

  /**
   * Атомарный батч транзакций. Функция получает «транзакцию» с тем же API,
   * что и Db, и возвращает значение; все её statement'ы выполняются одним
   * libSQL batch (write-режим, атомарно). Prepared-объекты из внешнего db
   * работают внутри, но выполняются вне батча — для атомарности формируйте
   * запросы через переданный tx.prepare.
   */
  async transaction<T>(fn: (tx: Db) => T | Promise<T>): Promise<T> {
    const stmts: { sql: string; args: SqlValue[] }[] = [];
    const tx = new TxBinder(stmts);
    const result = await fn(tx as unknown as Db);
    if (stmts.length > 0) {
      await this.client.batch(stmts, "write");
    }
    return result;
  }

  /** Прямой доступ к libSQL-клиенту (для migrate-скрипта и служб). */
  get raw(): Client {
    return this.client;
  }

  close(): void {
    this.client.close();
  }
}

/**
 * Собирает statement'ы в буфер вместо немедленного исполнения: всё,
 * вызванное через tx.prepare().run/get/all, уйдёт одним атомарным batch
 * после возврата fn. .get()/.all() внутри транзакции возвращают пустые
 * результаты (read внутри батча недоступен) — читайте до transaction().
 */
class TxBinder {
  constructor(private readonly stmts: { sql: string; args: SqlValue[] }[]) {}

  prepare(sql: string) {
    const push = (...args: SqlValue[]) => {
      this.stmts.push({ sql, args });
      return { changes: 0, lastInsertRowid: null };
    };
    return {
      run: push,
      get: async (): Promise<undefined> => undefined,
      all: async (): Promise<never[]> => [],
    };
  }
}

function resolveClient(): Client {
  const url = process.env.TURSO_DATABASE_URL || process.env.DB_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;

  if (url && !url.startsWith("file:")) {
    // Remote libSQL (Turso): токен обязателен
    if (!authToken) {
      throw new Error("TURSO_AUTH_TOKEN is required for remote libSQL URL");
    }
    return createClient({ url, authToken });
  }

  if (url?.startsWith("file:")) {
    return createClient({ url });
  }

  // Совместимость с прежним DB_PATH: локальный файл через file: URL
  const dbPath = process.env.DB_PATH || "data/app.db";
  const normalized = dbPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return createClient({ url: `file:${normalized}` });
}

const globalForDb = globalThis as unknown as {
  viaAntiquaDb: Db | undefined;
};

/**
 * Ленивый асинхронный синглтон. При первом вызове создаёт клиента,
 * инициализирует схему (идемпотентно) и кэширует в globalThis, чтобы
 * serverless-окружение не пересоздавало клиента на каждом запросе.
 */
export async function getDb(): Promise<Db> {
  if (!globalForDb.viaAntiquaDb) {
    const client = resolveClient();
    const db = new Db(client);
    await initSchema(db);
    globalForDb.viaAntiquaDb = db;
  }
  return globalForDb.viaAntiquaDb;
}

async function initSchema(db: Db): Promise<void> {
  // Один атомарный батч: все CREATE IF NOT EXISTS идемпотентны
  await db.raw.batch(
    [
      { sql: `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      email_verified INTEGER NOT NULL DEFAULT 0,
      totp_secret TEXT,
      totp_secret_expires_at INTEGER,
      totp_enabled INTEGER NOT NULL DEFAULT 0,
      recovery_codes TEXT DEFAULT '[]',
      password_changed_at TEXT,
      token_version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )` },
      { sql: `CREATE TABLE IF NOT EXISTS verification_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK(type IN ('email_verify', 'password_reset', '2fa')),
      code TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )` },
      { sql: `CREATE TABLE IF NOT EXISTS bookmarks (
      id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      href TEXT NOT NULL DEFAULT '',
      region TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, id)
    )` },
      { sql: `CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'active', 'expired', 'cancelled')),
      payment_id TEXT,
      amount REAL NOT NULL DEFAULT 999.00,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )` },
      { sql: `CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'RUB',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'paid', 'failed', 'refunded')),
      payment_method TEXT NOT NULL DEFAULT 'sbp',
      sbp_phone TEXT,
      sbp_qr_data TEXT,
      external_payment_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_verification_tokens_user_id ON verification_tokens(user_id)` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_verification_tokens_user_type ON verification_tokens(user_id, type)` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_verification_tokens_expires_at ON verification_tokens(expires_at)` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_bookmarks_user_id ON bookmarks(user_id)` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id)` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(status, expires_at)` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_subscriptions_payment_id ON subscriptions(payment_id)` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id)` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status)` },
      { sql: `CREATE INDEX IF NOT EXISTS idx_payments_user_status_created ON payments(user_id, status, created_at)` },
      { sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_external_payment_id
      ON payments(external_payment_id) WHERE external_payment_id IS NOT NULL` },
    ],
    "write",
  );

  // Миграция существующих баз: CREATE TABLE IF NOT EXISTS не добавит колонку
  // в старую таблицу. Перечисляем колонки, добавленные после публикации
  // первоначальной схемы — без них SELECT/UPDATE упадут с «no such column»
  const cols = await db.raw.execute("PRAGMA table_info(users)");
  const userColumnNames = new Set(
    cols.rows.map((r) => String(r["name"] ?? "")),
  );
  const userMigrations: Array<[string, string]> = [
    ["token_version", "INTEGER NOT NULL DEFAULT 0"],
    ["totp_secret", "TEXT"],
    ["totp_secret_expires_at", "INTEGER"],
    ["totp_enabled", "INTEGER NOT NULL DEFAULT 0"],
    ["recovery_codes", "TEXT DEFAULT '[]'"],
    ["password_changed_at", "TEXT"],
    ["email_verified", "INTEGER NOT NULL DEFAULT 0"],
  ];
  for (const [name, ddl] of userMigrations) {
    if (!userColumnNames.has(name)) {
      await db.raw.execute(`ALTER TABLE users ADD COLUMN ${name} ${ddl}`);
    }
  }
}

/**
 * Переводит просроченные подписки в статус 'expired'. Статус 'active'
 * с прошедшим expires_at в БД не появляется иначе: вебхук и confirm
 * ставят 'active' с будущим сроком, но при продлении платёжного периода
 * («оплатил ещё раз через месяц») старый ряд остаётся 'active' навсегда.
 * Sweep вызывается на чтениях подписки — таблица маленькая, UPDATE по
 * индексу (status, expires_at) дёшев.
 */
export async function expireSubscriptions(): Promise<void> {
  (await getDb())
    .prepare(
      `UPDATE subscriptions SET status = 'expired', updated_at = datetime('now')
       WHERE status IN ('active', 'cancelled') AND expires_at <= datetime('now')`,
    )
    .run();
}
