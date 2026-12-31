import { CheckCircle2, CircleX, PencilLine } from 'lucide-react'
import type { ConversationBlock } from '../../api/contracts/chat'
import type { Message } from '../../hooks/chat-state'
import { t } from '../../i18n'
import { ChangeSetCard, PendingActionArtifact } from './PendingActionRenderer'
import { MarkdownText, MessageText } from './MarkdownText'
import { isPreviewState, pendingActionFromBlock } from '../../hooks/chat-utils'
import { DiffBlock, isDiffContent } from './ReviewArtifact'

type DecisionBlock = Extract<ConversationBlock, { type: 'ui_action' }>

// These are recorded button presses. They are never chat prompts or evidence
// of publication. A legacy batch can have one block per reviewed member.
function DecisionAnswer({ decisions }: { decisions: DecisionBlock[] }) {
  const action = decisions[0]?.action
  if (!action) return null
  if (!decisions.every(block => block.action === action)) {
    return <>{decisions.map(block => <DecisionAnswer key={block.id} decisions={[block]} />)}</>
  }
  const Icon = action === 'confirm' ? CheckCircle2 : action === 'cancel' ? CircleX : PencilLine
  const count = decisions.length
  const answer = action === 'confirm'
    ? count === 1 ? t('decision.confirm') : t('decision.confirmMany', { count })
    : action === 'cancel' ? count === 1 ? t('decision.cancel') : t('decision.cancelMany', { count })
      : action === 'request_changes' ? t('decision.revise') : action === 'edit_before_commit' ? t('decision.edit') : null
  return answer && <div className="ui-action-event" data-decision={action}>
    <Icon size={16} aria-hidden="true" />
    <span>{answer}</span>
  </div>
}

function BlockRenderer({ block, activeActionIds, message }: {
  block: ConversationBlock; activeActionIds: Set<string>; message: Message
}) {
  if (block.type === 'pending_action_summary') {
    return (
      <PendingActionArtifact
        action={block.pending_action}
        fallback={block.text}
        displayOnly={!activeActionIds.has(block.pending_action.id) && isPreviewState(block.pending_action)}
        outcome={message.reviewOutcomes?.[block.pending_action.id]}
        linkReceipt={message.receiptLinks?.includes(block.pending_action.id)}
      />
    )
  }
  if (block.type === 'transaction_preview' || block.type === 'batch_preview') {
    if (block.pending_action) {
      return (
        <PendingActionArtifact
          action={block.pending_action}
          fallback={block.text}
          displayOnly={!activeActionIds.has(block.pending_action.id) && isPreviewState(block.pending_action)}
          outcome={message.reviewOutcomes?.[block.pending_action.id]}
          linkReceipt={message.receiptLinks?.includes(block.pending_action.id)}
        />
      )
    }
    return <DiffBlock content={block.text} />
  }
  if (block.type === 'notice') {
    return <div className={`notice-block notice-block--${block.tone}`}>{block.text}</div>
  }
  if (block.type === 'ui_action') return null
  if ('text' in block) {
    return <div className="tl-entry__text"><MarkdownText content={block.text} compareCategories /></div>
  }
  return null
}

function shouldGroupPendingActionBlocks(message: Message): boolean {
  return (message.pendingActions?.length ?? 0) > 1
}

function shouldSuppressGroupedPendingActionBlock(block: ConversationBlock, groupedActionIds: Set<string>): boolean {
  if (groupedActionIds.size === 0) return false
  if (block.type === 'pending_action_summary') return groupedActionIds.has(block.pending_action.id)
  if ((block.type === 'transaction_preview' || block.type === 'batch_preview') && block.pending_action) {
    return groupedActionIds.has(block.pending_action.id)
  }
  if ((block.type === 'transaction_preview' || block.type === 'batch_preview') && block.pending_action_id) {
    return groupedActionIds.has(block.pending_action_id)
  }
  return false
}

function renderStructuredBlocks(message: Message, activeActionIds: Set<string>, controls?: React.ReactNode) {
  const groupedActionIds = shouldGroupPendingActionBlocks(message)
    ? new Set(message.pendingActions?.map((action) => action.id) ?? [])
    : new Set<string>()
  const current = message.pendingAction ?? message.pendingActions?.[0]
  let renderedChangeSet = false

  const sections = (message.blocks ?? []).flatMap((block) => {
    // History deliberately retains only the action reference.
    // Resolve the current preview at render time and never copy its diff into
    // the historical block, which may outlive the review or its expiration.
    const reference = pendingActionFromBlock(block)
    const previewId = reference && isPreviewState(reference) ? reference.id
      : block.type === 'transaction_preview' || block.type === 'batch_preview' ? block.pending_action_id : null
    if (!groupedActionIds.size && current && current.id === previewId) {
      if (renderedChangeSet) return []
      renderedChangeSet = true
      return [<PendingActionArtifact key={block.id} action={current} controls={controls} />]
    }
    if (!shouldSuppressGroupedPendingActionBlock(block, groupedActionIds)) {
      return [<BlockRenderer key={block.id} block={block} activeActionIds={activeActionIds} message={message} />]
    }
    if (renderedChangeSet) return []
    renderedChangeSet = true
    return [<ChangeSetCard key="grouped-pending-actions" actions={message.pendingActions ?? []} controls={controls} />]
  })
  // Some older rows target a message ID instead of a dedicated block.
  // Never leave approval controls active without their matching review.
  if (!renderedChangeSet && current) {
    sections.push(groupedActionIds.size
      ? <ChangeSetCard key="targeted-group" actions={message.pendingActions ?? []} controls={controls} />
      : <PendingActionArtifact key="targeted-preview" action={current} controls={controls} />)
  }
  return sections
}

export function TimelineMessage({ message, controls }: { message: Message; controls?: React.ReactNode }) {
  if (message.role === 'system' && message.blocks?.length) {
    const decisions = message.blocks.filter((block): block is DecisionBlock => block.type === 'ui_action')
    if (decisions.length) return <DecisionAnswer decisions={decisions} />
  }
  if (message.role === 'user') {
    return <div className="tl-entry__text tl-entry__text--plain">{message.content}</div>
  }
  if (message.isStreaming && !message.content && !message.trace && !message.processing && !message.pendingAction) {
    return <div className="typing-dots"><span /><span /><span /></div>
  }
  if (message.blocks?.length) {
    const activeActionIds = new Set([
      ...(message.pendingAction ? [message.pendingAction.id] : []),
      ...(message.pendingActions?.map((action) => action.id) ?? []),
    ])
    // Older rows can put the answer in content and only the review in
    // blocks. Modern rows already carry the markdown explicitly.
    const previewOnly = message.role === 'agent' && message.blocks.every(block => {
      const action = pendingActionFromBlock(block)
      return action && isPreviewState(action)
    })
    return (
      <div className="tl-entry__blocks">
        {previewOnly && <MessageText content={message.content} />}
        {renderStructuredBlocks(message, activeActionIds, controls)}
      </div>
    )
  }
  if (message.pendingActions && message.pendingActions.length > 1) {
    return (
      <>
        <MessageText content={message.content} />
        <ChangeSetCard actions={message.pendingActions} controls={controls} />
      </>
    )
  }
  if (message.pendingAction) {
    return (
      <>
        <MessageText content={message.content} />
        <PendingActionArtifact action={message.pendingAction} controls={controls} />
      </>
    )
  }
  if (isDiffContent(message.content)) {
    return <DiffBlock content={message.content} />
  }
  return <MessageText content={message.content} />
}
