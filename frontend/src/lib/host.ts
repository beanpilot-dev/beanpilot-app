import { useEffect, useState } from 'react'
import { getAppOrigins } from '../api/app'
import type { AppOrigins } from '../api/contracts/app'
import { isGuest } from '../runtime'

// The admin bootstrap and account pages share a single request per page.
let pending: Promise<AppOrigins | null> | undefined
export function loadAppOrigins(): Promise<AppOrigins | null> {
  pending ??= getAppOrigins().catch(() => null)
  return pending
}

// undefined only while loading, null when disabled or unavailable.
export function useAppOrigins(enabled = true): AppOrigins | null | undefined {
  const [origins, setOrigins] = useState<AppOrigins | null>()
  const shouldLoad = enabled && !isGuest()
  useEffect(() => {
    if (shouldLoad) void loadAppOrigins().then(setOrigins)
  }, [shouldLoad])
  return shouldLoad ? origins : null
}

function parsePublicUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return undefined
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || /[@%*,]/.test(authority) || /[\s\\\u0000-\u001f\u007f]/.test(value)) return undefined
  try {
    const url = new URL(value)
    if (url.port === '0') return undefined
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && authority.toLowerCase().replace(/:\d+$/, '') !== url.hostname) return undefined
    return url
  } catch {
    return undefined
  }
}

function isOrigin(value: unknown): value is string {
  return typeof value === 'string' && parsePublicUrl(value)?.origin === value
}

export function getDocumentationUrl(value: string | null | undefined): string | undefined {
  const url = parsePublicUrl(value)
  return url?.protocol === 'https:' ? url.href : undefined
}

export function getAppOrigin(config?: AppOrigins | null): string {
  const current = window.location.origin
  if (config && isOrigin(config.appOrigin) && current === config.siteOrigin && isOrigin(current)
    && (!current.startsWith('https:') || config.appOrigin.startsWith('https:'))) {
    return config.appOrigin
  }
  return isOrigin(current) ? current : ''
}

export function getAdminRedirect(config: AppOrigins): string | undefined {
  const app = getAppOrigin(config)
  return app && app !== window.location.origin ? app + '/admin' : undefined
}

export function getLandingUrl(origin: string, path = '/', config?: AppOrigins | null): string | undefined {
  if (!config || !isOrigin(config.appOrigin) || !isOrigin(config.siteOrigin)) return undefined
  if (origin !== config.appOrigin && origin !== config.siteOrigin) return undefined
  if (!/^\/(?!\/)/.test(path) || /[\\\u0000-\u001f\u007f]/.test(path)) return undefined
  const target = new URL(path, config.siteOrigin)
  return target.origin === config.siteOrigin ? target.href : undefined
}

export function getInviteRequestUrl(origin: string, config?: AppOrigins | null): string | undefined {
  return getLandingUrl(origin, '/#request-invite', config)
}
