import { isGuest, setOwnerRuntime } from './runtime'
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './index.css'
import './ledger-access.css'
import './approvals.css'
import { startDemo } from './api/demo'
import { getAppMode } from './api/app'
import type { AppMode } from './api/contracts/app'
import { getAdminRedirect, loadAppOrigins } from './lib/host'
import { t } from './i18n'

const root = ReactDOM.createRoot(document.getElementById('root')!)

function renderApp(mode: AppMode) {
  setOwnerRuntime(mode.mode === 'standalone')
  root.render(<React.StrictMode><App mode={mode} /></React.StrictMode>)
}

function showRetry() {
  root.render(<div className="app-loading">{t('error.generic')}
    <button className="setup-button setup-button--filled" onClick={() => location.reload()}>{t('setup.tryAgain')}</button>
  </div>)
}

async function start() {
  if (isGuest()) {
    await startDemo()
    return renderApp({ mode: 'hosted' })
  }
  const mode = await getAppMode()
  if (mode.mode === 'hosted' && window.location.pathname === '/admin') {
    // Resolve the legacy site address before any session request or login form.
    const config = await loadAppOrigins()
    if (!config) return showRetry()
    const target = getAdminRedirect(config)
    if (target) return window.location.replace(target)
  }
  renderApp(mode)
}

root.render(<div className="app-loading">{t('app.loading')}</div>)
void start().catch(showRetry)
