import { appPath } from '../runtime'
import { getInitialLocale } from '../i18n'

// A new in-memory capability for each document. Never put it in cookies,
// URLs or storage shared by tabs. The normal app never provisions a guest.
let guest = ''

export async function startDemo() {
  const result = await fetch(appPath('/api/demo/session'), {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locale: getInitialLocale() }),
  })
  if (!result.ok) throw new Error('Demo unavailable')
  const session = await result.json()
  if (!/^[0-9a-f]{64}$/.test(session.guest) || !/^[0-9a-f]{32}$/.test(session.conversationId)) {
    throw new Error('Demo unavailable')
  }
  guest = session.guest
  history.replaceState(null, '', appPath('/conversations/' + session.conversationId))
  window.addEventListener('pageshow', event => {
    if (event.persisted) window.location.reload()
  })
  window.addEventListener('pagehide', () => {
    void demoFetch('/api/demo/end', { method: 'POST', keepalive: true }).catch(() => {})
    guest = ''
  })
}

export const demoFetch: typeof fetch = (input, init) => {
  const target = new URL(input instanceof Request ? input.url : String(input), location.href)
  if (!guest || target.origin !== location.origin || !target.pathname.startsWith('/api/')) {
    throw new Error('Invalid demo request')
  }
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  headers.set('X-Demo-Session', guest)
  target.pathname = appPath(target.pathname)
  const scoped = input instanceof Request ? new Request(target, input) : target
  return globalThis.fetch(scoped, { ...init, headers, credentials: 'omit', redirect: 'error' })
}
