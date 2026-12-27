import { useLedgerGuide } from '../hooks/useLedgerGuide'
import { BuiltinGuideControl } from '../components/GuideScope'
import { useChatGuideReview } from '../hooks/useChatGuideReview'
import { ChatGuideReview } from '../components/GuideReviewCard'
import { BarChart2, PanelRightClose, PanelRightOpen } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Conversation } from '../api/contracts/chat'
import { triggerCacheWarmup } from '../api/cache-warmup'
import { modelSelection } from '../api/models'
import { ModelControls } from '../components/ModelControls'
import { useModels } from '../hooks/useModels'
import { ChatInput } from '../components/ChatInput'
import { InfoPane } from '../components/InfoPane'
import { TimelineEntry } from '../components/TimelineEntry'
import { useChat } from '../hooks/useChat'
import type { ChatDrafts } from '../hooks/useChatDrafts'
import { t } from '../i18n'
import { isGuest, isOwnerRuntime } from '../runtime'

interface Props {
  onComposerBusy?: (busy: boolean) => void
  onComposerReady?: (input: HTMLTextAreaElement) => void
  canSend: boolean
  canApprove?: boolean
  hasModelSettings?: boolean
  onManageModels?: () => void
  onModelChanged?: () => void
  visible: boolean
  drafts: ChatDrafts
  conversation: Conversation | null
  onBack: () => void
  onConversationCreated?: (conversation: Conversation) => void
  onPendingCountChange?: () => void
  onConversationUpdated?: (conversation: Conversation) => void
  infoPanePinned: boolean
  onInfoPanePinnedChange: (pinned: boolean) => void
  showContextInspector: boolean
  enableChatAttachments: boolean
}

