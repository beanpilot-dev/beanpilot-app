import { isGuest, appPath, currentAppPath } from './runtime'
import { useEffect, useRef, useState } from 'react'
import type { Conversation } from './api/contracts/chat'
import type { AppMode, WorkspaceCapabilities } from './api/contracts/app'
import { OwnerInitialization } from './components/OwnerSetup'
import { useWorkspaceCapabilities } from './hooks/useWorkspaceCapabilities'
import { useMcpLedger } from './hooks/useMcpLedger'
import { useChatDrafts } from './hooks/useChatDrafts'
import { getConversation, isPendingConversationTitle } from './api/conversations'
import { getGitHubStatus } from './api/workspace'
import type { GitHubIntegrationStatus, WorkspaceGitHubStatus } from './api/contracts/workspace'
import { triggerCacheWarmup } from './api/cache-warmup'
import { ownerBindingKey } from './api/http'
import { Onboarding } from './components/Onboarding'
import { Login } from './components/Login'
import { ActivationPage } from './components/ActivationPage'
import { ForgotPasswordPage } from './components/ForgotPasswordPage'
import { ResetPasswordPage } from './components/ResetPasswordPage'
import { McpApprovalPage } from './components/McpApprovalPage'
import { McpConsentPage } from './components/McpConsentPage'
import { McpProfilePage } from './components/McpProfilePage'
import { ModelSettingsPage } from './components/ModelSettingsPage'
import { McpConnectionsPage } from './components/McpConnectionsPage'
import { AdminView } from './views/AdminView'
import { ChatView } from './views/ChatView'
import type { GuideChat } from './components/LedgerMemory'
import { WorkspaceOverview } from './components/WorkspaceOverview'
import { WorkspaceShell } from './components/WorkspaceShell'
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
  if (!standalone && path === '/admin') return <AdminView />
  return <>
    {signOutFailed && <p className="topbar__error" role="alert">{t('auth.signOutFailed')}</p>}
    <Workspace key={userId} standalone={standalone} sessionUserId={userId} onSignOut={leave} />
  </>
}

interface WorkspaceProps {
  standalone: boolean
  sessionUserId: string
  onSignOut: () => void
}

