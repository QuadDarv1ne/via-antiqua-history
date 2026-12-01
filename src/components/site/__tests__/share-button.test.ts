import { describe, it, expect } from 'vitest'
import { resolveShareUrl } from '@/components/site/share-button'

const PAGE = 'https://via-antiqua.example/history'

describe('resolveShareUrl', () => {
  it('до гидрации (адрес неизвестен) возвращает пустую строку', () => {
    // Пустой url в соцсетях/буфере обмена — баг: кнопка не должна
    // показывать пустую ссылку, пока window.location ещё не прочитан
    expect(resolveShareUrl(undefined, '')).toBe('')
    expect(resolveShareUrl('#greece', '')).toBe('')
  })

  it('без href возвращает адрес текущей страницы', () => {
    expect(resolveShareUrl(undefined, PAGE)).toBe(PAGE)
  })

  it('относительный якорь разрешается от текущей страницы', () => {
    expect(resolveShareUrl('#greece', PAGE)).toBe(`${PAGE}#greece`)
  })

  it('абсолютный href сохраняется как есть', () => {
    const absolute = 'https://example.com/page'
    expect(resolveShareUrl(absolute, PAGE)).toBe(absolute)
  })

  it('некорректный href не ломает поделиться — отдаём текущую страницу', () => {
    expect(resolveShareUrl('http://[', PAGE)).toBe(PAGE)
  })
})
