import { defaultLocale, Locale, MessageKey, MessageParams, messages } from './messages'

export type { Locale, MessageKey, MessageParams } from './messages'

function normalizeLocale(value: string | undefined): Locale {
  if (!value) return defaultLocale
  const normalized = value.toLowerCase()
  if (
    normalized === 'zh'
    || normalized === 'zh-cn'
    || normalized === 'zh-hans'
    || normalized === 'zh-sg'
    || normalized.startsWith('zh-hans-')
  ) {
    return 'zh-CN'
  }
  return defaultLocale
}

export function getInitialLocale(): Locale {
  if (typeof navigator === 'undefined') return defaultLocale
  return normalizeLocale(navigator.language)
}

const activeLocale = getInitialLocale()

type KeysWithParams = keyof MessageParams
type KeysWithoutParams = Exclude<MessageKey, KeysWithParams>

export function t<K extends KeysWithParams>(key: K, params: MessageParams[K]): string
export function t<K extends KeysWithoutParams>(key: K): string
export function t(key: MessageKey): string
export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
  const catalog = messages[activeLocale] ?? messages[defaultLocale]
  const value = catalog[key] ?? messages[defaultLocale][key]
  if (typeof value === 'function') return value(params)
  return value
}

export function renderCode(code: string): string {
  return code
}
