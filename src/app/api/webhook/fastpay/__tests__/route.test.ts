import { describe, it, expect, afterAll } from 'vitest'
import { createHmac, randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { NextRequest } from 'next/server'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastpay-webhook-'))
process.env.DB_PATH = path.join(tmpDir, 'test.db')
process.env.FASTPAY_WEBHOOK_SECRET = 'test-webhook-secret'

const { POST } = await import('../route')
const { getDb } = await import('@/lib/auth/db')

const SECRET = 'test-webhook-secret'

function sign(body: string): string {
  return createHmac('sha256', SECRET).update(body).digest('hex')
}

function buildRequest(payload: unknown, signature?: string): NextRequest {
  const raw = JSON.stringify(payload)
  return new NextRequest('http://localhost/api/webhook/fastpay', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(signature !== undefined ? { 'X-FastPay-Signature': signature } : {}),
    },
    body: raw,
  })
}

async function seedPayment(userId: string, amount = 999) {
  const db = await getDb()
  const paymentId = randomUUID()
  const subId = randomUUID()
  await db.prepare(
    `INSERT INTO users (id, email, password_hash, name)
     VALUES (?, ?, ?, ?)`,
  ).run(userId, `${userId}@test.local`, 'hash', 'Test User')
  await db.prepare(
    `INSERT INTO payments (id, user_id, amount, currency, status, payment_method)
     VALUES (?, ?, ?, 'RUB', 'pending', 'sbp')`,
  ).run(paymentId, userId, amount)
  await db.prepare(
    `INSERT INTO subscriptions (id, user_id, status, payment_id, amount, expires_at)
     VALUES (?, ?, 'pending', ?, ?, datetime('now', '+30 days'))`,
  ).run(subId, userId, paymentId, amount)
  return { paymentId, subId }
}

async function paymentRow(paymentId: string) {
  return (await (await getDb())
    .prepare(`SELECT status, external_payment_id FROM payments WHERE id = ?`)
    .get(paymentId)) as { status: string; external_payment_id: string | null }
}

async function subscriptionRow(subId: string) {
  return (await (await getDb())
    .prepare(
      `SELECT status, expires_at FROM subscriptions WHERE id = ?`,
    )
    .get(subId)) as { status: string; expires_at: string }
}

afterAll(async () => {
  ;(await getDb()).close()
  // Windows: libSQL может отпускать файл БД с задержкой после close() —
  // EPERM при очистке tmp не должен ронять набор тестов
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    // tmpdir очищается ОС
  }
})

