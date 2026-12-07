import { NextRequest } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { getDb } from "@/lib/auth/db";
import { apiOk, apiError } from "@/lib/auth/api-response";
import { readBodyText } from "@/lib/auth/request";
import { toSqliteDateTime } from "@/lib/utils";

/**
 * Вебхук для обработки платежей от FastPay Connect
 *
 * Этот endpoint должен быть указан в настройках FastPay Connect
 * для получения уведомлений о статусе платежей.
 *
 * FastPay Connect будет отправлять POST запросы на этот endpoint
 * при изменении статуса платежа.
 */
export async function POST(request: NextRequest) {
  try {
    const rawBody = await readBodyText(request);
    if (rawBody === null || rawBody.length === 0) {
      return apiError("Invalid JSON body", 400);
    }
    let payload: { event: string; data: Record<string, unknown> };
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return apiError("Invalid JSON body", 400);
    }
    const signature = request.headers.get("X-FastPay-Signature") || "";

    // Проверка подписи webhook (защита от поддельных запросов)
    const isValidSignature = verifyWebhookSignature(rawBody, signature);

    if (!isValidSignature) {
      console.error("Invalid webhook signature");
      return apiError("Invalid signature", 401);
    }

    const { event, data } = payload;

    // Обрабатываем разные типы событий
    switch (event) {
      case "payment.completed":
        await handlePaymentCompleted(data);
        break;

      case "payment.failed":
        await handlePaymentFailed(data);
        break;

      case "payment.refunded":
        await handlePaymentRefunded(data);
        break;

      default:
        console.warn(`Unhandled webhook event: ${event}`, data);
    }

    return apiOk({ message: "Webhook processed" });
  } catch (err) {
    console.error("POST /api/webhook/fastpay error:", err);
    return apiError("Internal server error", 500);
  }
}

/**
 * Проверка подписи webhook (HMAC-SHA256)
 */
function verifyWebhookSignature(rawBody: string, signature: string): boolean {
  const webhookSecret = process.env.FASTPAY_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error("FASTPAY_WEBHOOK_SECRET not configured — webhook rejected");
    return false;
  }

  try {
    const expectedSignature = createHmac("sha256", webhookSecret)
      .update(rawBody)
      .digest("hex");

    const received = Buffer.from(signature);
    const expected = Buffer.from(expectedSignature);

    if (received.length !== expected.length) return false;

    return timingSafeEqual(received, expected);
  } catch (err) {
    console.error("Webhook signature verification error:", err);
    return false;
  }
}

interface PaymentData {
  paymentId: string;
  externalPaymentId: string;
  amount?: number;
  currency?: string;
  reason?: string;
  refundAmount?: number;
  metadata?: unknown;
}

function isValidPaymentData(data: unknown): data is PaymentData {
  return (
    typeof data === "object" &&
    data !== null &&
    typeof (data as Record<string, unknown>).paymentId === "string" &&
    typeof (data as Record<string, unknown>).externalPaymentId === "string"
  );
}

/**
 * Обработка успешного платежа
 */
