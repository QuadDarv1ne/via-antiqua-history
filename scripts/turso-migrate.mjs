// Идемпотентная инициализация/миграция схемы БД для Turso (libSQL over HTTP).
// Схема создаётся приложением при первом обращении (getDb() → initSchema),
// поэтому в большинстве деплоев этот скрипт не нужен. Он полезен, когда
// нужно применить схему/изменения ДО сборки или из CI:
//   node scripts/turso-migrate.mjs [--dry-run]
// Env: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN.
// Без TURSO_DATABASE_URL скрипт просто выходит (локальный режим приложения
// сам создаёт файловую БД).

const dryRun = process.argv.includes("--dry-run");

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url) {
  console.log("[turso-migrate] TURSO_DATABASE_URL не задан — пропуск (локальный режим)");
  process.exit(0);
}
if (!authToken) {
  // Netlify/Vercel preview-сборки без секрета: пропускаем миграцию, не роняя
  // сборку. Схему при первом обращении к БД создаёт initSchema() из db.ts.
  console.warn(
    "[turso-migrate] TURSO_AUTH_TOKEN не задан — миграция пропущена " +
      "(схему создаст приложение при первом обращении к БД)",
  );
  process.exit(0);
}

// Схема повторяет initSchema() из src/lib/auth/db.ts — все выражения
// идемпотентны (IF NOT EXISTS), повторный запуск безопасен.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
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
  )`,
  `CREATE TABLE IF NOT EXISTS verification_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK(type IN ('email_verify', 'password_reset', '2fa')),
    code TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS bookmarks (
    id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    subtitle TEXT NOT NULL DEFAULT '',
    href TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'active', 'expired', 'cancelled')),
    payment_id TEXT,
    amount REAL NOT NULL DEFAULT 999.00,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS payments (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_verification_tokens_user_id ON verification_tokens(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_verification_tokens_user_type ON verification_tokens(user_id, type)`,
  `CREATE INDEX IF NOT EXISTS idx_verification_tokens_expires_at ON verification_tokens(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_bookmarks_user_id ON bookmarks(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(status, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_subscriptions_payment_id ON subscriptions(payment_id)`,
  `CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status)`,
  `CREATE INDEX IF NOT EXISTS idx_payments_user_status_created ON payments(user_id, status, created_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_external_payment_id
    ON payments(external_payment_id) WHERE external_payment_id IS NOT NULL`,
];

const db = (await import("@libsql/client")).createClient({ url, authToken });

async function main() {
  const before = await db.execute(
    "SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%'",
  );
  console.log(
    `[turso-migrate] БД: ${url}`,
    `\n[turso-migrate] объектов схемы до миграции: ${before.rows.length}`,
  );

  if (dryRun) {
    console.log("[turso-migrate] dry-run: statement'ов к применению:", STATEMENTS.length);
    return;
  }

  await db.batch(STATEMENTS.map((sql) => ({ sql, args: [] })), "write");

  const after = await db.execute(
    "SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%'",
  );
  console.log(`[turso-migrate] применено: ${STATEMENTS.length} statement'ов, объектов стало: ${after.rows.length}`);
  console.log("[turso-migrate] готово");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[turso-migrate] ошибка:", err.message ?? err);
    process.exit(1);
  });
