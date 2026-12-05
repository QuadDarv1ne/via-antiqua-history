import { NextRequest } from "next/server";
import { getDb, expireSubscriptions } from "@/lib/auth/db";
import { getSession } from "@/lib/auth/utils";
import { SUBSCRIPTION_PRICE, SITE_NAME } from "@/lib/constants";
import { apiOk, apiError } from "@/lib/auth/api-response";
import { checkRateLimit, rateLimitResponse } from "@/lib/auth/rate-limit";
import { validateCsrf } from "@/lib/auth/csrf";
import { getClientIp } from "@/lib/auth/get-ip";
import { randomUUID } from "crypto";

const RATE_LIMIT = { windowMs: 15 * 60 * 1000, max: 5 };

/**
 * Ответ с данными уже существующего pending-платежа: тот же QR-код и
 * срок действия, который был назначен при создании платежа.
 */
async function previousPaymentResponse(
  db: Awaited<ReturnType<typeof getDb>>,
  paymentId: string,
  fallbackExpiresAt: string,
): Promise<Response> {
  const prev = (await db
    .prepare(
      "SELECT id, amount, sbp_phone, sbp_qr_data, created_at FROM payments WHERE id = ?",
    )
    .get(paymentId)) as
    | {
        id: string;
        amount: number;
        sbp_phone: string | null;
        sbp_qr_data: string | null;
        created_at: string;
      }
    | undefined;

  if (prev?.sbp_qr_data) {
    const { toDataURL } = await import("qrcode");
    const qrCodeUrl = await toDataURL(prev.sbp_qr_data, {
      width: 300,
      margin: 2,
    });
    // Истечение соответствует самому платежу (создан + 30 минут),
    // а не текущему моменту — иначе клиент покажет неверный отсчёт
    const actualExpiresAt = new Date(
      Date.parse(prev.created_at.replace(" ", "T") + "Z") +
        30 * 60 * 1000,
    );
    return apiOk({
      paymentId: prev.id,
      amount: prev.amount,
      phone: prev.sbp_phone || "",
      qrCodeUrl,
      qrData: prev.sbp_qr_data,
      expiresAt: Number.isFinite(actualExpiresAt.getTime())
        ? actualExpiresAt.toISOString()
        : fallbackExpiresAt,
      message: "Используйте предыдущий QR-код",
    });
  }

  return apiOk({
    paymentId,
    qrData: null,
    message: "Используйте предыдущий QR-код",
  });
}

export async function POST(_request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return apiError("Не авторизован", 401);
    }

    const csrfError = validateCsrf(_request);
    if (csrfError) return csrfError;

    const ip = getClientIp(_request);
    const rl = checkRateLimit(`sub-create:${ip}:${session.userId}`, RATE_LIMIT);
    if (!rl.allowed) {
      return rateLimitResponse(rl.resetMs);
    }

    const db = await getDb();
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    // Просроченные 'active' помечаем 'expired' до проверки «уже есть
    // активная подписка»: иначе старая истёкшая подписка вечно блокировала
    // бы покупку новой
    await expireSubscriptions();

    // Очищаем зависшие незавершённые платежи старше 30 минут.
    // НЕ используем статус 'expired': CHECK-ограничение таблицы payments
    // допускает только ('pending','paid','failed','refunded') — иначе UPDATE упадёт с SQLITE_CONSTRAINT и подписку нельзя будет купить.
    await db.prepare(
      `
      UPDATE payments SET status = 'failed', updated_at = datetime('now')
      WHERE user_id = ? AND status = 'pending' AND created_at <= datetime('now', '-30 minutes')
    `,
    ).run(session.userId);
    await db.prepare(
      `
      UPDATE subscriptions SET status = 'cancelled', updated_at = datetime('now')
      WHERE user_id = ? AND status = 'pending' AND payment_id IN (
        SELECT id FROM payments WHERE status = 'failed' AND user_id = ?
      )
    `,
    ).run(session.userId, session.userId);

    const paymentId = randomUUID();
    // Единый источник цены — константа SUBSCRIPTION_PRICE (она же показывается в UI),
    // чтобы сумма в QR-коде всегда совпадала с отображаемой ценой
    const amount = SUBSCRIPTION_PRICE;
    const phone = process.env.FASTPAY_SBP_PHONE || "";

    if (!phone) {
      return apiError(
        "Сервис оплаты временно недоступен (не задан FASTPAY_SBP_PHONE). Попробуйте позже",
        503,
      );
    }

    const sbpQrData = JSON.stringify({
      type: "sbp",
      phone,
      amount,
      currency: "RUB",
      description: `Подписка «${SITE_NAME}» — образовательный контент`,
      paymentId,
    });

    // Проверка активной подписки и свежего pending-платежа перед вставкой
    // платежа и подписки. Прежняя синхронная транзакция заменена
    // последовательными await'ами; защита от гонок — CAS-условия на стороне
    // записей: вебхук/confirm активируют подписку только условием
    // WHERE status = 'pending' AND payment_id = ?, а при уже активной другой
    // подписке гасят новую в 'cancelled' (см. webhook/fastpay), поэтому две
    // подписки не смогут стать активными одновременно. Повторный create
    // при незавершённом pending-платеже возвращает его QR вместо нового
    let result: {
      status: 'active' | 'pending' | 'created'
      paymentId: string
      subId: string | null
    };

    const activeNow = (await db
      .prepare(
        `
      SELECT id FROM subscriptions
      WHERE user_id = ? AND status = 'active' AND expires_at > datetime('now')
      LIMIT 1
    `,
      )
      .get(session.userId)) as { id: string } | undefined;

    if (activeNow) {
      result = { status: 'active', paymentId: '', subId: null }
    } else {
      const stillPending = (await db
        .prepare(
          `
      SELECT id FROM payments
      WHERE user_id = ? AND status = 'pending' AND created_at > datetime('now', '-30 minutes')
      LIMIT 1
    `,
        )
        .get(session.userId)) as { id: string } | undefined;

      if (stillPending) {
        result = { status: 'pending', paymentId: stillPending.id, subId: null }
      } else {
        await db.prepare(
          `
      INSERT INTO payments (id, user_id, amount, currency, status, payment_method, sbp_phone, sbp_qr_data)
      VALUES (?, ?, ?, ?, 'pending', 'sbp', ?, ?)
    `,
        ).run(paymentId, session.userId, amount, "RUB", phone, sbpQrData);

        const subId = randomUUID();

        await db.prepare(
          `
      INSERT INTO subscriptions (id, user_id, status, payment_id, amount, started_at, expires_at)
      VALUES (?, ?, 'pending', ?, ?, datetime('now'), datetime('now', '+30 days'))
    `,
        ).run(subId, session.userId, paymentId, amount);

        result = { status: 'created', paymentId, subId }
      }
    }

    if (result.status === 'active') {
      return apiError("У вас уже есть активная подписка", 400)
    }

    if (result.status === 'pending') {
      // Конкурентный запрос успел создать платёж между нашими проверками —
      // возвращаем его QR, а не пустой ответ
      return previousPaymentResponse(db, result.paymentId, expiresAt)
    }

    const { toDataURL } = await import("qrcode");
    const qrCodeUrl = await toDataURL(sbpQrData, { width: 300, margin: 2 });

    return apiOk({
      paymentId,
      subId: result.subId,
      amount,
      phone,
      qrCodeUrl,
      qrData: sbpQrData,
      expiresAt,
    });
  } catch (err) {
    console.error("POST /api/subscription/create error:", err);
    return apiError("Ошибка сервера", 500);
  }
}
