import { CheckCircle2 } from 'lucide-react'
import type { ConversationBlock } from '../../api/contracts/chat'
import type { Message } from '../../hooks/chat-state'
import { ChangeSetCard, PendingActionArtifact } from './PendingActionRenderer'
import { MarkdownText, MessageText } from './MarkdownText'
import { isExecutablePendingAction } from './pending-action-presentation'
import { DiffBlock, isDiffContent } from './ReviewArtifact'

function BlockRenderer({ block, activeActionIds }: { block: ConversationBlock; activeActionIds: Set<string> }) {
  if (block.type === 'pending_action_summary') {
    return (
      <PendingActionArtifact
        action={block.pending_action}
        fallback={block.text}
        displayOnly={!activeActionIds.has(block.pending_action.id) && isExecutablePendingAction(block.pending_action)}
      />
    )
  }
  if (block.type === 'transaction_preview' || block.type === 'batch_preview') {
    if (block.pending_action) {
      return (
        <PendingActionArtifact
          action={block.pending_action}
          fallback={block.text}
          displayOnly={!activeActionIds.has(block.pending_action.id) && isExecutablePendingAction(block.pending_action)}
        />
      )
    }
    return <DiffBlock content={block.text} />
  }
  if (block.type === 'notice') {
    return <div className={`notice-block notice-block--${block.tone}`}>{block.text}</div>
  }
  if (block.type === 'ui_action') {
    return (
      <div className="ui-action-event">
        <CheckCircle2 size={15} />
        <MarkdownText content={block.text} />
      </div>
    )
  }
  if ('text' in block) {
    return <div className="tl-entry__text"><MarkdownText content={block.text} /></div>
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

function renderStructuredBlocks(message: Message, activeActionIds: Set<string>) {
  const groupedActionIds = shouldGroupPendingActionBlocks(message)
    ? new Set(message.pendingActions?.map((action) => action.id) ?? [])
    : new Set<string>()
  let renderedChangeSet = false

  return message.blocks?.flatMap((block) => {
    // Standalone history deliberately retains only the action reference.
    // Resolve the current preview at render time and never copy its diff into
    // the historical block, which may outlive the review or its expiration.
    if (!groupedActionIds.size && block.type === 'pending_action_summary' && isExecutablePendingAction(block.pending_action)) {
      const current = message.pendingAction ?? message.pendingActions?.[0]
      if (current?.id === block.pending_action.id) {
        return [<PendingActionArtifact key={block.id} action={current} fallback={block.text} />]
      }
    }
    if (!shouldSuppressGroupedPendingActionBlock(block, groupedActionIds)) {
      return [<BlockRenderer key={block.id} block={block} activeActionIds={activeActionIds} />]
    }
    if (renderedChangeSet) return []
    renderedChangeSet = true
    return [<ChangeSetCard key="grouped-pending-actions" actions={message.pendingActions ?? []} />]
  })
}

export function TimelineMessage({ message }: { message: Message }) {
  if (message.role === 'user') {
    return <div className="tl-entry__text tl-entry__text--plain">{message.content}</div>
  }
  if (message.isStreaming && !message.content && !message.trace) {
    return <div className="typing-dots"><span /><span /><span /></div>
  }
  if (message.blocks?.length) {
    const activeActionIds = new Set([
      ...(message.pendingAction ? [message.pendingAction.id] : []),
      ...(message.pendingActions?.map((action) => action.id) ?? []),
    ])
    return (
      <div className="tl-entry__blocks">
        {renderStructuredBlocks(message, activeActionIds)}
      </div>
    )
  }
  if (message.pendingActions && message.pendingActions.length > 1) {
    return (
      <>
        <MessageText content={message.content} />
        <ChangeSetCard actions={message.pendingActions} />
      </>
    )
  }
  if (message.pendingAction) {
    return (
      <>
        <MessageText content={message.content} />
        <PendingActionArtifact action={message.pendingAction} />
      </>
    )
  }
  if (isDiffContent(message.content)) {
    return <DiffBlock content={message.content} />
  }
  return <MessageText content={message.content} />
}
