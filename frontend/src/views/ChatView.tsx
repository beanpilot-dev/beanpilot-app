import { BarChart2, PanelRightClose, PanelRightOpen } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Conversation } from '../api/contracts/chat'
import { triggerCacheWarmup } from '../api/cache-warmup'
import { ChatInput } from '../components/ChatInput'
import { InfoPane } from '../components/InfoPane'
import { TimelineEntry } from '../components/TimelineEntry'
import { useChat } from '../hooks/useChat'
import { t } from '../i18n'

interface Props {
  conversation: Conversation | null
  onBack: () => void
  onConversationCreated?: (conversation: Conversation) => void
  onConversationUpdated?: (conversation: Conversation) => void
  infoPanePinned: boolean
  onInfoPanePinnedChange: (pinned: boolean) => void
  showContextInspector: boolean
  enableChatAttachments: boolean
}

export function ChatView({
  conversation,
  onConversationCreated,
  onConversationUpdated,
  infoPanePinned,
  onInfoPanePinnedChange,
  showContextInspector,
  enableChatAttachments,
}: Props) {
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
  } = useChat(conversation?.id ?? null, { onConversationCreated, onConversationUpdated })
  const [panelOpen, setPanelOpen] = useState(false)
  const panelTriggerRef = useRef<HTMLButtonElement>(null)
  const panelCloseRef = useRef<HTMLButtonElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const timelineRef = useRef<HTMLDivElement>(null)

  const closePanel = () => {
    setPanelOpen(false)
    panelTriggerRef.current?.focus()
  }

  useEffect(() => {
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
  }, [panelOpen])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  useEffect(() => {
    timelineRef.current?.scrollTo({ top: timelineRef.current.scrollHeight, behavior: 'auto' })
    triggerCacheWarmup()
  }, [conversation?.id])

  const touchStartX = useRef(0)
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
          <div className="timeline" ref={timelineRef}>
            <div className="timeline__inner">
              {messages.length === 0 && (
                <div className="conversation-empty">
                  <p>{t('chat.empty')}</p>
                </div>
              )}

              {messages.map((msg) => (
                <TimelineEntry key={msg.id} message={msg} />
              ))}

              <div ref={bottomRef} />
            </div>
          </div>

          <div className="review-workspace__composer">
            <ChatInput
              mode={inputMode}
              onSend={sendMessage}
              onCommit={commit}
              onRequestChanges={requestChanges}
              onDiscard={editBeforeCommit}
              onPrepare={triggerCacheWarmup}
              pendingProposalCount={pendingProposalCount}
              pendingProposalActionType={pendingProposalActionType}
              disabled={isStreaming}
              enableAttachments={enableChatAttachments}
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