export function ChatView({
  onComposerBusy,
  onComposerReady,
  canSend: authorized,
  canApprove = true,
  hasModelSettings = false,
  onManageModels,
  onModelChanged,
  visible,
  drafts,
  conversation,
  onConversationCreated,
  onConversationUpdated,
  onPendingCountChange,
  infoPanePinned,
  onInfoPanePinnedChange,
  showContextInspector,
  enableChatAttachments,
}: Props) {
  const conversationId = conversation?.id ?? null
  const models = useModels(hasModelSettings && visible, conversationId)
  const [fault, setFault] = useState('')
  const choice = modelSelection(models.settings, conversationId)
  const unrestricted = !conversation?.account_whitelist?.length && !isGuest()
  const guide = useLedgerGuide(
    unrestricted && visible && (authorized || canApprove) && (!hasModelSettings || !!models.settings || !!models.error),
    conversationId, hasModelSettings ? choice?.id ?? null : undefined,
  )
  const review = useChatGuideReview(unrestricted, conversationId, guide)
  const submittedId = useRef<string | null>(null)
  const canSend = authorized && (!hasModelSettings || (!!choice && !fault))
  const submitted = useRef<ReturnType<ChatDrafts['read']>>()
  useEffect(() => { if (!visible) setFault('') }, [visible])
  const {
    messages,
    isStreaming,
    hasPendingProposal,
    pendingProposalCount,
    pendingProposalActionType,
    sendMessage,
    commit,
    requestChanges,
    editBeforeCommit,
  } = useChat(conversationId, {
    canSend,
    modelChoice: choice,
    guideClient: guide.client,
    onGuideConflict() {
      // Another tab may have changed either binding. Refresh both before retry.
      if (hasModelSettings) models.refresh()
      guide.invalidate()
    },
    onGuideReview: review.receive,
    onHistory: review.onHistory,
    onModelError: setFault,
    onRejected() {
      const current = drafts.read(submittedId.current)
      if (submitted.current && !current.text && !current.pendingFiles.length && !current.uploading) {
        drafts.update(submittedId.current, submitted.current)
      }
    },
    onConversationCreated(created) {
      if (conversationId === null) {
        submittedId.current = created.id
        drafts.assignConversation(created.id)
      }
      onConversationCreated?.(created)
    },
    onConversationUpdated,
  })
  useEffect(() => {
    onComposerBusy?.(hasPendingProposal || isStreaming || review.working)
  }, [onComposerBusy, hasPendingProposal, isStreaming, review.working])

  // A legacy conversation gets its first explicit binding on first send.
  const wasStreaming = useRef(false)
  useEffect(() => {
    if (wasStreaming.current && !isStreaming) {
      submitted.current = undefined
      if (conversationId && hasModelSettings && (isOwnerRuntime() || choice?.revision === 'initial')) models.refresh()
      if (conversationId && !hasModelSettings && guide.client?.choice.revision === 'initial') guide.refresh()
    }
    wasStreaming.current = isStreaming
  }, [isStreaming, conversationId, hasModelSettings, choice?.revision, guide.client?.choice.revision])

  // The sidebar stays mounted on other pages. Refresh server counts when
  // a review arrives or resolves, including during background recovery.
  const previousCount = useRef(pendingProposalCount)
  useEffect(() => {
    // Confirm temporarily hides the card while the server still counts the
    // claimed action. Wait for that operation to settle before dropping it.
    if (isStreaming && pendingProposalCount < previousCount.current) return
    if (previousCount.current === pendingProposalCount) return
    previousCount.current = pendingProposalCount
    onPendingCountChange?.()
  }, [isStreaming, pendingProposalCount, onPendingCountChange])

  const [panelOpen, setPanelOpen] = useState(false)
  const panelTriggerRef = useRef<HTMLButtonElement>(null)
  const panelCloseRef = useRef<HTMLButtonElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const timelineRef = useRef<HTMLDivElement>(null)
  const scrollPosition = useRef<{ id: string | null; top: number }>()

  const closePanel = () => {
    setPanelOpen(false)
    panelTriggerRef.current?.focus()
  }

  useEffect(() => {
    if (!visible || !showContextInspector) {
      setPanelOpen(false)
      return
    }
    if (!panelOpen) return
    panelCloseRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setPanelOpen(false)
        panelTriggerRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [panelOpen, visible, showContextInspector])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, review.event])

  useEffect(() => {
    const timeline = timelineRef.current
    if (!visible || !timeline) return
    const previous = scrollPosition.current
    timeline.scrollTo({
      top: previous?.id === conversationId ? previous.top : timeline.scrollHeight,
      behavior: 'auto',
    })
    if (canSend) triggerCacheWarmup()
  }, [conversationId, visible, canSend])

  const touchStartX = useRef(0)
  // Keep the stream owner mounted across workspace pages without leaving a
  // hidden composer, focus target or overlay in the active page.
  if (!visible) return null
  const onTouchStart = (e: React.TouchEvent) => { touchStartX.current = e.touches[0].clientX }
  const onTouchEnd = (e: React.TouchEvent) => {
    if (!showContextInspector) return
    const dx = touchStartX.current - e.changedTouches[0].clientX
    if (dx > 60) setPanelOpen(true)
    if (dx < -60) setPanelOpen(false)
  }

  const inputMode = hasPendingProposal ? 'commit' : 'input'

  return (
    <div className="workspace-shell" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
      <div className="workspace-shell__body">
        <div className="review-workspace">
          {showContextInspector && (
            <button
              ref={panelTriggerRef}
              className="workspace-inspector-trigger"
              type="button"
              aria-controls="infoPane"
              aria-expanded={panelOpen}
              onClick={() => setPanelOpen(true)}
            >
              <BarChart2 size={16} aria-hidden="true" />
              {t('conversation.openSummary')}
            </button>
          )}
          <div className="timeline" ref={timelineRef} onScroll={({ currentTarget }) => {
            const { scrollHeight, scrollTop, clientHeight } = currentTarget
            scrollPosition.current = scrollHeight - scrollTop - clientHeight <= 1
              ? undefined : { id: conversationId, top: scrollTop }
          }}>
            <div className="timeline__inner">
              {messages.length === 0 && (
                <div className="conversation-empty">
                  <p>{t('chat.empty')}</p>
                </div>
              )}

              {messages.map((msg) => (
                <TimelineEntry key={msg.id} message={msg} />
              ))}

              {!hasPendingProposal && <ChatGuideReview key={review.event && 'review_id' in review.event ? review.event.review_id : null} state={review} data={guide.data} canApprove={canApprove} busy={isStreaming} />}
              <div ref={bottomRef} />
            </div>
          </div>

          <div className="review-workspace__composer">
            {canSend && guide.unavailable && <div role="status" className="model-controls__warning">
              {t('guide.offline')} <button className="model-link" type="button" onClick={guide.refresh}>{t('model.refresh')}</button>
            </div>}
            {guide.conflict && <div role="alert" className="model-controls__warning">
              {t('guide.conflict')} <button className="model-link" type="button" onClick={guide.dismissConflict}>{t('nav.close')}</button>
            </div>}
            {!hasModelSettings && <BuiltinGuideControl guide={guide} />}
            {hasModelSettings && <ModelControls key={conversationId} settings={models.settings} conversationId={conversationId}
              error={fault || models.error} attachments={enableChatAttachments} busy={isStreaming || review.working}
              onManage={onManageModels} onRefresh={() => {
                review.clear()
                setFault('')
                models.refresh()
                onModelChanged?.()
              }} />}
            <ChatInput
              onReady={onComposerReady}
              canSend={canSend}
              drafts={drafts}
              conversationId={conversationId}
              mode={inputMode}
              onSend={(text, files) => {
                review.clear()
                guide.dismissConflict()
                submittedId.current = conversationId
                if (choice || guide.client) submitted.current = drafts.read(conversationId)
                sendMessage(text, files)
              }}
              onCommit={commit}
              onRequestChanges={requestChanges}
              onDiscard={editBeforeCommit}
              onPrepare={triggerCacheWarmup}
              pendingProposalCount={pendingProposalCount}
              pendingProposalActionType={pendingProposalActionType}
              disabled={isStreaming || review.working || (!hasPendingProposal && guide.loading)
                || Boolean(models.settings?.publication_pending) || (hasPendingProposal && !canApprove)}
              enableAttachments={enableChatAttachments}
              textOnlyAttachments={models.settings?.selected?.source === 'personal'}
            />
          </div>
        </div>

        {showContextInspector && (
          <div className={`info-pane ${panelOpen ? 'info-pane--visible' : ''} ${infoPanePinned ? '' : 'info-pane--unpinned'}`} id="infoPane">
            <div className="info-pane__header">
              <span>{t('conversation.summary')}</span>
              <div className="info-pane__header-actions">
                <button
                  className="icon-btn info-pane__pin-toggle"
                  onClick={() => onInfoPanePinnedChange(!infoPanePinned)}
                  title={infoPanePinned ? t('app.unpinInfoPane') : t('app.pinInfoPane')}
                  aria-label={infoPanePinned ? t('app.unpinInfoPane') : t('app.pinInfoPane')}
                  aria-pressed={infoPanePinned}
                >
                  {infoPanePinned ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
                </button>
                <button
                  ref={panelCloseRef}
                  className="icon-btn topbar__pane-toggle"
                  type="button"
                  onClick={closePanel}
                  title={t('conversation.closeSummary')}
                  aria-label={t('conversation.closeSummary')}
                >
                  <BarChart2 size={16} />
                </button>
              </div>
            </div>
            {conversation ? (
              <InfoPane conversation={conversation} hasPendingProposal={hasPendingProposal} pendingProposalCount={pendingProposalCount} isStreaming={isStreaming} messages={messages} />
            ) : (
              <div className="info-pane__empty">{t('conversation.awaitingFirstMessage')}</div>
            )}
          </div>
        )}
      </div>

      {showContextInspector && panelOpen && (
        <div className="info-overlay info-overlay--visible" onClick={closePanel} />
      )}
    </div>
  )
}
