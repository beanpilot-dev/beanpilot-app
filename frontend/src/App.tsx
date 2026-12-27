import { isGuest, appPath, currentAppPath } from './runtime'
import { useEffect, useState } from 'react'
import type { Conversation } from './api/contracts/chat'
import type { AppMode } from './api/contracts/app'
import { OwnerInitialization } from './components/OwnerSetup'
import { getAppFeatureFlags } from './api/app'
import { getConversation, isPendingConversationTitle } from './api/conversations'
import { getGitHubStatus } from './api/workspace'
import type { GitHubIntegrationStatus, WorkspaceGitHubStatus } from './api/contracts/workspace'
import { triggerCacheWarmup } from './api/cache-warmup'
import { SidebarView } from './components/Sidebar'
import { Onboarding } from './components/Onboarding'
import { Login } from './components/Login'
import { ActivationPage } from './components/ActivationPage'
import { ForgotPasswordPage } from './components/ForgotPasswordPage'
import { ResetPasswordPage } from './components/ResetPasswordPage'
import { McpApprovalPage } from './components/McpApprovalPage'
import { McpConsentPage } from './components/McpConsentPage'
import { McpProfilePage } from './components/McpProfilePage'
import { McpConnectionsPage } from './components/McpConnectionsPage'
import { AdminView } from './views/AdminView'
import { ChatView } from './views/ChatView'
import { WorkspaceOverview } from './components/WorkspaceOverview'
import { WorkspaceHeader } from './components/WorkspaceHeader'
import { useSession, signOut } from './lib/auth-client'
import { t } from './i18n'
import { createTitleRecovery } from './hooks/conversation-titles'
import { useConversationList } from './hooks/useConversationList'
import { AppRoute, conversationPath, parseAppRoute, workspaceRouteRedirect } from './app-navigation'

function readStoredBoolean(key: string, fallback: boolean): boolean {
  try {
    if (isGuest()) return fallback
    const value = window.localStorage.getItem(key)
    if (value === 'true') return true
    if (value === 'false') return false
  } catch {
    return fallback
  }
  return fallback
}

function useStoredBoolean(key: string, fallback: boolean): [boolean, (value: boolean) => void] {
  const [storedValue, setStoredValue] = useState(() => readStoredBoolean(key, fallback))

  const updateStoredValue = (value: boolean) => {
    setStoredValue(value)
    if (isGuest()) return
    try {
      window.localStorage.setItem(key, String(value))
    } catch {
      // Local storage is best-effort UI preference persistence.
    }
  }

  return [storedValue, updateStoredValue]
}

export default function App({ mode }: { mode: AppMode }) {
  const path = currentAppPath()
  if (mode.mode === 'standalone') {
    if (!mode.initialized) return <OwnerInitialization />
  } else {
    if (path === '/login' && new URLSearchParams(window.location.search).has('sig')) {
      return <Login oauthQuery={window.location.search.slice(1)} onLogin={() => window.location.reload()} />
    }
    if (path.startsWith('/activate')) return <ActivationPage />
    if (path === '/forgot-password') return <ForgotPasswordPage />
    if (path.startsWith('/reset-password')) return <ResetPasswordPage />
    if (path === '/mcp/consent') return <McpConsentPage />
  }
  return <SessionRoutes standalone={mode.mode === 'standalone'} />
}

