import { afterEach, describe, expect, it, vi } from 'vitest'
import { getAdminRedirect, getAppOrigin, getInviteRequestUrl, getLandingUrl } from '../src/lib/host'
import { getAppOrigins } from '../src/api/app'
import { oauthRedirectTarget } from '../src/lib/oauth-redirect'

const appOrigin = 'https://books.example.test:8443'
const siteOrigin = 'https://help.example.org'
const config = { appOrigin, siteOrigin }
afterEach(() => vi.unstubAllGlobals())

describe('application and optional site origins', () => {
  it.each([
    'http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000',
    'http://127.0.0.1:5296', 'https://app.example.test', appOrigin,
  ])('stays on %s without guessing a website', (origin) => {
    vi.stubGlobal('window', { location: new URL(origin) })
    expect(getAppOrigin()).toBe(origin)
    expect(getInviteRequestUrl(origin)).toBeUndefined()
    expect(getLandingUrl(origin, '/guide', { appOrigin: origin, siteOrigin: null })).toBeUndefined()
  })

  it.each([
    [appOrigin, siteOrigin],
    ['http://app.example.test:3000', 'http://site.example.test:3000'],
    ['http://localhost:3000', 'http://127.0.0.1:8000'],
  ])('uses the explicit %s and %s pair', (appOrigin, siteOrigin) => {
    const config = { appOrigin, siteOrigin }
    vi.stubGlobal('window', { location: new URL(siteOrigin) })
    expect(getAppOrigin(config)).toBe(appOrigin)
    expect(getInviteRequestUrl(appOrigin, config)).toBe(siteOrigin + '/#request-invite')
    for (const path of ['/guide', '/guide#mcp', '/guide#github', '/security', '/privacy', '/terms?lang=zh']) {
      expect(getLandingUrl(appOrigin, path, config)).toBe(siteOrigin + path)
    }
  })

  it('does not redirect from a third origin or accept malformed settings', () => {
    const foreign = 'https://books.example.test'
    vi.stubGlobal('window', { location: new URL(foreign) })
    expect(getAppOrigin(config)).toBe(foreign)
    expect(getLandingUrl(foreign, '/guide', config)).toBeUndefined()
    for (const value of ['javascript:alert(1)', '//foreign.test', 'https://a@foreign.test', 'https://*.test',
      'https://foreign.test/path', 'https://foreign.test?', 'https://foreign.test#', 'https:\\foreign.test']) {
      expect(getInviteRequestUrl(appOrigin, { appOrigin, siteOrigin: value })).toBeUndefined()
      expect(getLandingUrl(appOrigin, '/guide', { appOrigin: value, siteOrigin })).toBeUndefined()
    }
  })

  it('moves legacy admin navigation from the exact configured website to the app only', () => {
    vi.stubGlobal('window', { location: new URL(siteOrigin + '/admin?next=//foreign.test#fragment') })
    expect(getAdminRedirect(config)).toBe(appOrigin + '/admin')
    expect(getAdminRedirect({ ...config, siteOrigin: null })).toBeUndefined()
    expect(getAdminRedirect({ ...config, appOrigin: 'http://foreign.test' })).toBeUndefined()
    expect(getAdminRedirect({ ...config, appOrigin: 'https://user@foreign.test' })).toBeUndefined()
    for (const origin of [appOrigin, 'https://site.example.org.evil.test', 'https://site.example.org:444']) {
      vi.stubGlobal('window', { location: new URL(origin + '/admin') })
      expect(getAdminRedirect(config)).toBeUndefined()
    }
    vi.stubGlobal('window', { location: new URL('http://site.example.test:3000/admin') })
    expect(getAdminRedirect({ appOrigin: 'http://app.example.test:3000', siteOrigin: 'http://site.example.test:3000' }))
      .toBe('http://app.example.test:3000/admin')
  })

  it('rejects absolute and ambiguous site paths', () => {
    for (const path of ['//foreign.test', '/\\foreign.test', 'https://foreign.test', 'javascript:alert(1)', '/\n/foreign.test']) {
      expect(getLandingUrl(appOrigin, path, config)).toBeUndefined()
    }
  })

  it('loads public settings without credentials, redirects or a referring URL', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(config)))
    vi.stubGlobal('fetch', fetch)
    await expect(getAppOrigins()).resolves.toEqual(config)
    expect(fetch).toHaveBeenCalledWith('/api/app/origins', {
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
    })
  })
})

describe('signed OAuth redirects', () => {
  it.each([
    'https://client.test/callback', 'http://localhost:4800/callback',
    'http://127.0.0.1:4800/callback', 'http://[::1]:4800/callback',
  ])('accepts a public client callback to %s', (value) => {
    expect(oauthRedirectTarget(value, appOrigin)).toBe(value)
    expect(oauthRedirectTarget('/mcp/consent', appOrigin)).toBe(appOrigin + '/mcp/consent')
  })
  it.each([
    '', '//foreign.test', '/\\foreign.test', 'https:\\foreign.test', 'https:foreign.test',
    'http://127.0.0.1.foreign.test/cb', 'http://127.1/cb', 'http://[::2]/cb',
    'https://@foreign.test', 'https://client.test/callback#', 'javascript:alert(1)',
    'https://client.test/\ncallback', 'https://*.test/callback', 'http://127.0.0.1:0/cb',
  ])('rejects %s', (value) => {
    expect(() => oauthRedirectTarget(value, appOrigin)).toThrow()
  })
})