async function handlePaymentCompleted(data: unknown) {
  if (!isValidPaymentData(data)) {
    console.error("Invalid payment.completed payload:", data);
    return;
  }

  const db = await getDb();
  const now = toSqliteDateTime(new Date());
  const expiresAt = toSqliteDateTime(
    new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  );

  const paymentData = data;

  // Ищем платеж по externalPaymentId (наш payment_id)
  const payment = (await db
    .prepare(
      `
    SELECT id, user_id, amount, currency, status FROM payments
    WHERE id = ? OR external_payment_id = ?
  `,
    )
    .get(paymentData.externalPaymentId, paymentData.paymentId)) as
    | {
        id: string;
        user_id: string;
        amount: number;
        currency: string;
        status: string;
      }
    | undefined;

  if (!payment) {
    console.error(
      `Payment not found: ${paymentData.externalPaymentId} / ${paymentData.paymentId}`,
    );
    throw new Error("Payment not found — FastPay will retry");
  }

  // Идемпотентность: повторная доставка payment.completed не должна
  // «перезаписывать» уже обработанное/возвращённое состояние
  if (payment.status === "paid") {
    console.warn(`Duplicate payment.completed for ${payment.id} — skipped`);
    return;
  }
  if (payment.status === "refunded") {
    console.error(
      `payment.completed after refund for ${payment.id} — ignored (replay or inconsistent FastPay state)`,
    );
    return;
  }

  // Сверяем сумму и валюту: подпись HMAC подтверждает отправителя,
  // но не защищает от неверной суммы в данных платежа
  const expectedAmount = payment.amount;
  const actualAmount =
    typeof paymentData.amount === "number"
      ? paymentData.amount
      : typeof paymentData.amount === "string"
        ? parseFloat(paymentData.amount)
        : NaN;
  const expectedCurrency = payment.currency || "RUB";
  const actualCurrency = (paymentData.currency as string | undefined) || "RUB";

  const amountMatches =
    Number.isFinite(actualAmount) &&
    Math.abs(actualAmount - expectedAmount) < 0.005;
  const currencyMatches = actualCurrency.toUpperCase() === expectedCurrency.toUpperCase();

  if (!amountMatches || !currencyMatches) {
    console.error(
      `Payment amount/currency mismatch for ${payment.id}: expected ${expectedAmount} ${expectedCurrency}, got ${actualAmount} ${actualCurrency}`,
    );
    throw new Error(
      "Payment amount/currency mismatch — FastPay will retry",
    );
  }

  // Обновляем статус платежа и активируем подписку. Атомарность прежней
  // транзакции заменена CAS-условиями: каждый UPDATE выполняется только
  // при исходном статусе (WHERE status = 'pending' / 'failed' /
  // status IN ('cancelled', 'pending', 'expired')), поэтому гонка между
  // чтением и записью закрывается условием UPDATE — параллельный вебхук
  // не перезапишет уже изменённое состояние между нашими запросами
  // (serverless: несколько инстансов)
  const paid = await db
    .prepare(
      `
      UPDATE payments
      SET status = 'paid',
          external_payment_id = ?,
          updated_at = ?
      WHERE id = ? AND status = 'pending'
    `,
    )
    .run(paymentData.paymentId, now, payment.id);

  if (paid.changes === 0) {
    // Платёж уже не 'pending'. Проверяем текущее состояние:
    // - 'paid'/'refunded' — повторная доставка, пропускаем (идемпотентность);
    // - 'failed' — пользователь реально оплатил, но 30-минутная очистка
    //   (или событие payment.failed) успела пометить платёж failed раньше.
    //   FastPay не ретраит — молчаливый пропуск означал бы потерю оплаты,
    //   поэтому восстанавливаем платёж и активируем подписку.
    const current = (await db
      .prepare("SELECT status FROM payments WHERE id = ?")
      .get(payment.id)) as { status: string } | undefined;

    if (!current || current.status !== "failed") {
      return;
    }

    const restoredPayment = await db
      .prepare(
        `
        UPDATE payments
        SET status = 'paid',
            external_payment_id = ?,
            updated_at = ?
        WHERE id = ? AND status = 'failed'
      `,
      )
      .run(paymentData.paymentId, now, payment.id);

    if (restoredPayment.changes === 0) {
      // Между проверкой статуса и записью платёж успел сменить
      // состояние (например, payment.refunded) — восстановление отменяем;
      // CAS-условие status = 'failed' не даёт перезаписать чужой статус
      console.warn(
        `Payment ${payment.id} restore: no longer failed — skipped`,
      );
      return;
    }

    const sub = (await db
      .prepare(
        "SELECT id FROM subscriptions WHERE user_id = ? AND payment_id = ?",
      )
      .get(payment.user_id, payment.id)) as { id: string } | undefined;

    if (!sub) {
      // Подписка для этого платежа не найдена — данные рассинхронизированы,
      // без неё активировать нечего
      console.error(
        `Subscription not found for payment ${payment.id} — restore skipped`,
      );
      return;
    }

    // Если у пользователя уже есть активная подписка (новый платёж прошёл
    // раньше, чем пришёл late payment.completed за старый), не создаём
    // второй активный статус: платёж помечаем оплаченным для истории,
    // но восстановленную подписку не активируем. Учитываем и 'pending' —
    // она вот-вот станет активной, и две подписки не должны пересечься.
    // Истёкшая подписка (status='active', но срок прошёл) конкурентом не
    // считается: она не даёт доступа, и новая оплата должна активироваться
    const existingActive = (await db
      .prepare(
        "SELECT id FROM subscriptions WHERE user_id = ? AND status IN ('active', 'pending') AND expires_at > datetime('now') AND id != ?",
      )
      .get(payment.user_id, sub.id)) as { id: string } | undefined;

    // Восстановление может понадобиться для трёх статусов подписки:
    // - 'cancelled' — событие payment.failed или 30-минутная очистка
    //   отменили подписку после реальной оплаты;
    // - 'pending' — подписка ещё ждёт активации (гонка событий);
    // - 'expired' — очистка успела перевести истёкший/отменённый ряд
    //   в 'expired' до прихода запоздавшего payment.completed.
    // Если ряд в ином состоянии (уже 'active') — changes === 0, доступа
    // пользователь и так не потерял, пропускаем молча.
    const restored = await db
      .prepare(
        `
        UPDATE subscriptions
        SET status = ?,
            payment_id = ?,
            updated_at = ?,
            expires_at = ?
        WHERE id = ? AND status IN ('cancelled', 'pending', 'expired')
      `,
      )
      .run(
        existingActive ? "cancelled" : "active",
        payment.id,
        now,
        expiresAt,
        sub.id,
      );

    if (restored.changes === 0) {
      console.warn(
        `Payment ${payment.id} restore: subscription ${sub.id} already in a different state — left untouched`,
      );
    }

    console.warn(
      existingActive
        ? `Payment ${payment.id} was marked failed but completed — subscription kept cancelled (another one is active)`
        : `Payment ${payment.id} was marked failed but completed — subscription restored`,
    );
    return;
  }

  // Та же защита от гонки, что в restore-path: если у пользователя уже
  // активна другая подписка (оплачен параллельный платёж чуть раньше),
  // этот платёж не создаёт вторую активную подписку — иначе после двух
  // оплат было бы два активных статуса. Учитываем и 'pending' (как в
  // restore-path): параллельный pending-платёж вот-вот станет активным,
  // и две подписки не должны пересечься. Истёкшая подписка (срок прошёл,
  // но статус остался 'active' — см. expireSubscriptions) конкурентом не
  // считается: иначе повторная оплата после истечения «гасила» бы новую
  // подписку, и пользователь платил бы без доступа
  const otherActive = (await db
    .prepare(
      "SELECT id FROM subscriptions WHERE user_id = ? AND status IN ('active', 'pending') AND expires_at > datetime('now') AND payment_id != ?",
    )
    .get(payment.user_id, payment.id)) as { id: string } | undefined;

  await db
    .prepare(
      `
      UPDATE subscriptions
      SET status = ?,
          payment_id = ?,
          updated_at = ?,
          expires_at = ?
      WHERE user_id = ? AND status = 'pending' AND payment_id = ?
    `,
    )
    .run(
      otherActive ? "cancelled" : "active",
      payment.id,
      now,
      expiresAt,
      payment.user_id,
      payment.id,
    );

  // Subscription activated — extend or add webhook notifications here
}