function SessionRoutes({ standalone }: { standalone: boolean }) {
  const { data: session, isPending } = useSession()
  const [leaving, setLeaving] = useState(false)
  const [signOutFailed, setSignOutFailed] = useState(false)
  async function leave() {
    if (leaving) return
    setLeaving(true)
    setSignOutFailed(false)
    try {
      const result = await signOut()
      if (result.error) throw result.error
      window.location.reload()
    } catch {
      setSignOutFailed(true)
      setLeaving(false)
    }
  }

  if (isPending && !session) return <div className="app-loading">{t('app.loading')}</div>
  if (!session?.user) {
    if (isGuest()) {
      return (
        <div className="app-loading">
          <span>{t('demo.sessionEnded')}</span>
          <button className="setup-button setup-button--filled" onClick={() => window.location.reload()}>{t('setup.tryAgain')}</button>
        </div>
      )
    }
    return <Login standalone={standalone} onLogin={() => window.location.reload()} />
  }

  // Keep the original URL through sign-in. A session switch discards any
  // open credential dialog, exact review or in-flight status request.
  const path = currentAppPath()
  const userId = session.user.id
  if (path.startsWith('/approve/')) {
    const id = path.slice('/approve/'.length)
    return /^[a-zA-Z0-9_-]+$/.test(id)
      ? <McpApprovalPage key={userId} proposalId={id} />
      : <div className="app-loading">{t('mcpApproval.loadError')}</div>
  }
  if (/^\/mcp\/connections\/[^/]+$/.test(path)) {
    return <McpProfilePage connectionId={path.split('/')[3]} />
  }
  return <>
    {signOutFailed && <p className="topbar__error" role="alert">{t('auth.signOutFailed')}</p>}
    {path === '/mcp'
      ? <McpConnectionsPage key={userId} standalone={standalone} onSignOut={leave} />
      : <Workspace key={userId} standalone={standalone} sessionUserId={userId} onSignOut={leave} />}
  </>
}

