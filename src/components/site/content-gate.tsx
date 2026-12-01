'use client'

import * as React from 'react'
import Link from 'next/link'
import { Lock, BookOpen, CreditCard, Crown, RefreshCw } from 'lucide-react'
import { useAuth } from '@/contexts/AuthContext'
import { useSubscription } from '@/hooks/use-subscription'
import { useSubscriptionContext } from '@/contexts/SubscriptionContext'
import { SUBSCRIPTION_PRICE } from '@/lib/constants'

interface ContentGateProps {
  title: string
  subtitle: string
  children: React.ReactNode
  restricted?: boolean // Если true, требуется подписка, а не просто авторизация
  id?: string // Якорь секции: навигация (#map, #timeline и т.п.) должна вести
  // на гейт, пока контент скрыт — иначе ссылки молча «не работают»
}

export const ContentGate = React.memo(function ContentGate({
  title,
  subtitle,
  children,
  restricted = false,
  id,
}: ContentGateProps) {
  const { user, loading } = useAuth()
  const { hasSubscription, subscriptionLoading, subscriptionError } =
    useSubscription(restricted)
  const { refresh: refreshSubscription } = useSubscriptionContext()

  const isLoading = loading || (user && restricted && subscriptionLoading)

  // Проверка доступа не удалась (сеть/сервер): подписчику нельзя показывать
  // paywall, поэтому предлагаем повторить запрос, а не «Оформить подписку»
  if (user && restricted && subscriptionError) {
    return (
      <section id={id} className="py-20 md:py-28 scroll-mt-20">
        <div className="container mx-auto max-w-7xl px-4">
          <div className="mb-10 md:mb-14">
            <div className="h-0.5 w-12 rounded-full bg-primary/30 mb-4" />
            <h2 className="font-display text-2xl sm:text-3xl md:text-5xl font-semibold mb-3 sm:mb-4">
              {title}
            </h2>
            <p className="text-sm sm:text-base md:text-lg text-muted-foreground max-w-2xl">
              {subtitle}
            </p>
          </div>
          <div
            role="status"
            className="rounded-xl border border-border bg-card min-h-[240px] flex flex-col items-center justify-center gap-4 p-6 text-center"
          >
            <p className="text-sm md:text-base text-muted-foreground max-w-md">
              Не удалось проверить статус подписки. Проверьте подключение к сети
              и попробуйте ещё раз.
            </p>
            <button
              type="button"
              onClick={refreshSubscription}
              className="inline-flex items-center justify-center gap-2 h-10 px-5 rounded-lg bg-primary text-primary-foreground font-medium hover:bg-primary/90 transition-colors text-sm"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Повторить
            </button>
          </div>
        </div>
      </section>
    )
  }

  if (isLoading) {
    return (
      <section id={id} className="py-20 md:py-28 scroll-mt-20">
        <div className="container mx-auto max-w-7xl px-4">
          <div className="mb-10 md:mb-14">
            <div className="h-0.5 w-12 rounded-full bg-primary/30 mb-4" />
            <div className="h-8 w-48 bg-muted/50 rounded mb-2" />
            <div className="h-5 w-96 bg-muted/30 rounded" />
          </div>
          <div className="h-64 rounded-xl bg-muted/20 animate-pulse" />
        </div>
      </section>
    )
  }

  // Если нужна только авторизация и пользователь авторизован
  if (user && !restricted) {
    return <>{children}</>
  }

  // Если нужна подписка и она активна
  if (user && restricted && hasSubscription) {
    return <>{children}</>
  }

  return (
    <section id={id} className="py-20 md:py-28 scroll-mt-20">
      <div className="container mx-auto max-w-7xl px-4">
        <div className="mb-10 md:mb-14">
            <div className="h-0.5 w-12 rounded-full bg-primary/30 mb-4" />
            <h2 className="font-display text-2xl sm:text-3xl md:text-5xl font-semibold mb-3 sm:mb-4">{title}</h2>
            <p className="text-sm sm:text-base md:text-lg text-muted-foreground max-w-2xl">{subtitle}</p>
        </div>

        <div className="relative rounded-xl border border-border bg-card overflow-hidden min-h-[420px] md:min-h-[480px]">
          <div className="absolute top-0 left-0 right-0 h-0.5 bg-primary/40" />
          <div
            className="grid grid-cols-1 sm:grid-cols-3 gap-4 p-6 opacity-25 select-none"
            aria-hidden="true"
            inert
          >
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                className="h-36 rounded-lg border border-border/40 bg-muted/20"
              />
            ))}
          </div>
          <div
            className="absolute inset-0 flex flex-col items-center justify-center bg-gradient-to-b from-card/70 via-card/85 to-card/95 backdrop-blur-[2px]"
          >
            <span className="flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 mb-5">
              {restricted ? <Crown className="h-7 w-7 text-primary" aria-hidden="true" /> : <Lock className="h-7 w-7 text-primary" aria-hidden="true" />}
            </span>
            <p className="font-display text-2xl md:text-3xl font-semibold mb-3 text-center px-4">
              {title}
            </p>
            <p className="text-sm md:text-base text-muted-foreground mb-6 max-w-md text-center px-4">
              {restricted 
                ? 'Требуется активная подписка для доступа к этому разделу'
                : 'Войдите или зарегистрируйтесь, чтобы получить полный доступ'}
            </p>
            <div className="flex flex-col sm:flex-row gap-3 px-4 w-full max-w-xs sm:max-w-sm">
              {restricted ? (
                <>
                  <Link
                    href="/profile"
                    className="inline-flex items-center justify-center gap-2 h-11 px-5 sm:px-7 rounded-lg bg-gradient-to-r from-amber-500 to-yellow-500 text-white font-medium hover:from-amber-600 hover:to-yellow-600 transition-colors text-sm sm:text-base flex-1"
                  >
                    <CreditCard className="h-4 w-4" aria-hidden="true" />
                    Оформить подписку
                  </Link>
                  <p className="text-xs text-center text-muted-foreground mt-2">
                    Всего {SUBSCRIPTION_PRICE} ₽/мес • Полный доступ ко всем разделам
                  </p>
                </>
              ) : (
                <>
                  <Link
                    href="/login"
                    className="inline-flex items-center justify-center gap-2 h-11 px-5 sm:px-7 rounded-lg bg-primary text-primary-foreground font-medium hover:bg-primary/90 transition-colors text-sm sm:text-base flex-1"
                  >
                    <BookOpen className="h-4 w-4" aria-hidden="true" />
                    Войти
                  </Link>
                  <Link
                    href="/register"
                    className="inline-flex items-center justify-center gap-2 h-11 px-5 sm:px-7 rounded-lg border border-border bg-card/60 font-medium hover:bg-accent/10 transition-colors text-sm sm:text-base flex-1"
                  >
                    Зарегистрироваться
                  </Link>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
})