describe('POST /api/webhook/fastpay', () => {
  it('rejects requests without a signature (401)', async () => {
    const res = await POST(buildRequest({ event: 'payment.completed', data: {} }))
    expect(res.status).toBe(401)
  })

  it('rejects requests with an invalid signature (401)', async () => {
    const res = await POST(
      buildRequest(
        { event: 'payment.completed', data: {} },
        'invalid-signature',
      ),
    )
    expect(res.status).toBe(401)
  })

  it('activates subscription on a valid payment.completed', async () => {
    const userId = randomUUID()
    const { paymentId, subId } = await seedPayment(userId)
    const payload = {
      event: 'payment.completed',
      data: {
        paymentId: 'fastpay-1',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('paid')
    expect((await paymentRow(paymentId)).external_payment_id).toBe('fastpay-1')
    expect((await subscriptionRow(subId)).status).toBe('active')
  })

  it('is idempotent: duplicate payment.completed does not re-extend expiry', async () => {
    const userId = randomUUID()
    const { paymentId, subId } = await seedPayment(userId)
    const payload = {
      event: 'payment.completed',
      data: {
        paymentId: 'fastpay-2',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    const body = JSON.stringify(payload)
    const sig = sign(body)
    await POST(buildRequest(payload, sig))
    const expiresAfterFirst = (await subscriptionRow(subId)).expires_at
    await POST(buildRequest(payload, sig))
    expect((await paymentRow(paymentId)).status).toBe('paid')
    expect((await subscriptionRow(subId)).expires_at).toBe(expiresAfterFirst)
  })

  it('throws on amount mismatch so FastPay retries (payment stays pending)', async () => {
    const userId = randomUUID()
    const { paymentId } = await seedPayment(userId)
    const payload = {
      event: 'payment.completed',
      data: {
        paymentId: 'fastpay-3',
        externalPaymentId: paymentId,
        amount: 1,
        currency: 'RUB',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(500)
    expect((await paymentRow(paymentId)).status).toBe('pending')
  })

  it('rejects payment.completed for an unknown payment (500, retry)', async () => {
    const payload = {
      event: 'payment.completed',
      data: {
        paymentId: 'fastpay-4',
        externalPaymentId: 'no-such-payment',
        amount: 999,
        currency: 'RUB',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(500)
  })

  it('marks pending payment as failed on payment.failed', async () => {
    const userId = randomUUID()
    const { paymentId } = await seedPayment(userId)
    const payload = {
      event: 'payment.failed',
      data: {
        paymentId: 'fastpay-5',
        externalPaymentId: paymentId,
        reason: 'cancelled_by_user',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('failed')
  })

  it('cancels the pending subscription on payment.failed', async () => {
    const userId = randomUUID()
    const { paymentId, subId } = await seedPayment(userId)
    const payload = {
      event: 'payment.failed',
      data: {
        paymentId: 'fastpay-5b',
        externalPaymentId: paymentId,
        reason: 'expired',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('failed')
    expect((await subscriptionRow(subId)).status).toBe('cancelled')
  })

  it('restores a payment marked failed by cleanup when it actually completed', async () => {
    const userId = randomUUID()
    const { paymentId, subId } = await seedPayment(userId)
    const db = await getDb()
    // Имитируем 30-минутную очистку из /api/subscription/create:
    // платёж и подписка помечены failed/cancelled, но пользователь оплатил QR.
    await db.prepare(
      `UPDATE payments SET status = 'failed', updated_at = datetime('now') WHERE id = ?`,
    ).run(paymentId)
    await db.prepare(
      `UPDATE subscriptions SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?`,
    ).run(subId)

    const payload = {
      event: 'payment.completed',
      data: {
        paymentId: 'fastpay-5c',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('paid')
    expect((await paymentRow(paymentId)).external_payment_id).toBe('fastpay-5c')
    expect((await subscriptionRow(subId)).status).toBe('active')
  })

  it('ignores stale payment.failed after a completed payment', async () => {
    const userId = randomUUID()
    const { paymentId } = await seedPayment(userId)
    const completed = {
      event: 'payment.completed',
      data: {
        paymentId: 'fastpay-6',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    await POST(buildRequest(completed, sign(JSON.stringify(completed))))
    const failed = {
      event: 'payment.failed',
      data: { paymentId: 'fastpay-6', externalPaymentId: paymentId },
    }
    const res = await POST(buildRequest(failed, sign(JSON.stringify(failed))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('paid')
  })

  it('keeps a paid subscription active when a stale payment.failed arrives', async () => {
    // Регрессия: changes===0 в payment.failed не должен отменять активную
    // подписку (раньше платёж помечался failed, а подписка — cancelled,
    // если событие приходило с опозданием после оплаты)
    const userId = randomUUID()
    const { paymentId, subId } = await seedPayment(userId)
    const completed = {
      event: 'payment.completed',
      data: {
        paymentId: 'stale-failed-1',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    await POST(buildRequest(completed, sign(JSON.stringify(completed))))
    const failed = {
      event: 'payment.failed',
      data: { paymentId: 'stale-failed-1', externalPaymentId: paymentId },
    }
    const res = await POST(buildRequest(failed, sign(JSON.stringify(failed))))
    expect(res.status).toBe(200)
    expect((await subscriptionRow(subId)).status).toBe('active')
  })

  it('restores a subscription that was swept to expired when payment completed late', async () => {
    // Сценарий: платёж помечен failed, подписка отменена и успела пройти
    // через expireSubscriptions() в 'expired', а затем приходит запоздавший
    // payment.completed. Подписка должна активироваться, а не «застрять»
    const userId = randomUUID()
    const { paymentId, subId } = await seedPayment(userId)
    const db = await getDb()
    await db.prepare(
      `UPDATE payments SET status = 'failed', updated_at = datetime('now') WHERE id = ?`,
    ).run(paymentId)
    await db.prepare(
      `UPDATE subscriptions SET status = 'expired', updated_at = datetime('now') WHERE id = ?`,
    ).run(subId)

    const payload = {
      event: 'payment.completed',
      data: {
        paymentId: 'expired-restore-1',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('paid')
    expect((await subscriptionRow(subId)).status).toBe('active')
  })

  it('restores a pending subscription when payment completed late', async () => {
    // Сценарий: payment.failed успел пометить платёж failed, но подписка
    // осталась pending (гонка) — запоздавший payment.completed должен
    // активировать её, а не оставить пользователя без доступа
    const userId = randomUUID()
    const { paymentId, subId } = await seedPayment(userId)
    const db = await getDb()
    await db.prepare(
      `UPDATE payments SET status = 'failed', updated_at = datetime('now') WHERE id = ?`,
    ).run(paymentId)
    // Подписка остаётся 'pending'

    const payload = {
      event: 'payment.completed',
      data: {
        paymentId: 'pending-restore-1',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('paid')
    expect((await subscriptionRow(subId)).status).toBe('active')
  })

  it('throws on payment.failed for an unknown payment (500, retry)', async () => {
    const payload = {
      event: 'payment.failed',
      data: {
        paymentId: 'fastpay-7',
        externalPaymentId: 'no-such-payment',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(500)
  })

  it('revokes access on payment.refunded: marks refunded and expires the subscription', async () => {
    const userId = randomUUID()
    const { paymentId, subId } = await seedPayment(userId)
    const completed = {
      event: 'payment.completed',
      data: {
        paymentId: 'fastpay-8',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    await POST(buildRequest(completed, sign(JSON.stringify(completed))))
    const refunded = {
      event: 'payment.refunded',
      data: {
        paymentId: 'fastpay-8',
        externalPaymentId: paymentId,
        refundAmount: 999,
      },
    }
    const res = await POST(buildRequest(refunded, sign(JSON.stringify(refunded))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('refunded')
    // 'expired' + срок в прошлом: статус-эндпоинт отдаёт 'cancelled' с
    // неистёкшим сроком как ДЕЙСТВУЮЩУЮ подписку, поэтому одного 'cancelled'
    // после возврата денег недостаточно — доступ остался бы оплаченным
    expect((await subscriptionRow(subId)).status).toBe('expired')
    const stillActive = await (await getDb())
      .prepare(
        `SELECT id FROM subscriptions
         WHERE id = ? AND status IN ('active', 'cancelled') AND expires_at > datetime('now')`,
      )
      .get(subId)
    expect(stillActive).toBeUndefined()
  })

  it('is idempotent: duplicate payment.refunded is skipped', async () => {
    const userId = randomUUID()
    const { paymentId } = await seedPayment(userId)
    const refunded = {
      event: 'payment.refunded',
      data: {
        paymentId: 'fastpay-9',
        externalPaymentId: paymentId,
        refundAmount: 999,
      },
    }
    const body = JSON.stringify(refunded)
    const sig = sign(body)
    const first = await POST(buildRequest(refunded, sig))
    expect(first.status).toBe(200)
    const second = await POST(buildRequest(refunded, sig))
    expect(second.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('refunded')
  })

  it('ignores payment.completed after refunded (replay protection)', async () => {
    const userId = randomUUID()
    const { paymentId } = await seedPayment(userId)
    const refunded = {
      event: 'payment.refunded',
      data: {
        paymentId: 'fastpay-10',
        externalPaymentId: paymentId,
        refundAmount: 999,
      },
    }
    await POST(buildRequest(refunded, sign(JSON.stringify(refunded))))
    const replayed = {
      event: 'payment.completed',
      data: {
        paymentId: 'fastpay-10',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    const res = await POST(buildRequest(replayed, sign(JSON.stringify(replayed))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('refunded')
  })

  it('activates a new subscription when a previous one has expired', async () => {
    // Сценарий «заплатил второй раз через месяц»: старая подписка осталась
    // status='active' (срок прошёл, sweep не успел или ещё не вызван).
    // Она НЕ должна считаться конкурентом — иначе новая оплата гасилась бы
    // в 'cancelled' и пользователь платил бы без доступа
    const userId = randomUUID()
    const db = await getDb()
    // seedPayment создаёт пользователя + новый pending-платёж и подписку
    const { paymentId, subId } = await seedPayment(userId)
    // Затем добавляем «старую» истёкшую подписку того же пользователя:
    // статус 'active', но срок давно прошёл (sweep ещё не выполнялся)
    const oldSubId = randomUUID()
    const oldPaymentId = randomUUID()
    await db.prepare(
      `INSERT INTO payments (id, user_id, amount, currency, status, payment_method)
       VALUES (?, ?, 999, 'RUB', 'paid', 'sbp')`,
    ).run(oldPaymentId, userId)
    await db.prepare(
      `INSERT INTO subscriptions (id, user_id, status, payment_id, amount, started_at, expires_at)
       VALUES (?, ?, 'active', ?, 999, datetime('now', '-40 days'), datetime('now', '-10 days'))`,
    ).run(oldSubId, userId, oldPaymentId)

    const payload = {
      event: 'payment.completed',
      data: {
        paymentId: 'expired-renewal-1',
        externalPaymentId: paymentId,
        amount: 999,
        currency: 'RUB',
      },
    }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(200)
    expect((await paymentRow(paymentId)).status).toBe('paid')
    // Новая подписка АКТИВНА, несмотря на «висящую» старую
    expect((await subscriptionRow(subId)).status).toBe('active')
    // Активная подписка ровно одна (с будущим сроком действия)
    const activeCount = (await db
      .prepare(
        `SELECT COUNT(*) as n FROM subscriptions
         WHERE user_id = ? AND status = 'active' AND expires_at > datetime('now')`,
      )
      .get(userId)) as { n: number }
    expect(activeCount.n).toBe(1)
  })

  it('returns 200 for unknown events without changing state', async () => {
    const payload = { event: 'unknown.event', data: {} }
    const res = await POST(buildRequest(payload, sign(JSON.stringify(payload))))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.ok).toBe(true)
  })

  it('does not create two active subscriptions when two payments complete', async () => {
    // Реальный сценарий: платёж A задерживается банком, пользователь создаёт
    // платёж B, оба в итоге оплачиваются. Активной должна остаться одна
    // подписка — иначе доступ «покупается дважды»
    const userId = randomUUID()
    const db = await getDb()
    const { paymentId: payA } = await seedPayment(userId)
    const payB = randomUUID()
    const subB = randomUUID()
    await db.prepare(
      `INSERT INTO payments (id, user_id, amount, currency, status, payment_method)
       VALUES (?, ?, 999, 'RUB', 'pending', 'sbp')`,
    ).run(payB, userId)
    await db.prepare(
      `INSERT INTO subscriptions (id, user_id, status, payment_id, amount, expires_at)
       VALUES (?, ?, 'pending', ?, 999, datetime('now', '+30 days'))`,
    ).run(subB, userId, payB)

    const completeA = {
      event: 'payment.completed',
      data: {
        paymentId: 'race-A',
        externalPaymentId: payA,
        amount: 999,
        currency: 'RUB',
      },
    }
    const completeB = {
      event: 'payment.completed',
      data: {
        paymentId: 'race-B',
        externalPaymentId: payB,
        amount: 999,
        currency: 'RUB',
      },
    }
    await POST(buildRequest(completeA, sign(JSON.stringify(completeA))))
    await POST(buildRequest(completeB, sign(JSON.stringify(completeB))))

    expect((await paymentRow(payA)).status).toBe('paid')
    expect((await paymentRow(payB)).status).toBe('paid')
    const activeCount = (await db
      .prepare(
        `SELECT COUNT(*) as n FROM subscriptions WHERE user_id = ? AND status = 'active'`,
      )
      .get(userId)) as { n: number }
    expect(activeCount.n).toBe(1)
  })
})

describe('verifyWebhookSignature edge cases', () => {
  it('rejects valid signature when secret is missing', async () => {
    const saved = process.env.FASTPAY_WEBHOOK_SECRET
    delete process.env.FASTPAY_WEBHOOK_SECRET
    try {
      const payload = { event: 'payment.completed', data: {} }
      const body = JSON.stringify(payload)
      const res = await POST(buildRequest(payload, sign(body)))
      expect(res.status).toBe(401)
    } finally {
      process.env.FASTPAY_WEBHOOK_SECRET = saved
    }
  })
})