function Workspace({ standalone, sessionUserId, onSignOut }: {
  standalone: boolean
  sessionUserId: string
  onSignOut: () => void
}) {
  const [route, setRoute] = useState<AppRoute>(() => parseAppRoute(currentAppPath()))
  const [activeConv, setActiveConv] = useState<Conversation | null>(null)
  const [draftKey, setDraftKey] = useState(0)
  const [conversationRefreshKey, setConversationRefreshKey] = useState(0)
  const [titles] = useState(createTitleRecovery)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarPinned, setSidebarPinned] = useStoredBoolean('beanpilot.sidebarPinned', true)
  const [infoPanePinned, setInfoPanePinned] = useStoredBoolean('beanpilot.infoPanePinned', true)
  const [workspaceStatus, setWorkspaceStatus] = useState<GitHubIntegrationStatus | null>(null)
  const [githubStatus, setGithubStatus] = useState<WorkspaceGitHubStatus | null>(null)
  const [checkingWorkspace, setCheckingWorkspace] = useState(!standalone)
  const [workspaceCheckFailed, setWorkspaceCheckFailed] = useState(false)
  const [workspaceRefreshKey, setWorkspaceRefreshKey] = useState(0)
  const [showContextInspector, setShowContextInspector] = useState(false)
  const [enableChatAttachments, setEnableChatAttachments] = useState(false)
  const activeId = route.kind === 'conversation' ? route.conversationId : null
  const inPlayground = route.kind === 'playground' || route.kind === 'conversation'
  const setupCompleted = githubStatus?.ledger_snapshot?.setup_status === 'completed'
  const showSidebar = inPlayground && !checkingWorkspace && (workspaceStatus === 'ready' || setupCompleted)
  const { conversations, loading, mergeConversation } = useConversationList(
    showSidebar ? sessionUserId : undefined, activeId, conversationRefreshKey,
  )
  const onboardingReturn = ['onboarding_status', 'onboarding_reason', 'github_status', 'github_reason', 'request_id']
    .some((key) => new URLSearchParams(window.location.search).has(key))

  const replaceRoute = (nextPath: string) => {
    window.history.replaceState(window.history.state, '', appPath(nextPath))
    setRoute(parseAppRoute(currentAppPath()))
  }

  const pushRoute = (nextPath: string) => {
    window.history.pushState({}, '', appPath(nextPath))
    setRoute(parseAppRoute(currentAppPath()))
  }

  useEffect(() => {
    const handlePopState = () => {
      setDraftKey((value) => value + 1)
      setActiveConv(null)
      setRoute(parseAppRoute(currentAppPath()))
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  useEffect(() => {
    if (standalone) return
    let cancelled = false
    if (workspaceStatus === null) {
      setCheckingWorkspace(true)
    }
    setWorkspaceCheckFailed(false)
    getGitHubStatus({ recheck: route.kind !== 'overview' })
      .then((result) => {
        if (!cancelled) {
          setGithubStatus(result)
          setWorkspaceStatus(result.workspace.integration_status)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setWorkspaceStatus(null)
          setGithubStatus(null)
          setWorkspaceCheckFailed(true)
        }
      })
      .finally(() => {
        if (!cancelled) setCheckingWorkspace(false)
      })
    return () => {
      cancelled = true
    }
  }, [standalone, sessionUserId, workspaceRefreshKey])

  useEffect(() => {
    if (standalone || checkingWorkspace) return
    const redirect = workspaceRouteRedirect(
      route,
      workspaceStatus,
      githubStatus?.ledger_snapshot?.setup_status ?? null,
      onboardingReturn,
    )
    if (redirect === '/onboarding') {
      replaceRoute(`/onboarding${window.location.search}${window.location.hash}`)
    } else if (redirect) {
      replaceRoute(redirect)
    }
  }, [checkingWorkspace, route.kind, standalone, workspaceStatus, githubStatus?.ledger_snapshot?.setup_status, onboardingReturn])

  useEffect(() => {
    if (standalone || route.kind === 'admin' || workspaceStatus !== 'ready') return
    triggerCacheWarmup()
  }, [sessionUserId, standalone, route.kind, workspaceStatus])

  useEffect(() => {
    if (standalone || route.kind === 'admin' || workspaceStatus !== 'ready') {
      setShowContextInspector(false)
      setEnableChatAttachments(false)
      return
    }
    let cancelled = false
    getAppFeatureFlags()
      .then((flags) => {
        if (!cancelled) {
          setShowContextInspector(flags.showContextInspector)
          setEnableChatAttachments(flags.enableChatAttachments)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setShowContextInspector(false)
          setEnableChatAttachments(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [standalone, route.kind, workspaceStatus])

  useEffect(() => {
    if (standalone || route.kind === 'admin' || workspaceStatus !== 'ready') return
    if (route.kind !== 'conversation') {
      setActiveConv(null)
      return
    }
    if (activeConv?.id === route.conversationId) return

    let cancelled = false
    setActiveConv(null)
    getConversation(route.conversationId)
      .then((conversation) => {
        if (!cancelled) setActiveConv(conversation)
      })
      .catch(() => {
        if (!cancelled) {
          setActiveConv(null)
          replaceRoute('/playground')
        }
      })
    return () => {
      cancelled = true
    }
  }, [activeConv?.id, route, standalone, workspaceStatus])

  // Keep checking earlier titles when switching chats within the same session.
  useEffect(() => () => titles.clear(), [sessionUserId, titles])

  const handleSelect = (conv: Conversation) => {
    setDraftKey((value) => value + 1)
    setActiveConv(conv)
    pushRoute(conversationPath(conv.id))
    setSidebarOpen(false)
  }

  const handleBack = () => {
    setActiveConv(null)
    setDraftKey((value) => value + 1)
    pushRoute('/playground')
  }

  const handleConversationCreated = (conv: Conversation) => {
    setActiveConv(conv)
    mergeConversation(conv)
    replaceRoute(conversationPath(conv.id))
    setConversationRefreshKey((value) => value + 1)
    if (isPendingConversationTitle(conv)) titles.watch(conv.id, handleConversationUpdated)
  }

  const handleConversationUpdated = (conv: Conversation) => {
    titles.stop(conv.id)
    mergeConversation(conv)
    setActiveConv((current) => current?.id === conv.id && isPendingConversationTitle(current)
      ? { ...current, name: conv.name }
      : current)
    setConversationRefreshKey((value) => value + 1)
  }

  const handleNewConversation = () => {
    setActiveConv(null)
    setDraftKey((value) => value + 1)
    pushRoute('/playground')
    setSidebarOpen(false)
  }

  const handleWorkspaceNavigate = (path: '/' | '/playground') => {
    if (path === '/playground') {
      setActiveConv(null)
      setDraftKey((value) => value + 1)
    }
    pushRoute(path)
  }

  if (checkingWorkspace && route.kind !== 'admin') {
    return <div className="app-loading">{t('app.loading')}</div>
  }

  if (standalone) {
    return <WorkspaceOverview standalone onNavigate={handleWorkspaceNavigate} onSignOut={onSignOut} />
  }

  if (route.kind === 'admin') {
    return <AdminView />
  }

  if (workspaceStatus === null) {
    return (
      <div className="app-loading">
        <span>{workspaceCheckFailed ? t('error.generic') : t('app.loading')}</span>
        {workspaceCheckFailed && (
          <button
            className="setup-button setup-button--filled"
            type="button"
            onClick={() => setWorkspaceRefreshKey((value) => value + 1)}
          >
            {t('setup.tryAgain')}
          </button>
        )}
      </div>
    )
  }

  if ((workspaceStatus !== 'ready' && !setupCompleted) || (route.kind === 'onboarding' && onboardingReturn)) {
    return (
      <Onboarding
        onReady={(conversationId) => {
          setWorkspaceStatus('ready')
          setConversationRefreshKey((value) => value + 1)
          setCheckingWorkspace(true)
          setWorkspaceRefreshKey((value) => value + 1)
          replaceRoute(conversationId ? conversationPath(conversationId) : '/playground')
        }}
        onSignOut={onSignOut}
      />
    )
  }

  if (route.kind === 'overview' && githubStatus) {
    return (
      <WorkspaceOverview
        status={githubStatus}
        onStatusChange={(result) => {
          setGithubStatus(result)
          setWorkspaceStatus(result.workspace.integration_status)
        }}
        onNavigate={handleWorkspaceNavigate}
        onSignOut={onSignOut}
      />
    )
  }

  const confirmedUnavailable = githubStatus?.github_check?.status === 'app_removed'
    || githubStatus?.github_check?.status === 'suspended'
    || githubStatus?.github_check?.status === 'repository_access_removed'
    || githubStatus?.github_check?.status === 'unavailable'
  const workspaceReady = workspaceStatus === 'ready' && !confirmedUnavailable
  const loadingConversation = route.kind === 'conversation' && activeConv?.id !== route.conversationId

  return (
    <div className="app">
      <WorkspaceHeader
        page="playground"
        onNavigate={handleWorkspaceNavigate}
        onSignOut={onSignOut}
        conversationTitle={activeConv
          ? isPendingConversationTitle(activeConv) ? t('conversation.title.generating') : activeConv.name
          : t('conversation.start.title')}
        conversationTag={activeConv?.tag}
        sidebarPinned={sidebarPinned}
        onSidebarPinnedChange={setSidebarPinned}
        showContextInspector={showContextInspector}
        infoPanePinned={infoPanePinned}
        onInfoPanePinnedChange={setInfoPanePinned}
        onMenuClick={() => setSidebarOpen((value) => !value)}
      />

      {sidebarOpen && (
        <div className="sidebar-overlay sidebar-overlay--visible" onClick={() => setSidebarOpen(false)} />
      )}

      <div className={`app__body ${sidebarPinned ? '' : 'app__body--sidebar-unpinned'}`}>
        <SidebarView
          activeId={activeId}
          conversations={conversations}
          loading={loading}
          draftActive={workspaceReady && route.kind === 'playground'}
          onSelect={handleSelect}
          onNew={handleNewConversation}
          sidebarOpen={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
        />

        <div className="main-area">
          {workspaceReady && loadingConversation ? (
            <div role="status" className="app-loading">{t('app.loading')}</div>
          ) : workspaceReady ? (
            <ChatView
              key={`chat-${draftKey}`}
              conversation={activeConv}
              onBack={handleBack}
              onConversationCreated={handleConversationCreated}
              onConversationUpdated={handleConversationUpdated}
              infoPanePinned={infoPanePinned}
              onInfoPanePinnedChange={setInfoPanePinned}
              showContextInspector={showContextInspector}
              enableChatAttachments={enableChatAttachments}
            />
          ) : (
            <section className="workspace-unavailable" aria-labelledby="workspace-unavailable-title">
              <h1 id="workspace-unavailable-title">{t('overview.playgroundUnavailable')}</h1>
              <p>{t('overview.playgroundUnavailableBody')}</p>
              <button className="workspace-button workspace-button--primary" type="button" onClick={() => pushRoute('/')}>{t('overview.returnToOverview')}</button>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
