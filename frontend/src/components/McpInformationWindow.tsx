import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { Brand } from './Brand'
import { t } from '../i18n'
import { CredentialField } from './McpCredentialField'

export interface McpInformationTarget { window: Window; root: HTMLElement }
export interface McpInformationValues {
  endpoint: string
  clientId?: string
  clientSecret?: string | null
  callback?: string
  token?: string | null
  publicClient?: boolean
}

/** Reserve the window during the click, before issuing a one-time credential. */
export function openMcpInformationWindow(): McpInformationTarget | null {
  const child = window.open('about:blank', '_blank')
  if (!child) return null
  child.opener = null
  const base = child.document.createElement('base')
  base.href = `${window.location.origin}/`
  child.document.head.appendChild(base)
  child.document.title = `BeanPilot · ${t('mcpProfile.information')}`
  child.document.documentElement.lang = document.documentElement.lang
  document.querySelectorAll('link[rel="icon"], link[rel="stylesheet"], style').forEach(style => child.document.head.appendChild(style.cloneNode(true)))
  const root = child.document.createElement('div')
  child.document.body.appendChild(root)
  return { window: child, root }
}

export function closeMcpInformationWindow(target: McpInformationTarget) {
  if (target.window.closed) return
  target.window.onbeforeunload = null
  target.window.close()
}

export function McpInformationPanel({ values, pending, onDismiss }: {
  values: McpInformationValues
  pending: boolean
  onDismiss: () => void
}) {
  const secretVisible = Boolean(values.token || values.clientSecret)
  if (pending) return <p role="status">{t('auth.pleaseWait')}</p>
  return <section className="mcp-profile__content">
    {secretVisible && <p className="mcp-profile__notice">{values.token ? t('mcpSetup.tokenOnce') : t('mcpSetup.once')}</p>}
    <CredentialField label="Base URL" value={values.endpoint} />
    {values.clientId && <CredentialField label={t('mcpSetup.id')} value={values.clientId} />}
    {values.clientSecret && <CredentialField label={t('mcpSetup.secret')} value={values.clientSecret} />}
    {values.callback && <CredentialField label={t('mcpSetup.callback')} value={values.callback} />}
    {values.token && <CredentialField label="Bearer token" value={values.token} />}
    {values.publicClient && <small>{t('mcpSetup.noSecret')}</small>}
    <div className="mcp-profile__actions">
      <button className="workspace-button workspace-button--primary" type="button" onClick={onDismiss}>
        {secretVisible ? t('mcpSetup.saved') : t('mcpSetup.close')}
      </button>
    </div>
  </section>
}

export function McpInformationWindow({ target, values, pending, onDismiss }: {
  target: McpInformationTarget
  values: McpInformationValues
  pending: boolean
  onDismiss: (target: McpInformationTarget) => void
}) {
  const secretVisible = Boolean(values.token || values.clientSecret)
  useEffect(() => {
    const child = target.window
    child.onbeforeunload = pending || secretVisible ? event => { event.preventDefault(); event.returnValue = ''; return '' } : null
    const gone = () => onDismiss(target)
    child.addEventListener('pagehide', gone)
    const timer = window.setInterval(() => { if (child.closed) onDismiss(target) }, 500)
    return () => {
      child.onbeforeunload = null
      child.removeEventListener('pagehide', gone)
      window.clearInterval(timer)
    }
  }, [target, secretVisible, pending, onDismiss])
  return createPortal(<div className="workspace-home mcp-information">
    <header className="topbar"><Brand /></header>
    <main className="workspace-overview mcp-profile-page">
      <div className="mcp-profile">
        <header className="mcp-profile__intro"><h1>{t('mcpProfile.information')}</h1></header>
        <McpInformationPanel values={values} pending={pending} onDismiss={() => onDismiss(target)} />
      </div>
    </main>
  </div>, target.root)
}
