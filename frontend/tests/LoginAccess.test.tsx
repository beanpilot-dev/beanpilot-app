import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { Login } from '../src/components/Login'

// Run Login's effects without a DOM emulator. Render its final controls separately.
let controls: ReactNode
vi.mock('../src/components/AccountLayout', () => ({
  AccountLayout: ({ children }: { children: ReactNode }) => {
    controls = children
    return null
  },
}))
vi.mock('../src/lib/auth-client', () => ({ signIn: {}, signUp: {} }))
afterEach(() => vi.unstubAllGlobals())

it('skips account lookups for the owner and respects the registration policy on hosted sign-in', async () => {
  const appOrigin = 'https://books.example.test'
  const siteOrigin = 'https://site.example.test'
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('document', new EventTarget())
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    document, location: new URL(appOrigin), HTMLIFrameElement: class {},
  }))
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument: document })
  const root = createRoot(container as unknown as Element)
  let registration = new Response(JSON.stringify({ openRegistration: true }))
  const fetch = vi.fn(async (url: string) => {
    if (url === '/api/app/origins') return new Response(JSON.stringify({ appOrigin, siteOrigin }))
    if (url === '/api/auth/registration-status') return registration
    throw new Error('Unexpected request')
  })
  vi.stubGlobal('fetch', fetch)
  try {
    await act(async () => root.render(<Login standalone onLogin={vi.fn()} />))
    expect(fetch).not.toHaveBeenCalled()
    expect(renderToStaticMarkup(controls)).not.toMatch(/<a\b|login-page__account-link/)

    await act(async () => root.render(<Login key="open" onLogin={vi.fn()} />))
    expect(renderToStaticMarkup(controls)).toContain('Sign up')
    expect(renderToStaticMarkup(controls)).not.toContain('#request-invite')

    for (const status of [200, 503]) {
      registration = new Response(JSON.stringify({ openRegistration: false }), { status })
      await act(async () => root.render(<Login key={status} onLogin={vi.fn()} />))
      expect(renderToStaticMarkup(controls)).not.toContain('Sign up')
      expect(renderToStaticMarkup(controls)).toContain(`href="${siteOrigin}/#request-invite"`)
    }
    expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual([
      '/api/app/origins', ...Array(3).fill('/api/auth/registration-status'),
    ])
  } finally {
    act(() => root.unmount())
  }
})
