import { useLedgerGuide } from '../hooks/useLedgerGuide'
import { BuiltinGuideControl } from '../components/GuideScope'
import { useChatGuideReview } from '../hooks/useChatGuideReview'
import { ChatGuideReview } from '../components/GuideReviewCard'
import { ChartNoAxesCombined, FilePenLine, PanelRightOpen } from 'lucide-react'
import type { ContextPanel } from '../components/ContextPanel'
import { Dialog } from '../components/Dialog'
import { useScreen } from '../components/WorkspaceShell'
import { useEffect, useRef, useState } from 'react'
import type { Conversation } from '../api/contracts/chat'
import { triggerCacheWarmup } from '../api/cache-warmup'
import { modelSelection } from '../api/models'
import { ModelControls } from '../components/ModelControls'
import { useModels } from '../hooks/useModels'
import { ChatInput } from '../components/ChatInput'
import { InfoPane } from '../components/InfoPane'
import { OpenApproval, PublicationNotices, reviewLabel, TimelineMessages } from '../components/TimelineEntry'
import { reviewTargetFromHash } from '../app-navigation'
import { useChat } from '../hooks/useChat'
import { ToolFeed } from '../hooks/chat-tool-details'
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
  onOpenReview?: (workflowId: string) => void
  onSelectReview?: (workflowId?: string) => void
  onConversationUpdated?: (conversation: Conversation) => void
  ledgerName?: string
  contextPanel: ContextPanel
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
  onOpenReview,
  onSelectReview,
  ledgerName,
  contextPanel,
  infoPanePinned,
  onInfoPanePinnedChange,
  showContextInspector,
  enableChatAttachments,
}: Props) {
  const conversationId = conversation?.id ?? null
  const models = useModels(hasModelSettings && visible, conversationId)
  const [fault, setFault] = useState('')
  const [sendNotice, setSendNotice] = useState('')
  useEffect(() => { setSendNotice('') }, [conversationId])
  const choice = modelSelection(models.settings, conversationId)
  const unrestricted = !conversation?.account_whitelist?.length && !isGuest()
  const guide = useLedgerGuide(
    unrestricted && visible && (authorized || canApprove) && (!hasModelSettings || !!models.settings || !!models.error),
    conversationId, hasModelSettings ? choice?.id ?? null : undefined,
  )
  const review = useChatGuideReview(unrestricted, conversationId, guide)
  const rejected = useRef(false)
  const canSend = authorized && (!hasModelSettings || (!!choice && !fault))
  const reviewTarget = visible && typeof window !== 'undefined' ? reviewTargetFromHash(window.location.hash) : undefined
  useEffect(() => { if (!visible) setFault('') }, [visible])
  const {
    messages,
    toolFeed,
    publications,
    refreshPublication,
    isStreaming,
    hasPendingProposal,
    reviewId,
    reviewIds,
    pendingProposalCount,
    selectedReview,
    sendMessage,
    commit,
    requestChanges,
    editBeforeCommit,
  } = useChat(conversationId, {
    drafts,
    canSend,
    reviewTarget,
    visible,
    modelChoice: choice,
    guideClient: guide.client,
    onGuideConflict() {
      // Another tab may have changed either binding. Refresh both before retry.
      if (hasModelSettings) models.refresh()
      guide.refresh()
    },
    onGuideReview: review.receive,
    onHistory: review.onHistory,
    onModelError: setFault,
    onRejected(notice) {
      rejected.current = true
      if (notice) setSendNotice(notice)
    },
    onConversationCreated(created) {
      if (conversationId === null) {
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
    if (wasStreaming.current && !isStreaming && !rejected.current) {
      if (conversationId && hasModelSettings && (isOwnerRuntime() || choice?.revision === 'initial')) models.refresh()
      if (conversationId && !hasModelSettings && guide.client?.choice.revision === 'initial') guide.refresh()
    }
    wasStreaming.current = isStreaming
  }, [isStreaming, conversationId, hasModelSettings, choice?.revision, guide.client?.choice.revision])

  // The sidebar stays mounted on other pages. Refresh server counts when
  // a review arrives or resolves, including during background recovery.
  const previousCount = useRef(reviewIds.length)
  useEffect(() => {
    // Confirm temporarily hides the card while the server still counts the
    // claimed action. Wait for that operation to settle before dropping it.
    if (isStreaming && reviewIds.length < previousCount.current) return
    if (previousCount.current === reviewIds.length) return
    previousCount.current = reviewIds.length
    onPendingCountChange?.()
  }, [isStreaming, reviewIds.length, onPendingCountChange])

  const mobile = useScreen('(max-width: 840px)')
  const { open: panelOpen, setOpen: setPanelOpen, trigger } = contextPanel
  const composerRef = useRef<HTMLDivElement>(null)
  const contextOpener = useRef<HTMLButtonElement>()
  const focusDecision = useRef<string>()
  const focusReview = useRef<string>()
  const timelineRef = useRef<HTMLDivElement>(null)
  const scrollPosition = useRef<{ id: string | null; top: number }>()
  const returnToReview = useRef<string>()
  const located = useRef<string>()
  const locate = (id: string) => {
    const matches = Array.from(timelineRef.current?.querySelectorAll<HTMLElement>('[data-review-id]') ?? [])
      .filter(row => row.dataset.reviewId === id)
    const target = matches.find(row => row.classList.contains('tl-entry--pending')) ?? matches[matches.length - 1]
    if (!target) return false
    located.current = id
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'center' })
    return true
  }

  useEffect(() => {
    if (!mobile || !visible || !showContextInspector) setPanelOpen(false)
  }, [mobile, visible, showContextInspector, setPanelOpen])

  useEffect(() => {
    if (!visible || !timelineRef.current) {
      located.current = undefined
      return
    }
    const timeline = timelineRef.current
    if (focusDecision.current && !isStreaming) {
      const row = Array.from(timeline.querySelectorAll<HTMLElement>('[data-review-id]'))
        .reverse().find(item => item.dataset.reviewId === focusDecision.current)
      const target = row?.querySelector<HTMLElement>('.approval-receipt') ?? row
      focusDecision.current = undefined
      if (target && document.activeElement === document.body) {
        target.focus({ preventScroll: true })
        target.scrollIntoView({ block: 'nearest' })
        return
      }
    }
    if (reviewTarget && located.current !== reviewTarget && locate(reviewTarget)) return
    if (!scrollPosition.current && !returnToReview.current) timeline.scrollTop = timeline.scrollHeight
  }, [visible, messages, publications.length, review.event, reviewTarget, isStreaming])

  useEffect(() => {
    const timeline = timelineRef.current
    if (!visible || !timeline) return
    const previous = scrollPosition.current
    if (!window.location.hash.startsWith('#review-')) {
      located.current = undefined
      timeline.scrollTo({
        top: previous?.id === conversationId ? previous.top : timeline.scrollHeight,
        behavior: 'auto',
      })
    }
    if (returnToReview.current) {
      const row = Array.from(timeline.querySelectorAll<HTMLElement>('[data-review-id]'))
        .find(node => node.dataset.reviewId === returnToReview.current)
      const target = row?.querySelector<HTMLElement>('.approval-link') ?? row
      target?.focus({ preventScroll: true })
      returnToReview.current = undefined
    }
    if (canSend) triggerCacheWarmup()
  }, [conversationId, visible, canSend])

  const swipe = useRef<{ x: number; y: number }>()
  // Keep the stream owner mounted across workspace pages without leaving a
  // hidden composer, focus target or overlay in the active page.
  if (!visible) return null
  const onTouchStart = (event: React.TouchEvent) => {
    if (!mobile || !showContextInspector) return
    swipe.current = undefined
    // A wide table or diff owns its horizontal gesture.
    for (let node = event.target as HTMLElement; node !== event.currentTarget; node = node.parentElement!) {
      if (!node || node.scrollWidth > node.clientWidth) return
    }
    swipe.current = { x: event.touches[0].clientX, y: event.touches[0].clientY }
  }
  const onTouchEnd = (event: React.TouchEvent) => {
    if (!mobile || !showContextInspector || !swipe.current) return
    const dx = swipe.current.x - event.changedTouches[0].clientX
    const dy = swipe.current.y - event.changedTouches[0].clientY
    swipe.current = undefined
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) setPanelOpen(dx > 0)
  }
  const inputMode = hasPendingProposal ? 'commit' : 'input'
  const publicationPending = Boolean(models.settings?.publication_pending)
  const starter = (text: string) => {
    const input = composerRef.current?.querySelector('textarea')
    if (!input || input.disabled) return
    const current = drafts.read(conversationId).text
    if (!current || current === t('chat.addPrompt') || current === t('chat.analyzePrompt')) {
      drafts.update(conversationId, { text })
    }
    input.focus()
  }
  const currentModel = conversationId ? models.settings?.selected
    : models.settings?.choices.find(item => item.id === models.settings?.default_id)
  const recipient = hasModelSettings ? currentModel : guide.data?.state === 'available' ? guide.data : null
  const context = showContextInspector && (mobile ? panelOpen : infoPanePinned) && (
    <InfoPane key={conversationId} conversation={conversation} ledgerName={ledgerName} recipient={recipient}
      reviewIds={reviewIds} publications={publications} pendingProposalCount={pendingProposalCount}
      isStreaming={isStreaming} messages={messages} mobile={mobile}
      onClose={() => {
        if (mobile) return setPanelOpen(false)
        onInfoPanePinnedChange(false)
        trigger.current?.focus()
      }}
      onReview={workflowId => {
        const id = workflowId ?? reviewId ?? reviewIds[0]
        if (mobile) {
          focusReview.current = id
          setPanelOpen(false)
        } else locate(id)
      }} />
  )

  return (
    <div className="workspace-shell" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
      <div className="workspace-shell__body">
        <div className="review-workspace">
          <div className="timeline" ref={timelineRef} onScroll={({ currentTarget }) => {
            const { scrollHeight, scrollTop, clientHeight } = currentTarget
            scrollPosition.current = scrollHeight - scrollTop - clientHeight <= 1
              ? undefined : { id: conversationId, top: scrollTop }
          }}>
            <div className="timeline__inner">
              {messages.length === 0 && (
                <div className="conversation-empty">
                  <div className="conversation-empty__heading">
                    <h1>{ledgerName || t('chat.empty')}</h1>
                    {showContextInspector && (mobile || !infoPanePinned) &&
                      <button className="model-link" type="button" aria-haspopup={mobile ? 'dialog' : undefined}
                        onClick={event => {
                          if (!mobile) return onInfoPanePinnedChange(true)
                          contextOpener.current = event.currentTarget
                          setPanelOpen(true)
                        }}>
                        <PanelRightOpen size={16} aria-hidden="true" />{t('chat.context')}
                      </button>}
                  </div>
                  {canSend && !conversation && <div className="conversation-empty__choices">
                    <button type="button" disabled={guide.loading} onClick={() => starter(t('chat.addPrompt'))}>
                      <FilePenLine size={17} aria-hidden="true" />{t('chat.add')}
                    </button>
                    <button type="button" disabled={guide.loading} onClick={() => starter(t('chat.analyzePrompt'))}>
                      <ChartNoAxesCombined size={17} aria-hidden="true" />{t('chat.analyze')}
                    </button>
                  </div>}
                </div>
              )}

              <OpenApproval.Provider value={{
                conversationId,
                ids: reviewIds, selected: reviewId, busy: isStreaming || review.working,
                decision: selectedReview && reviewId ? {
                  message: selectedReview, disabled: !canApprove || publicationPending,
                  commit: () => { focusDecision.current = reviewId; commit() },
                  discard: () => { focusDecision.current = reviewId; editBeforeCommit() },
                } : undefined,
                select: onSelectReview,
                open: onOpenReview && (id => {
                  returnToReview.current = id
                  onOpenReview(id)
                }),
              }}>
                <ToolFeed.Provider value={toolFeed}>
                  <TimelineMessages messages={messages} />
                </ToolFeed.Provider>
                <PublicationNotices items={publications} refresh={refreshPublication} />
              </OpenApproval.Provider>

              {!hasPendingProposal && <ChatGuideReview key={review.event && 'review_id' in review.event ? review.event.review_id : null} state={review} data={guide.data} canApprove={canApprove} busy={isStreaming} />}
            </div>
          </div>

          <div className="review-workspace__composer" ref={composerRef}>
            {canSend && guide.unavailable && <div role="status" className="model-controls__warning">
              {t('guide.offline')} <button className="model-link" type="button" onClick={guide.refresh}>{t('guide.retry')}</button>
            </div>}
            {sendNotice && <div role="alert" className="model-controls__warning">
              {sendNotice} <button className="model-link" type="button" onClick={() => setSendNotice('')}>{t('nav.close')}</button>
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
            {hasPendingProposal && !reviewId ? <div className="review-composer inline-review__choose" role="status">
              <span>{t(reviewTarget !== undefined ? 'approvals.selectionUnavailable' : 'approvals.choose')}</span>
              <button type="button" className="inline-review__select"
                onClick={() => locate(reviewIds[0])}>{t('approvals.locatePending')}</button>
            </div> : <ChatInput
              key={reviewId ?? 'chat'}
              selectedReview={reviewId ? {
                id: reviewId, label: reviewLabel(reviewId, reviewIds), locate: () => locate(reviewId),
              } : undefined}
              onReady={onComposerReady}
              canSend={canSend}
              drafts={drafts}
              conversationId={conversationId}
              mode={inputMode}
              onSend={(text, files, revision) => {
                if (reviewTarget !== undefined) onSelectReview?.()
                review.clear()
                setSendNotice('')
                rejected.current = false
                sendMessage(text, files, revision)
              }}
              onRequestChanges={requestChanges}
              onPrepare={triggerCacheWarmup}
              disabled={isStreaming || review.working || (!hasPendingProposal && guide.loading)
                || publicationPending || (hasPendingProposal && !canApprove)}
              enableAttachments={enableChatAttachments}
              textOnlyAttachments={models.settings?.selected?.source === 'personal'}
            />}
          </div>
        </div>

        {context && (mobile ? (
          <Dialog className="sidebar-dialog info-dialog" labelledBy="info-pane-heading" onClose={() => setPanelOpen(false)}
            restoreFocus={() => {
              const id = focusReview.current
              const opener = contextOpener.current
              focusReview.current = undefined
              contextOpener.current = undefined
              if (!id || !locate(id)) (opener?.isConnected ? opener : trigger.current)?.focus()
            }}>
            <div className="sidebar-dialog__backdrop" aria-hidden="true" onClick={() => setPanelOpen(false)} />
            {context}
          </Dialog>
        ) : context)}
      </div>
    </div>
  )
}
