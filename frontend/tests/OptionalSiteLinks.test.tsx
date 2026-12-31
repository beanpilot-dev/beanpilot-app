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
    help: 'Help' },
  { language: 'zh-CN', signIn: '登录', invite: '申请邀请', renew: '重新申请邀请',
    help: '帮助' },
])('optional site links in $language', (copy) => {
  let Login: typeof import('../src/components/Login').Login
  let ActivationPage: typeof import('../src/components/ActivationPage').ActivationPage
  let ForgotPasswordPage: typeof import('../src/components/ForgotPasswordPage').ForgotPasswordPage
  let ResetPasswordPage: typeof import('../src/components/ResetPasswordPage').ResetPasswordPage
  let Onboarding: typeof import('../src/components/Onboarding').Onboarding

  beforeAll(async () => {
    // The app chooses its locale once at module load.
    vi.resetModules()
    vi.stubGlobal('navigator', { language: copy.language })
    ;({ Login } = await import('../src/components/Login'))
    ;({ ActivationPage } = await import('../src/components/ActivationPage'))
    ;({ ForgotPasswordPage } = await import('../src/components/ForgotPasswordPage'))
    ;({ ResetPasswordPage } = await import('../src/components/ResetPasswordPage'))
    ;({ Onboarding } = await import('../src/components/Onboarding'))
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

  it('keeps recovery and sign-in on the app while website links are loading, absent or invalid', () => {
    for (const config of [undefined, null, { appOrigin, siteOrigin: null }, { appOrigin, siteOrigin: 'https://bad.example.test:0' },
      { appOrigin: 'https://other.example.test', siteOrigin }]) {
      origins.mockReturnValue(config)
      const login = renderToStaticMarkup(<Login onLogin={vi.fn()} />)
      const activation = renderToStaticMarkup(<ActivationPage />)
      const setup = renderToStaticMarkup(<Onboarding onReady={vi.fn()} onSignOut={vi.fn()} />)
      expect(login).toContain(copy.signIn)
      expect(login).toContain('href="/forgot-password" rel="noreferrer"')
      expect(login).not.toContain('login-page__account-link')
      expect(activation).toContain(`href="${appOrigin}/"`)
      expect(activation).not.toContain(copy.renew)
      expect(setup).not.toMatch(/<a\b|setup-footer/)
      expect(login + activation + setup).not.toMatch(/#request-invite|\/landing\/|help\.example\.test/)
    }
  })

  it('links to the configured invitation form and setup help', () => {
    const login = renderToStaticMarkup(<Login onLogin={vi.fn()} />)
    const activation = renderToStaticMarkup(<ActivationPage />)
    const setup = renderToStaticMarkup(<Onboarding onReady={vi.fn()} onSignOut={vi.fn()} />)
    expect(login).toContain(`href="${siteOrigin}/#request-invite" rel="noreferrer">${copy.invite}</a>`)
    expect(activation).toContain(`href="${siteOrigin}/#request-invite" rel="noreferrer">${copy.renew}</a>`)
    expect(activation).toContain(`href="${appOrigin}/"`)
    expect(setup).toContain(`aria-label="${copy.help}"`)
    for (const path of ['/guide', '/privacy', '/security']) {
      expect(setup).toContain(`href="${siteOrigin}${path}" target="_blank" rel="noopener noreferrer"`)
    }
  })

  it('keeps the original sign-in layout separate from activation and password recovery', () => {
    const login = renderToStaticMarkup(<Login onLogin={vi.fn()} />)
    expect(login).toContain('login-page__intro')
    expect(login).not.toMatch(/account-action|setup-shell|setup-footer/)
    const forgot = renderToStaticMarkup(<ForgotPasswordPage />)
    expect(forgot).toMatch(/id="forgot-email".*type="email".*required=""/)
    const reset = renderToStaticMarkup(<ResetPasswordPage />)
    expect(reset).toContain('role="alert"')
    expect(reset).toMatch(/type="submit" disabled=""/)
    for (const html of [forgot, reset, renderToStaticMarkup(<ActivationPage />)]) {
      expect(html).toContain('setup-main account-action')
      expect(html).not.toContain('login-page__intro')
      expect(html).toContain(`href="${siteOrigin}/guide" target="_blank" rel="noopener noreferrer"`)
      expect(html.match(/<h1 /g)).toHaveLength(1)
    }
  })

  it('keeps both new password fields and their independent controls without reflecting the reset parameter', () => {
    vi.stubGlobal('window', { location: new URL('/reset-password?token=fixture-only', appOrigin) })
    const reset = renderToStaticMarkup(<ResetPasswordPage />)
    expect(reset.match(/type="password"/g)).toHaveLength(2)
    expect(reset.match(/minLength="8"/gi)).toHaveLength(2)
    expect(reset.match(/aria-pressed="false"/g)).toHaveLength(2)
    expect(reset).not.toMatch(/fixture-only|disabled=""|role="alert"/)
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
