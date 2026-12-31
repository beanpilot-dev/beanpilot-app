import type { ReactNode } from 'react'
import { ArrowLeft } from 'lucide-react'
import { Brand } from './Brand'
import { t } from '../i18n'
import { SetupShell } from './SetupShell'
import '../account.css'

interface Props {
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
  busy?: boolean
  standalone?: boolean
}

export function AccountActionLayout({ title, description, children, busy = false, loginHref, extraLink }: Omit<Props, 'standalone'> & {
  loginHref?: string
  extraLink?: ReactNode
}) {
  return <SetupShell>
    <main className="setup-main account-action" aria-labelledby="account-heading" aria-busy={busy}>
      <h1 id="account-heading">{title}</h1>
      {description && <p className="login-page__description">{description}</p>}
      {children}
      <div className="account-action__links">
        <a className="link" href={loginHref ?? '/'} rel="noreferrer">
          <ArrowLeft size={16} aria-hidden="true"/>{loginHref ? t('activation.goToLogin') : t('forgotPassword.backToLogin')}
        </a>
        {extraLink}
      </div>
    </main>
  </SetupShell>
}

export function AccountLayout({ title, description, children, busy = false, standalone = false }: Props) {
  return (
    <div className="login-page">
      <header className="login-page__header"><Brand /></header>
      <main className="login-page__main">
        <section className="login-page__intro" aria-labelledby="account-intro-heading">
          <h2 id="account-intro-heading">
            {standalone ? t('owner.headline') : t('auth.headlineLead')}<br />
            <span>{standalone ? t('owner.accent') : t('auth.headlineAccent')}</span>
          </h2>
          <p>{standalone ? t('owner.description') : t('auth.productDescription')}</p>
        </section>
        <section className="login-page__panel" aria-labelledby="account-heading" aria-busy={busy}>
          <h1 id="account-heading">{title}</h1>
          {description && <p className="login-page__description">{description}</p>}
          {children}
        </section>
      </main>
      <footer className="login-page__footer">© {new Date().getFullYear()} {t('app.name')}</footer>
    </div>
  )
}
