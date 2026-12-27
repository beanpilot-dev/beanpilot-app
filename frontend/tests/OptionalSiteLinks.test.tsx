import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppOrigins } from '../src/api/contracts/app'

const appOrigin = 'https://books.example.test:8443'
const siteOrigin = 'https://help.example.test'
const hosted = { appOrigin, siteOrigin }
const origins = vi.hoisted(() => vi.fn<() => AppOrigins | null | undefined>())
vi.mock('../src/lib/host', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/lib/host')>(),
  useAppOrigins: origins,
}))
vi.mock('../src/lib/auth-client', () => ({ signIn: {}, signUp: {} }))

describe.each([
  { language: 'en', signIn: 'Sign in', invite: 'Request an invitation', renew: 'Request a new invite',
    help: 'Help', terms: 'Terms of service', unavailable: 'You can’t request an invitation' },
  { language: 'zh-CN', signIn: '登录', invite: '申请邀请', renew: '重新申请邀请',
    help: '帮助', terms: '服务条款', unavailable: '无法申请邀请' },
])('optional site links in $language', (copy) => {
  let Login: typeof import('../src/components/Login').Login
  let ActivationPage: typeof import('../src/components/ActivationPage').ActivationPage
  let Onboarding: typeof import('../src/components/Onboarding').Onboarding
  let InviteForm: typeof import('../src/components/InviteForm').InviteForm

  beforeAll(async () => {
    // The app chooses its locale once at module load.
    vi.resetModules()
    vi.stubGlobal('navigator', { language: copy.language })
    ;({ Login } = await import('../src/components/Login'))
    ;({ ActivationPage } = await import('../src/components/ActivationPage'))
    ;({ Onboarding } = await import('../src/components/Onboarding'))
    ;({ InviteForm } = await import('../src/components/InviteForm'))
  })

  beforeEach(() => {
    vi.stubGlobal('navigator', { language: copy.language })
    vi.stubGlobal('window', { location: new URL(appOrigin) })
    origins.mockReturnValue(hosted)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    origins.mockReset()
  })

  it('keeps recovery and sign-in on the app while omitting unconfigured or invalid website links', () => {
    for (const config of [null, { appOrigin, siteOrigin: null }, { appOrigin, siteOrigin: 'https://bad.example.test:0' },
      { appOrigin: 'https://other.example.test', siteOrigin }]) {
      origins.mockReturnValue(config)
      const login = renderToStaticMarkup(<Login onLogin={vi.fn()} />)
      const activation = renderToStaticMarkup(<ActivationPage />)
      const setup = renderToStaticMarkup(<Onboarding onReady={vi.fn()} onSignOut={vi.fn()} />)
      const form = renderToStaticMarkup(<InviteForm />)
      expect(login).toContain(copy.signIn)
      expect(login).toContain('href="/forgot-password" rel="noreferrer"')
      expect(login).not.toContain('login-page__account-link')
      expect(activation).toContain(`href="${appOrigin}/"`)
      expect(activation).not.toContain(copy.renew)
      expect(setup).not.toMatch(/<a\b|setup-footer/)
      expect(form).toContain('role="status"')
      expect(form).toContain(copy.unavailable)
      expect(form).not.toMatch(/<form\b|<input\b|<a\b/)
      expect(login + activation + setup + form).not.toMatch(/#request-invite|\/landing\/|help\.example\.test/)
    }
  })

  it('shows native links to the configured site and keeps consent unchecked and required', () => {
    const login = renderToStaticMarkup(<Login onLogin={vi.fn()} />)
    const activation = renderToStaticMarkup(<ActivationPage />)
    const setup = renderToStaticMarkup(<Onboarding onReady={vi.fn()} onSignOut={vi.fn()} />)
    const form = renderToStaticMarkup(<InviteForm />)
    expect(login).toContain(`href="${siteOrigin}/#request-invite" rel="noreferrer">${copy.invite}</a>`)
    expect(activation).toContain(`href="${siteOrigin}/#request-invite" rel="noreferrer">${copy.renew}</a>`)
    expect(activation).toContain(`href="${appOrigin}/"`)
    expect(setup).toContain(`aria-label="${copy.help}"`)
    for (const path of ['/guide', '/privacy', '/security']) {
      expect(setup).toContain(`href="${siteOrigin}${path}" target="_blank" rel="noopener noreferrer"`)
    }
    expect(form).toContain(`href="${siteOrigin}/terms" target="_blank" rel="noopener noreferrer">${copy.terms}</a>`)
    expect(form).toContain(`href="${siteOrigin}/privacy"`)
    expect(form).toMatch(/<input type="checkbox" required=""/)
    expect(form).not.toContain('checked=')
  })

  it('keeps the form unavailable while public settings load', () => {
    origins.mockReturnValue(undefined)
    const form = renderToStaticMarkup(<InviteForm />)
    expect(form).toContain('role="status"')
    expect(form).not.toContain(copy.unavailable)
    expect(form).not.toContain('<form')
  })

  it('offers only owner sign-in in standalone mode even with a configured site', () => {
    const login = renderToStaticMarkup(<Login standalone onLogin={vi.fn()} />)
    expect(origins).toHaveBeenCalledWith(false)
    expect(login).toContain(copy.signIn)
    expect(login).toContain('id="login-email"')
    expect(login).toContain('id="login-password"')
    expect(login).not.toMatch(/<a\b|login-name|login-page__account-link/)
  })
})
