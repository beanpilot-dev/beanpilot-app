import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Conversation, ConversationBlock, PendingActionSummary } from '../src/api/contracts/chat'
import { InfoPane } from '../src/components/InfoPane'
import { summarizeConversationActions } from '../src/lib/conversation-action-summary'

function action(id: string, state: string, actionType: string): PendingActionSummary {
  return {
    id,
    workflow_id: `workflow-${id}`,
    conversation_id: 'conversation-1',
    state,
    action_type: actionType,
    schema_version: 'ledger.v1',
    payload_digest: `digest-${id}`,
    integrity_digest: null,
    display_summary: {},
    base_head_sha: null,
    expires_at: '2026-09-30T00:30:00.000Z',
    created_at: '2026-09-30T00:00:00.000Z',
    resolved_at: '2026-09-30T00:01:00.000Z',
  }
}

const conversation: Conversation = {
  id: 'conversation-1',
  name: 'Synthetic test conversation',
  tag: null,
  account_whitelist: null,
  created_at: '2026-09-30T00:00:00.000Z',
}

function message(pendingAction: PendingActionSummary): { blocks: ConversationBlock[] } {
  return { blocks: [{ id: `block-${pendingAction.id}`, type: 'pending_action_summary', pending_action: pendingAction }] }
}

describe('conversation workflow summary', () => {
  it.each([
    ['unknown', 'Could not verify the decision'],
    ['reconciliation_required', 'The result needs to be verified'],
  ] as const)('prioritizes %s over empty or already committed history without any active review', (state, label) => {
    const publications = [{ workflow_id: 'workflow-current', state }]
    for (const messages of [[], [message(action('prior', 'applied', 'open_account'))]]) {
      const markup = renderToStaticMarkup(
        <InfoPane conversation={conversation} messages={messages} publications={publications} />,
      )
      expect(markup).toContain(label)
      expect(markup).toContain('data-review-target="workflow-current"')
      expect(markup).toContain('View details #current')
      expect(markup).not.toContain('No active ledger change')
      expect(markup).not.toContain('1 change committed in this conversation.')
      expect(markup).not.toContain('>Review</button>')
    }
  })

  it('keeps verification ahead of ongoing publications while preserving a separate active review', () => {
    const markup = renderToStaticMarkup(
      <InfoPane conversation={conversation} isStreaming reviewIds={['active-1234567']} publications={[
        { workflow_id: 'publishing-1234567', state: 'publishing' },
        { workflow_id: 'unknown-1234567', state: 'unknown' },
      ]} />,
    )
    expect(markup).toContain('View details #unknown-1234567')
    expect(markup).toContain('View details #publishing-1234567')
    expect(markup.indexOf('Could not verify the decision')).toBeLessThan(markup.indexOf('>Publishing<'))
    expect(markup).toContain('>Review</button>')
  })

  it('summarizes resolved account opens independently of tag-scoped spending', () => {
    const messages = [message(action('open-1', 'applied', 'open_account'))]
    const summary = summarizeConversationActions(messages)
    const markup = renderToStaticMarkup(<InfoPane conversation={conversation} messages={messages} />)

    expect(summary.applied).toBe(1)
    expect(markup).toContain('1 change committed in this conversation.')
    expect(markup).toContain('No tag-scoped spending yet.')
    expect(markup).not.toContain('No changes have been made yet.')
  })

  it('summarizes committed transaction actions after history hydration without duplicating them', () => {
    const committed = action('transaction-1', 'applied', 'create_transaction')
    const summary = summarizeConversationActions([message(committed), message(committed)])

    expect(summary).toMatchObject({ totalResolved: 1, applied: 1, latestState: 'applied' })
  })

  it('describes a failed action without implying a commit', () => {
    const markup = renderToStaticMarkup(
      <InfoPane conversation={conversation} messages={[message(action('failed-1', 'failed', 'create_transaction'))]} />,
    )
    expect(markup).toContain('The latest change failed; no ledger change was committed.')
  })

  it('shows a later failure even when an earlier action committed', () => {
    const committed = action('committed-1', 'applied', 'open_account')
    const failed = action('failed-2', 'failed', 'create_transaction')
    const markup = renderToStaticMarkup(
      <InfoPane conversation={conversation} messages={[message(committed), message(failed)]} />,
    )

    expect(markup).toContain('The latest change failed; no ledger change was committed.')
    expect(markup).not.toContain('1 change committed in this conversation.')
    expect(markup).toContain('2 ledger changes resolved.')
  })
})