/**
 * Обработка неудачного платежа
 */
async function handlePaymentFailed(data: unknown) {
  if (!isValidPaymentData(data)) {
    console.error("Invalid payment.failed payload:", data);
    return;
  }

  const db = await getDb();
  const now = toSqliteDateTime(new Date());

  const paymentData = data;

  const payment = (await db
    .prepare(
      `
    SELECT id, status FROM payments
    WHERE id = ? OR external_payment_id = ?
  `,
    )
    .get(paymentData.externalPaymentId, paymentData.paymentId)) as
    | { id: string; status: string }
    | undefined;

  if (!payment) {
    console.error(
      `Payment not found: ${paymentData.externalPaymentId} / ${paymentData.paymentId}`,
    );
    throw new Error("Payment not found — FastPay will retry");
  }

  // Событие пришло позже успешной оплаты или возврата — состояние не трогаем
  if (payment.status === "paid" || payment.status === "refunded") {
    console.warn(
      `Stale payment.failed for ${payment.id} (status: ${payment.status}) — ignored`,
    );
    return;
  }

  // Условный UPDATE вместо транзакции: если между чтением статуса и записью
  // платёж успел стать paid (гонка с payment.completed), CAS-условие
  // status = 'pending' не даёт перезаписать его — и подписку отменять
  // нельзя, иначе оплаченный доступ пропадёт
  const failed = await db
    .prepare(
      `
      UPDATE payments
      SET status = 'failed',
          updated_at = ?
      WHERE id = ? AND status = 'pending'
    `,
    )
    .run(now, payment.id);

  if (failed.changes !== 0) {
    await db
      .prepare(
        `
        UPDATE subscriptions
        SET status = 'cancelled',
            updated_at = ?
        WHERE payment_id = ? AND status = 'pending'
      `,
      )
      .run(now, payment.id);
  }

  console.warn(
    `Payment failed: ${paymentData.externalPaymentId} / ${paymentData.paymentId}`,
    { reason: paymentData.reason },
  );
}

