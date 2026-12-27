import type { ConversationBlock, PendingActionSummary } from '../api/contracts/chat'

export interface ConversationActionSummary {
  totalResolved: number
  applied: number
  failed: number
  discarded: number
  superseded: number
  expired: number
  latestState: PendingActionSummary['state'] | null
}

const terminalStates = new Set(['applied', 'failed', 'discarded', 'superseded', 'expired'])

export function summarizeConversationActions(
  messages: Array<{ blocks?: ConversationBlock[] }>,
): ConversationActionSummary {
  const actions = new Map<string, { action: PendingActionSummary; order: number }>()
  let order = 0
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (block.type !== 'pending_action_summary' || typeof block.pending_action.state !== 'string' || !terminalStates.has(block.pending_action.state)) continue
      actions.set(block.pending_action.id, { action: block.pending_action, order })
      order += 1
    }
  }
  const summaries = [...actions.values()]
  const count = (state: string) => summaries.filter((action) => action.action.state === state).length
  const latest = summaries.sort((left, right) => {
    const timeDifference = Date.parse(right.action.resolved_at ?? right.action.created_at ?? '')
      - Date.parse(left.action.resolved_at ?? left.action.created_at ?? '')
    return (Number.isNaN(timeDifference) ? 0 : timeDifference) || right.order - left.order
  })[0]
  return {
    totalResolved: summaries.length,
    applied: count('applied'),
    failed: count('failed'),
    discarded: count('discarded'),
    superseded: count('superseded'),
    expired: count('expired'),
    latestState: latest?.action.state ?? null,
  }
}
