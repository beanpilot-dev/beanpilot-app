import { isGuest, appPath, currentAppPath, currentAppLocation } from './runtime'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Conversation } from './api/contracts/chat'
import type { AppMode, WorkspaceCapabilities } from './api/contracts/app'
import { OwnerInitialization } from './components/OwnerSetup'
import { useWorkspaceCapabilities } from './hooks/useWorkspaceCapabilities'
import { useMcpLedger } from './hooks/useMcpLedger'
import { useChatDrafts } from './hooks/useChatDrafts'
import { GuideCacheProvider } from './hooks/useGuideCache'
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
import { ApprovalDetail } from './components/ApprovalDetail'
import { ApprovalInbox } from './components/ApprovalInbox'
import { ApprovalActivity, createApprovalActivity } from './hooks/useApprovalActivity'
import { createApprovalGuard, useApprovalSummary, type AcceptScope } from './hooks/useApprovalSummary'
import { McpConsentPage } from './components/McpConsentPage'
import { McpProfilePage } from './components/McpProfilePage'
import { ModelSettingsPage } from './components/ModelSettingsPage'
import { McpConnectionsPage } from './components/McpConnectionsPage'
import { LedgerGuidePage } from './components/LedgerGuidePage'
import { AdminView } from './views/AdminView'
import { ChatView } from './views/ChatView'
import type { GuideChat } from './components/LedgerMemory'
import { WorkspaceOverview } from './components/WorkspaceOverview'
import { WorkspaceShell } from './components/WorkspaceShell'
import { useSession, signOut } from './lib/auth-client'
import { t } from './i18n'
import { createTitleRecovery } from './hooks/conversation-titles'
import { useConversationList } from './hooks/useConversationList'
import { AppRoute, approvalPath, conversationPath, conversationReviewPath, parseAppRoute, workspaceRouteRedirect } from './app-navigation'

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
  // A direct review link only needs a session and the exact authenticated
  // read. A later in-app navigation must keep the mounted workspace intact.
  const [entryPath] = useState(currentAppPath)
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
  if (entryPath.startsWith('/approve/') || entryPath.startsWith('/approvals/')) {
    const direct = parseAppRoute(entryPath.replace(/^\/approve\//, '/approvals/mcp/'))
    return !isGuest() && direct.kind === 'approval'
      ? <ApprovalDetail key={userId} source={direct.source} id={direct.id} standalonePage />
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

function currentWorkspaceRoute() {
  return parseAppRoute(currentAppPath(), window.location.hash)
}

function Workspace({ standalone, sessionUserId, onSignOut }: WorkspaceProps) {
  const [route, setRoute] = useState<AppRoute>(currentWorkspaceRoute)
  const { capabilities, error, retry, refresh } = useWorkspaceCapabilities(sessionUserId, standalone)
  const [workspaceStatus, setWorkspaceStatus] = useState<GitHubIntegrationStatus | null>(null)
  const [githubStatus, setGithubStatus] = useState<WorkspaceGitHubStatus | null>(null)
  const [checkingWorkspace, setCheckingWorkspace] = useState(!standalone)
  const [workspaceCheckFailed, setWorkspaceCheckFailed] = useState(false)
  const [workspaceRefreshKey, setWorkspaceRefreshKey] = useState(0)
  const lastMismatch = useRef<string>()
  const resetApprovalScope = useCallback((target: Parameters<AcceptScope>[0]) => {
    // Drop the previous workspace immediately, even when the branch and
    // display label are unchanged. A persistent mismatch must fail closed
    // rather than trigger an endless capabilities/status refresh.
    const mismatch = JSON.stringify([target?.repository_id, target?.branch, target?.revision])
    if (lastMismatch.current === mismatch) return
    lastMismatch.current = mismatch
    setCheckingWorkspace(!standalone)
    setGithubStatus(null)
    setWorkspaceStatus(null)
    setWorkspaceRefreshKey(value => value + 1)
    retry()
  }, [retry, standalone])
  const setupCompleted = githubStatus?.ledger_snapshot?.setup_status === 'completed'
  const reviewing = route.kind === 'approvals' || route.kind === 'approval'
  const onboardingReturn = ['onboarding_status', 'onboarding_reason', 'github_status', 'github_reason', 'request_id']
    .some((key) => new URLSearchParams(window.location.search).has(key))

  const replaceRoute = (nextPath: string) => {
    const state = { ...window.history.state }
    delete state.beanpilotDraft
    window.history.replaceState(state, '', appPath(nextPath))
    setRoute(currentWorkspaceRoute())
  }

  const pushRoute = (nextPath: string) => {
    window.history.pushState({}, '', appPath(nextPath))
    setRoute(currentWorkspaceRoute())
  }

  useEffect(() => {
    const handlePopState = () => {
      setRoute(currentWorkspaceRoute())
    }
    window.addEventListener('popstate', handlePopState)
    window.addEventListener('hashchange', handlePopState)
    return () => {
      window.removeEventListener('popstate', handlePopState)
      window.removeEventListener('hashchange', handlePopState)
    }
  }, [])

  useEffect(() => {
    if (standalone) return
    let cancelled = false
    if (workspaceStatus === null) {
      setCheckingWorkspace(true)
    }
    setWorkspaceCheckFailed(false)
    getGitHubStatus({ recheck: route.kind !== 'overview' && !reviewing })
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

  // Replace old bookmarks in place, including after login and browser Back.
  // Resolve the guide before rendering so the client list is never mounted.
  useEffect(() => {
    if (route.kind === 'guide' && currentAppPath() === '/mcp') {
      window.history.replaceState(window.history.state, '', appPath('/ledger-guide'))
    }
  }, [route])

  const onConnectionsPage = route.kind === 'mcp'
  // Leaving Overview cancels its local health check. Refresh a stale binding
  // here as well so connection creation can recover without a full reload.
  const needsHealthCheck = (onConnectionsPage || route.kind === 'guide') && !!githubStatus?.repository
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

  if (!capabilities || (!standalone && !onConnectionsPage && !reviewing && !githubStatus)) {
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

  if (!standalone && !onConnectionsPage && !reviewing && (workspaceStatus === 'setting_up' || (workspaceStatus !== 'ready' && !setupCompleted)
    || (route.kind === 'onboarding' && onboardingReturn))) {
    return <Onboarding
      canConnect={capabilities.canManageConnections}
      onReady={(destination) => {
        setCheckingWorkspace(true)
        setWorkspaceRefreshKey(value => value + 1)
        replaceRoute(destination)
      }}
      onSignOut={onSignOut}
    />
  }

  const bindingKey = standalone ? ownerBindingKey() : workspaceBindingKey(githubStatus)
  return <WorkspaceContent key={bindingKey} {...{
    standalone, sessionUserId, onSignOut, route, capabilities, githubStatus, bindingKey, pushRoute, replaceRoute,
    refreshCapabilities: refresh, resetApprovalScope,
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
    ledger?.entry_path])
}

interface ContentProps extends WorkspaceProps {
  route: AppRoute
  capabilities: WorkspaceCapabilities
  githubStatus: WorkspaceGitHubStatus | null
  bindingKey: string
  pushRoute: (path: string) => void
  replaceRoute: (path: string) => void
  refreshCapabilities: () => void
  resetApprovalScope: (next: Parameters<AcceptScope>[0]) => void
  onStatusChange: (status: WorkspaceGitHubStatus) => void
}

function WorkspaceContent({
  standalone, sessionUserId, onSignOut, route, capabilities, githubStatus, bindingKey,
  pushRoute, replaceRoute, refreshCapabilities, resetApprovalScope, onStatusChange,
}: ContentProps) {
  const [sidebarPinned, setSidebarPinned] = useStoredBoolean('beanpilot.sidebarPinned', true)
  const [infoPanePinned, setInfoPanePinned] = useStoredBoolean('beanpilot.infoPanePinned', false)
  const [panelOpen, setPanelOpen] = useState(false)
  const panelTrigger = useRef<HTMLButtonElement>(null)
  const contextPanel = useMemo(() => ({ open: panelOpen, setOpen: setPanelOpen, trigger: panelTrigger }), [panelOpen])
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
  const reviewing = route.kind === 'approvals' || route.kind === 'approval'
  const page = inPlayground ? 'playground' : reviewing ? 'approvals' : route.kind === 'mcp' ? 'mcp'
    : route.kind === 'guide' && !isGuest() ? 'guide'
    : route.kind === 'models' && models ? 'models' : 'overview'
  const access = useMcpLedger(standalone, !isGuest() && !reviewing && (page === 'mcp' || page === 'overview'
    || (page === 'guide' && workspaceReady && capabilities.canManageConnections) || !!capabilities.legacyMcpDetection),
    githubStatus?.github_check?.status, capabilities.canManageConnections)
  const connections = capabilities.canManageConnections && (!capabilities.legacyMcpDetection
    || (!access.checking && !access.disabled))
  const approvalScope = capabilities.canApprove && !isGuest()
    ? JSON.stringify([bindingKey, workspaceReady, canReadHistory, capabilities.canManageConnections]) : null
  const repository = githubStatus?.repository
  const acceptScope = useMemo(() => createApprovalGuard(repository?.id, repository?.default_branch, resetApprovalScope),
    [approvalScope, repository?.id, repository?.default_branch, resetApprovalScope])
  const approvals = useApprovalSummary(approvalScope, reviewing, acceptScope)
  const refreshApprovals = approvals?.refresh
  const activity = useMemo(() => createApprovalActivity(refreshApprovals), [approvalScope, refreshApprovals])
  const ledgerName = repository?.full_name
  const reviewOrigin = useRef<{ id: string; conversation: string }>()
  const { conversations, loading, mergeConversation, refreshBadges } = useConversationList(
    canReadHistory ? sessionUserId : undefined, activeConv?.id ?? null, conversationRefreshKey, approvals?.summary,
  )
  useEffect(() => activity.subscribe(decision => {
    if (!decision) return
    activity.refresh?.()
    // Publishing through either source can invalidate proposals in every
    // conversation that reviewed the previous ledger version.
    refreshBadges()
  }), [activity, refreshBadges])

  useEffect(() => {
    if (workspaceReady && canCreate && !reviewing) triggerCacheWarmup()
  }, [workspaceReady, canCreate, reviewing])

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
    if (currentAppLocation() !== path) pushRoute(path)
  }

  function openReview(id: string) {
    if (!activeConv || !approvals) return
    // Browser Back and the explicit return link must land on the same
    // proposal, even when it has just been published or expired.
    window.history.replaceState(window.history.state, '', appPath(conversationReviewPath(activeConv.id, id)))
    reviewOrigin.current = { id, conversation: activeConv.id }
    navigate(approvalPath('chat', id))
  }

  function handleSelect(conv: Conversation) {
    openConversation(conv)
    navigate(conversationPath(conv.id))
  }

  function handleNewConversation() {
    // A first send may still be waiting for its conversation_created event.
    // Once idle, New must reset the view even if the URL is already /playground.
    if (activeConv || !composerBusy) {
      drafts.setAsideRejected()
      setChat(current => ({ conversation: null, instance: (current?.instance ?? 0) + 1 }))
    }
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
        else if (chat && !activeConv) navigate('/playground')
        else handleNewConversation()
      },
    } : undefined
  useEffect(() => { if (!inPlayground || focusTarget !== activeId) setFocusTarget(undefined) }, [route])

  useEffect(() => { setPanelOpen(false) }, [page, activeId, capabilities.showContextInspector])
  const requestedChat = !!chat && (activeId ? activeConv?.id === activeId : !activeConv)
  const allowed = workspaceReady && (activeId ? canReadHistory : canCreate)
  const title = activeConv && requestedChat
    ? isPendingConversationTitle(activeConv) ? t('conversation.title.generating') : activeConv.name
    : activeId ? t('app.loading') : t('conversation.start.title')

  const workspace = (
    <WorkspaceShell
      page={page}
      approvals={approvals}
      contextPanel={contextPanel}
      connections={connections}
      guide={workspaceReady && !isGuest()}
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
      showContextInspector={inPlayground && allowed && requestedChat && capabilities.showContextInspector}
      infoPanePinned={infoPanePinned}
      onInfoPanePinnedChange={setInfoPanePinned}
    >
      {page === 'overview' && (standalone
        ? <WorkspaceOverview onAccessChange={refreshApprovals} canChat={canCreate} canConfigure={models} onNavigate={navigate} standalone access={access} />
        : githubStatus && <WorkspaceOverview onAccessChange={refreshApprovals} canChat={canCreate} canConfigure={models} onNavigate={navigate} status={githubStatus} onStatusChange={onStatusChange} access={access} />)}
      {page === 'guide' && <LedgerGuidePage chat={guideChat} standalone={standalone} status={githubStatus}
        access={access} onBackToOverview={() => navigate('/')} />}
      {page === 'mcp' && <McpConnectionsPage standalone={standalone} status={githubStatus}
        access={access} onBackToOverview={() => navigate('/')} />}
      {page === 'models' && <ModelSettingsPage
        attachments={capabilities.enableChatAttachments}
        onChanged={refreshCapabilities}
        onReturn={chat && (activeConv || canCreate) ? () => navigate(activeConv ? conversationPath(activeConv.id) : '/playground') : undefined}
        onConnections={connections ? () => navigate('/mcp') : undefined}
        onChat={canCreate ? handleNewConversation : undefined}
      />}
      {reviewing && (approvals ? <>
        <ApprovalInbox key={approvalScope} approvals={approvals} ledgerName={approvals.summary && !approvals.refreshing ? ledgerName : undefined}
          visible={route.kind === 'approvals'}
          onNavigate={path => { reviewOrigin.current = undefined; navigate(path) }} />
        {route.kind === 'approval' && <ApprovalDetail key={'detail-' + approvalScope} source={route.source} id={route.id}
          fromConversation={route.source === 'chat' && reviewOrigin.current?.id === route.id &&
            activeConv?.id === reviewOrigin.current.conversation ? activeConv.id : undefined}
          ledgerName={ledgerName} repositoryId={repository?.id} acceptScope={acceptScope} onNavigate={navigate} />}
      </> : <p className="app-loading" role="status">{t('approvals.noAccess')}</p>)}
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
            contextPanel={contextPanel}
            ledgerName={ledgerName}
            key={chat.instance}
            onComposerBusy={setComposerBusy}
            onComposerReady={focusTarget !== undefined && focusTarget === activeId ? input => {
              input.focus()
              setFocusTarget(undefined)
            } : undefined}
            visible={inPlayground && allowed && requestedChat}
            canSend={canCreate || Boolean(activeId && capabilities.hasModelSettings && canReadHistory)}
            canApprove={capabilities.canApprove}
            hasModelSettings={capabilities.hasModelSettings || capabilities.hasBuiltinModel}
            onManageModels={models ? () => navigate('/models') : undefined}
            onModelChanged={refreshCapabilities}
            drafts={drafts}
            conversation={chat.conversation}
            onBack={handleNewConversation}
            onConversationCreated={handleConversationCreated}
            onConversationUpdated={handleConversationUpdated}
            onPendingCountChange={() => {
              refreshBadges()
              refreshApprovals?.()
            }}
            onOpenReview={approvals ? openReview : undefined}
            onSelectReview={id => {
              if (!activeConv) return
              if (id) navigate(conversationReviewPath(activeConv.id, id))
              else replaceRoute(conversationPath(activeConv.id))
            }}
            infoPanePinned={infoPanePinned}
            onInfoPanePinnedChange={setInfoPanePinned}
            showContextInspector={capabilities.showContextInspector}
            enableChatAttachments={capabilities.enableChatAttachments}
          />
        )}
      </div>
    </WorkspaceShell>
  )
  return <ApprovalActivity.Provider value={activity}>
    <GuideCacheProvider enabled={workspaceReady && !isGuest()}>{workspace}</GuideCacheProvider>
  </ApprovalActivity.Provider>
}