/**
 * Обработка возврата средств
 */
async function handlePaymentRefunded(data: unknown) {
  if (!isValidPaymentData(data)) {
    console.error("Invalid payment.refunded payload:", data);
    return;
  }

  const db = await getDb();
  const now = toSqliteDateTime(new Date());

  const paymentData = data;

  // Look up the payment to get the internal ID
  const payment = (await db
    .prepare(
      `
    SELECT id, status FROM payments
    WHERE id = ? OR external_payment_id = ?
  `,
    )
    .get(paymentData.externalPaymentId, paymentData.paymentId)) as
    | { id: string; status: string }
    | undefined;

  if (!payment) {
    console.error(
      `Refund: payment not found: ${paymentData.externalPaymentId} / ${paymentData.paymentId}`,
    );
    throw new Error("Payment not found — FastPay will retry");
  }

  // Идемпотентность: повторный refund ничего не меняет
  if (payment.status === "refunded") {
    console.warn(`Duplicate payment.refunded for ${payment.id} — skipped`);
    return;
  }

  // Обновляем статус платежа и отменяем подписку. Прежняя транзакция
  // заменена последовательными записями: платеж помечается 'refunded'
  // безусловно по id (статус уже проверен выше), подписка переводится
  // в 'expired' CAS-условием по status — параллельное изменение статуса
  // между нашими запросами не перезаписывается
  await db
    .prepare(
      `
      UPDATE payments
      SET status = 'refunded',
          updated_at = ?
      WHERE id = ?
    `,
    )
    .run(now, payment.id);

  // Возврат средств забирает доступ СРАЗУ. Недостаточно перевести
  // подписку в 'cancelled': /api/subscription/status отдаёт отменённую
  // подписку с неистёкшим expires_at как действующую («доступ до конца
  // оплаченного периода» — это про отмену пользователем, а не про
  // возврат денег). Поэтому переводим в 'expired' и обнуляем срок
  await db
    .prepare(
      `
      UPDATE subscriptions
      SET status = 'expired',
          expires_at = datetime('now'),
          updated_at = ?
      WHERE payment_id = ? AND status IN ('active', 'pending', 'cancelled')
    `,
    )
    .run(now, payment.id);

  console.warn(
    `Payment refunded: ${paymentData.externalPaymentId} / ${paymentData.paymentId}`,
    { refundAmount: paymentData.refundAmount },
  );
}