function Workspace({ standalone, sessionUserId, onSignOut }: WorkspaceProps) {
  const [route, setRoute] = useState<AppRoute>(() => parseAppRoute(currentAppPath()))
  const { capabilities, error, retry, refresh } = useWorkspaceCapabilities(sessionUserId, standalone)
  const [workspaceStatus, setWorkspaceStatus] = useState<GitHubIntegrationStatus | null>(null)
  const [githubStatus, setGithubStatus] = useState<WorkspaceGitHubStatus | null>(null)
  const [checkingWorkspace, setCheckingWorkspace] = useState(!standalone)
  const [workspaceCheckFailed, setWorkspaceCheckFailed] = useState(false)
  const [workspaceRefreshKey, setWorkspaceRefreshKey] = useState(0)
  const setupCompleted = githubStatus?.ledger_snapshot?.setup_status === 'completed'
  const onboardingReturn = ['onboarding_status', 'onboarding_reason', 'github_status', 'github_reason', 'request_id']
    .some((key) => new URLSearchParams(window.location.search).has(key))

  const replaceRoute = (nextPath: string) => {
    const state = { ...window.history.state }
    delete state.beanpilotDraft
    window.history.replaceState(state, '', appPath(nextPath))
    setRoute(parseAppRoute(currentAppPath()))
  }

  const pushRoute = (nextPath: string) => {
    window.history.pushState({}, '', appPath(nextPath))
    setRoute(parseAppRoute(currentAppPath()))
  }

  useEffect(() => {
    const handlePopState = () => {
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

  const onConnectionsPage = route.kind === 'mcp'
  // Leaving Overview cancels its local health check. Refresh a stale binding
  // here as well so connection creation can recover without a full reload.
  const needsHealthCheck = onConnectionsPage && !!githubStatus?.repository
    && githubStatus.github_check?.status !== 'healthy'
  useEffect(() => {
    if (standalone || !needsHealthCheck) return
    let cancelled = false
    void getGitHubStatus().then(result => {
      if (!cancelled) {
        setGithubStatus(result)
        setWorkspaceStatus(result.workspace.integration_status)
      }
    }).catch(() => { /* Keep the last known status and the return link. */ })
    return () => { cancelled = true }
  }, [standalone, needsHealthCheck, githubStatus?.repository?.id])

  if (checkingWorkspace || (!capabilities && !error)) {
    return <div className="app-loading">{t('app.loading')}</div>
  }

  if (!capabilities || (!standalone && !onConnectionsPage && !githubStatus)) {
    const failed = error || workspaceCheckFailed
    return <div className="app-loading" role="status">
      <span>{failed ? t('error.generic') : t('app.loading')}</span>
      {failed && <button className="setup-button setup-button--filled" type="button"
        onClick={error ? retry : () => setWorkspaceRefreshKey(value => value + 1)}>
        {t('setup.tryAgain')}
      </button>}
      {failed && <button className="setup-button" type="button" onClick={onSignOut}>{t('auth.signOut')}</button>}
    </div>
  }

  if (!standalone && !onConnectionsPage && ((workspaceStatus !== 'ready' && !setupCompleted)
    || (route.kind === 'onboarding' && onboardingReturn))) {
    return <Onboarding
      onReady={(conversationId) => {
        setCheckingWorkspace(true)
        setWorkspaceRefreshKey(value => value + 1)
        replaceRoute(conversationId ? conversationPath(conversationId) : '/playground')
      }}
      onSignOut={onSignOut}
    />
  }

  const bindingKey = standalone ? ownerBindingKey() : workspaceBindingKey(githubStatus)
  return <WorkspaceContent key={bindingKey} {...{
    standalone, sessionUserId, onSignOut, route, capabilities, githubStatus, bindingKey, pushRoute, replaceRoute,
    refreshCapabilities: refresh,
  }} onStatusChange={result => {
    setGithubStatus(result)
    setWorkspaceStatus(result.workspace.integration_status)
  }} />
}

// A health check may advance HEAD. Only switching the actual binding should
// discard in-memory drafts, conversation metadata and the live stream owner.
function workspaceBindingKey(status: WorkspaceGitHubStatus | null) {
  const ledger = status?.ledger_snapshot
  return JSON.stringify([status?.workspace.id, status?.repository?.id, status?.repository?.default_branch,
    ledger?.entry_path, ledger?.sidecar_main_path, ledger?.sidecar_write_dir])
}

interface ContentProps extends WorkspaceProps {
  route: AppRoute
  capabilities: WorkspaceCapabilities
  githubStatus: WorkspaceGitHubStatus | null
  bindingKey: string
  pushRoute: (path: string) => void
  replaceRoute: (path: string) => void
  refreshCapabilities: () => void
  onStatusChange: (status: WorkspaceGitHubStatus) => void
}

function WorkspaceContent({
  standalone, sessionUserId, onSignOut, route, capabilities, githubStatus, bindingKey,
  pushRoute, replaceRoute, refreshCapabilities, onStatusChange,
}: ContentProps) {
  const [sidebarPinned, setSidebarPinned] = useStoredBoolean('beanpilot.sidebarPinned', true)
  const [infoPanePinned, setInfoPanePinned] = useStoredBoolean('beanpilot.infoPanePinned', true)
  const [conversationRefreshKey, setConversationRefreshKey] = useState(0)
  const [titles] = useState(createTitleRecovery)
  const drafts = useChatDrafts(sessionUserId, bindingKey)
  const [chat, setChat] = useState<{ conversation: Conversation | null; instance: number } | null>(null)
  // A background response cannot replace a non-current history entry. Only
  // put an opaque marker in history, keeping its resolution in this binding.
  const draftMarker = useRef<string | null>(null)
  const [resolvedDrafts] = useState(() => new Map<string, string>())
  const [composerBusy, setComposerBusy] = useState(false)
  const [focusTarget, setFocusTarget] = useState<string | null>()
  const activeConv = chat?.conversation
  const activeId = route.kind === 'conversation' ? route.conversationId : null
  const confirmedUnavailable = githubStatus?.github_check?.status === 'app_removed'
    || githubStatus?.github_check?.status === 'suspended'
    || githubStatus?.github_check?.status === 'repository_access_removed'
    || githubStatus?.github_check?.status === 'unavailable'
  const models = !!(capabilities.hasModelSettings && capabilities.canManageModels)
  const workspaceReady = standalone || (githubStatus?.workspace.integration_status === 'ready' && !confirmedUnavailable)
  const canCreate = capabilities.canCreateConversation && workspaceReady
  const canReadHistory = capabilities.canReadConversations && (workspaceReady ||
    githubStatus?.ledger_snapshot?.setup_status === 'completed')
  const inPlayground = (route.kind === 'playground' || route.kind === 'conversation')
    && (capabilities.canReadConversations || capabilities.canCreateConversation)
  const page = inPlayground ? 'playground' : route.kind === 'mcp' ? 'mcp'
    : route.kind === 'models' && models ? 'models' : 'overview'
  const access = useMcpLedger(standalone, !isGuest() && (page === 'mcp' || page === 'overview' || !!capabilities.legacyMcpDetection),
    githubStatus?.github_check?.status, capabilities.canManageConnections)
  const connections = capabilities.canManageConnections && (!capabilities.legacyMcpDetection
    || (!access.checking && !access.disabled))

  const { conversations, loading, mergeConversation } = useConversationList(
    canReadHistory ? sessionUserId : undefined, activeConv?.id ?? null, conversationRefreshKey,
  )

  useEffect(() => {
    if (workspaceReady && canCreate) triggerCacheWarmup()
  }, [workspaceReady, canCreate])

  // An application page can hide the chat. Only selecting another conversation
  // (or a new draft) takes ownership away from its stream.
  function openConversation(conversation: Conversation | null) {
    setChat(current => current && current.conversation?.id === conversation?.id
      ? current : { conversation, instance: (current?.instance ?? 0) + 1 })
  }

  useEffect(() => {
    if (route.kind === 'playground' && canCreate) {
      const resolved = resolvedDrafts.get(window.history.state?.beanpilotDraft)
      if (resolved) {
        replaceRoute(conversationPath(resolved))
        return
      }
      draftMarker.current ??= String(performance.timeOrigin + performance.now())
      window.history.replaceState({ ...window.history.state, beanpilotDraft: draftMarker.current }, '')
      openConversation(null)
      return
    }
    if (!activeId || activeId === activeConv?.id || !canReadHistory || !workspaceReady) return
    const controller = new AbortController()
    void getConversation(activeId, controller.signal).then(conversation => {
      if (!controller.signal.aborted) openConversation(conversation)
    }).catch(() => {
      if (!controller.signal.aborted) replaceRoute(canCreate ? '/playground' : '/')
    })
    return () => controller.abort()
  }, [route, activeConv?.id, canCreate, canReadHistory, workspaceReady])

  useEffect(() => () => titles.clear(), [titles])

  function navigate(path: string) {
    if (currentAppPath() !== path) pushRoute(path)
  }

  function handleSelect(conv: Conversation) {
    openConversation(conv)
    navigate(conversationPath(conv.id))
  }

  function handleNewConversation() {
    openConversation(null)
    navigate('/playground')
  }

  function handleConversationCreated(conv: Conversation) {
    setChat(current => current && { ...current, conversation: conv })
    mergeConversation(conv)
    if (capabilities.hasModelSettings && !canReadHistory) refreshCapabilities()
    // The first SSE chunk can arrive after switching to overview or connections.
    if (draftMarker.current) resolvedDrafts.set(draftMarker.current, conv.id)
    draftMarker.current = null
    if (currentAppPath() === '/playground') replaceRoute(conversationPath(conv.id))
    if (isPendingConversationTitle(conv)) titles.watch(conv.id, handleConversationUpdated)
  }

  function handleConversationUpdated(conv: Conversation) {
    titles.stop(conv.id)
    mergeConversation(conv)
    setChat(current => current?.conversation?.id === conv.id && isPendingConversationTitle(current.conversation)
      ? { ...current, conversation: { ...current.conversation, name: conv.name } } : current)
    setConversationRefreshKey(value => value + 1)
  }

  // The document only links to an ordinary composer. Resolve the recipient
  // against the same ledger before offering an existing chat or a new draft.
  const resume = activeConv && !activeConv.account_whitelist?.length && !composerBusy
    && canReadHistory && (canCreate || capabilities.hasModelSettings)
  const guideChat: GuideChat | undefined = !isGuest() && workspaceReady && capabilities.canApprove !== false
    && (resume || (canCreate && (!composerBusy || activeConv))) ? {
      currentId: resume ? activeConv.id : null,
      canCreate,
      open(id) {
        setFocusTarget(id)
        if (id) navigate(conversationPath(id))
        else handleNewConversation()
      },
    } : undefined
  useEffect(() => { if (!inPlayground || focusTarget !== activeId) setFocusTarget(undefined) }, [route])

  const requestedChat = !!chat && (activeId ? activeConv?.id === activeId : !activeConv)
  const allowed = workspaceReady && (activeId ? canReadHistory : canCreate)
  const title = activeConv && requestedChat
    ? isPendingConversationTitle(activeConv) ? t('conversation.title.generating') : activeConv.name
    : activeId ? t('app.loading') : t('conversation.start.title')

  return (
    <WorkspaceShell
      page={page}
      showBetaBadge={!standalone}
      connections={connections}
      models={models}
      canCreate={canCreate}
      canReadHistory={canReadHistory}
      activeId={activeId}
      conversations={conversations}
      loading={loading}
      draftActive={route.kind === 'playground' && canCreate}
      onSelect={handleSelect}
      onNew={handleNewConversation}
      onNavigate={navigate}
      onSignOut={onSignOut}
      conversationTitle={title}
      conversationTag={requestedChat ? activeConv?.tag : null}
      sidebarPinned={sidebarPinned}
      onSidebarPinnedChange={setSidebarPinned}
      showContextInspector={inPlayground && allowed && capabilities.showContextInspector}
      infoPanePinned={infoPanePinned}
      onInfoPanePinnedChange={setInfoPanePinned}
    >
      {page === 'overview' && (standalone
        ? <WorkspaceOverview guideChat={guideChat} standalone access={access} />
        : githubStatus && <WorkspaceOverview guideChat={guideChat} status={githubStatus} onStatusChange={onStatusChange} access={access} />)}
      {page === 'mcp' && <McpConnectionsPage guideChat={guideChat} standalone={standalone} status={githubStatus}
        access={access} onBackToOverview={() => navigate('/')} />}
      {page === 'models' && <ModelSettingsPage
        attachments={capabilities.enableChatAttachments}
        onChanged={refreshCapabilities}
        onReturn={chat && (activeConv || canCreate) ? () => navigate(activeConv ? conversationPath(activeConv.id) : '/playground') : undefined}
        onConnections={connections ? () => navigate('/mcp') : undefined}
        onChat={canCreate ? handleNewConversation : undefined}
      />}
      <div className="main-area" hidden={!inPlayground}>
        {inPlayground && !allowed && (
          <section className="workspace-unavailable" aria-labelledby="workspace-unavailable-title">
            <h1 id="workspace-unavailable-title">{t('overview.playgroundUnavailable')}</h1>
            <p>{t('overview.playgroundUnavailableBody')}</p>
            <button className="workspace-button workspace-button--primary" type="button" onClick={() => navigate('/')}>{t('overview.returnToOverview')}</button>
          </section>
        )}
        {inPlayground && allowed && !requestedChat && <div role="status" className="app-loading">{t('app.loading')}</div>}
        {workspaceReady && chat && (
          <ChatView
            key={chat.instance}
            onComposerBusy={setComposerBusy}
            onComposerReady={focusTarget !== undefined && focusTarget === activeId ? input => {
              input.focus()
              setFocusTarget(undefined)
            } : undefined}
            visible={inPlayground && allowed && requestedChat}
            canSend={canCreate || Boolean(activeId && capabilities.hasModelSettings && canReadHistory)}
            canApprove={capabilities.canApprove}
            hasModelSettings={capabilities.hasModelSettings}
            onManageModels={models ? () => navigate('/models') : undefined}
            onModelChanged={refreshCapabilities}
            drafts={drafts}
            conversation={chat.conversation}
            onBack={handleNewConversation}
            onConversationCreated={handleConversationCreated}
            onConversationUpdated={handleConversationUpdated}
            onPendingCountChange={() => setConversationRefreshKey(value => value + 1)}
            infoPanePinned={infoPanePinned}
            onInfoPanePinnedChange={setInfoPanePinned}
            showContextInspector={capabilities.showContextInspector}
            enableChatAttachments={capabilities.enableChatAttachments}
          />
        )}
      </div>
    </WorkspaceShell>
  )
}
