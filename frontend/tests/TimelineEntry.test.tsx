import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentRunActivity, AgentRunSummary, PendingActionSummary, ProcessingStateName } from '../src/api/contracts/chat'
import { mapPersistedMessages, mapStructuredMessages } from '../src/hooks/chat-utils'
import { TimelineEntry } from '../src/components/TimelineEntry'
import { PendingActionArtifact } from '../src/components/timeline/PendingActionRenderer'
import { activityDetailGroups } from '../src/components/timeline/processing-presentation'
import { ProcessingTrace } from '../src/components/timeline/ProcessingTrace'
import type { Message } from '../src/hooks/chat-state'

function pendingAction(id: string, state: string = 'active'): PendingActionSummary {
  return {
    id,
    state,
    action_type: 'commit_transaction',
    display_summary: {
      title: `Proposal ${id}`,
      summary: `Summary ${id}`,
      diff: `@@ -0,0 +1 @@\n+2026-07-15 * "Proposal ${id}"`,
      validation_summary: 'bean-check passed',
    },
  }
}

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: 'message-1',
    role: 'agent',
    content: '',
    ...overrides,
  }
}

function activity(eventId: string, sequence: number, summary: string, taskId = 'task_one'): AgentRunActivity {
  return {
    run_id: 'run-1',
    event_id: eventId,
    sequence,
    category: 'tool',
    state: 'completed',
    phase: 'tool',
    actor: 'agent',
    task_id: taskId,
    visibility: 'details',
    display_key: 'agent.tool.query.completed',
    display_args: {},
    fallback_text: null,
    safe_detail_summary: summary,
  }
}

function trace(activities: AgentRunActivity[]): AgentRunSummary {
  return {
    id: 'run-1',
    conversation_id: 'conversation-1',
    triggering_message_id: null,
    triggering_action_id: null,
    final_assistant_message_id: 'message-1',
    status: 'succeeded',
    phase: 'completed',
    client_request_id: null,
    request_id: null,
    context_manifest: {},
    failure_code: null,
    failure_message: null,
    failure_metadata: {},
    started_at: null,
    ended_at: null,
    created_at: '2026-07-15T00:00:00Z',
    updated_at: '2026-07-15T00:00:01Z',
    activities,
  }
}

describe('pending action rendering', () => {
  it('renders both operations under one sealed composite approval', () => {
    const action: PendingActionSummary = {
      id: 'composite', state: 'active', action_type: 'change_set',
      display_summary: {
        kind: 'change_set_preview', summary: 'Apply 2 related ledger changes',
        items: [
          { type: 'open_account', summary: 'Open first', diff: '2026-01-01 open Assets:First USD' },
          { type: 'open_account', summary: 'Open second', diff: '2026-01-01 open Assets:Second USD' },
        ],
      },
    }
    const preview = renderToStaticMarkup(<PendingActionArtifact action={action} />)
    expect(preview.match(/class="change-set-card__item"/g)).toHaveLength(2)
    expect(preview).toContain('open Assets:First USD')
    expect(preview).toContain('open Assets:Second USD')
    const applied = renderToStaticMarkup(<PendingActionArtifact action={{ ...action, state: 'applied' }} />)
    expect(applied).toContain('Committed to ledger')
    expect(applied).not.toContain('change-set-card__item')
    const historical = renderToStaticMarkup(<PendingActionArtifact action={{ ...action, state: 'applied' }} displayOnly />)
    expect(historical).toContain('Previous preview')
    expect(historical).toContain('This preview is display-only and can no longer be committed.')
    expect(historical).not.toContain('Confirming will commit and push')
  })

  it.each([false, true])('shows reconciliation details with one confirmation note (mixed: %s)', (mixed) => {
    const accounts = ['Assets:Cash', 'Assets:Bank:Checking', 'Liabilities:Card', 'Assets:Savings']
    const action: PendingActionSummary = {
      id: 'reconciliations', state: 'active', action_type: 'change_set',
      display_summary: {
        kind: 'change_set_preview', summary: 'Review ledger changes',
        items: [...accounts.map((account, index) => ({
          type: 'balance_reconciliation',
          kind: 'balance_reconciliation_preview',
          account,
          observed_date: '2026-05-31',
          cutoff: 'end_of_day',
          assertion_date: '2026-06-01',
          current_balance: `${index + 10} CNY`,
          target_balance: `${index + 20} CNY`,
          adjustment: '10 CNY',
          adjustment_account: 'Equity:Opening-Balances',
          assertion_status: 'will_verify',
          generated_statements: `2026-06-01 balance ${account}  ${index + 20} CNY`,
        })), ...(mixed ? [{ type: 'commit_transaction', summary: 'Record purchase', diff: '2026-06-01 * "Purchase"' }] : [])],
      },
    }
    const preview = renderToStaticMarkup(<PendingActionArtifact action={action} />)
    expect(preview.match(/class="change-set-card__item"/g)).toHaveLength(mixed ? 5 : 4)
    expect(preview.match(/Current ledger balance/g)).toHaveLength(4)
    expect(preview.match(/End of day/g)).toHaveLength(4)
    expect(preview.match(/Confirming will commit and push/g)).toHaveLength(1)
    accounts.forEach((account, index) => {
      expect(preview).toContain(`<summary>${account}</summary>`)
      expect(preview).toContain(`balance ${account}  ${index + 20} CNY`)
    })
    const historical = renderToStaticMarkup(<PendingActionArtifact action={{ ...action, state: 'applied' }} displayOnly />)
    expect(historical.match(/class="change-set-card__item"/g)).toHaveLength(mixed ? 5 : 4)
    expect(historical).not.toContain('Confirming will commit and push')
  })

  it('shows unresolved publication as applying without executable controls', () => {
    const output = renderToStaticMarkup(<PendingActionArtifact action={pendingAction('running', 'applying')} />)
    expect(output).toContain('Applying approved changes')
    expect(output).not.toContain('Preview ready')
  })
  it('renders transaction deletion as a high-risk removed directive', () => {
    const output = renderToStaticMarkup(
      <PendingActionArtifact
        action={{
          id: 'delete-1',
          state: 'active',
          action_type: 'delete_transaction',
          display_summary: {
            kind: 'transaction_delete_preview',
            title: 'Delete transaction',
            summary: 'Remove exactly this transaction.',
            removed_directive: '2026-07-15 * "Duplicate"\n  Assets:Cash  -10 CNY',
            source_path: 'data/agent_inc/2026-07.beancount',
            source_start_line: 10,
            source_end_line: 11,
            deletion_classification: 'high_risk_transaction_deletion',
          },
        }}
      />,
    )
    expect(output).toContain('High-risk deletion preview')
    expect(output).toContain('2026-07-15 * &quot;Duplicate&quot;')
    expect(output).toContain('review-artifact--deletion')
    expect(output).not.toContain('diff-block')
  })

  it('distinguishes executable previews from terminal action receipts', () => {
    const executable = renderToStaticMarkup(<PendingActionArtifact action={pendingAction('active')} />)
    expect(executable).toContain('review-artifact')
    expect(executable).toContain('Preview ready')
    expect(executable).not.toContain('approval-receipt')

    const historical = renderToStaticMarkup(<PendingActionArtifact action={pendingAction('applied', 'applied')} />)
    expect(historical).toContain('approval-receipt approval-receipt--success')
    expect(historical).toContain('Committed to ledger')
    expect(historical).not.toContain('diff-block')
  })

  it('keeps display-only active artifacts collapsed and non-executable', () => {
    const output = renderToStaticMarkup(
      <PendingActionArtifact action={pendingAction('stale')} displayOnly />,
    )
    expect(output).toContain('previous-preview')
    expect(output).toContain('Previous preview')
    expect(output).toContain('This preview is display-only and can no longer be committed.')
  })
})

describe('grouped change-set rendering', () => {
  it('renders structured pending-action blocks as one grouped card in message order', () => {
    const first = pendingAction('one')
    const second = pendingAction('two')
    const output = renderToStaticMarkup(
      <TimelineEntry
        message={message({
          blocks: [
            { id: 'text', type: 'markdown', text: 'Review these changes.' },
            { id: 'first', type: 'pending_action_summary', pending_action: first },
            { id: 'second', type: 'pending_action_summary', pending_action: second },
          ],
          pendingAction: first,
          pendingActions: [first, second],
          requireUserInput: true,
        })}
      />,
    )

    expect(output.match(/class="change-set-card"/g)).toHaveLength(1)
    expect(output).toContain('2 proposals ready for review')
    expect(output).toContain('Proposal one')
    expect(output).toContain('Proposal two')
    expect(output.indexOf('Review these changes.')).toBeLessThan(output.indexOf('change-set-card'))
  })
})

describe('processing trace rendering', () => {
  const states: Array<[ProcessingStateName, string, string]> = [
    ['working', 'processing-trace--active', 'Working on your request'],
    ['waiting_for_review', 'processing-trace--active', 'Preview ready'],
    ['completed', 'processing-trace--complete', 'Processing complete'],
    ['failed', 'processing-trace--failed', 'Processing failed'],
  ]

  it.each(states)('renders the %s processing presentation', (state, className, label) => {
    const output = renderToStaticMarkup(
      <ProcessingTrace message={message({ processing: { state } })} />,
    )
    expect(output).toContain(className)
    expect(output).toContain(label)
  })

  it('groups activity details by task and compacts consecutive repeated labels', () => {
    const activities = [
      activity('event-1', 1, 'Queried ledger'),
      activity('event-2', 2, 'Queried ledger'),
      activity('event-3', 3, 'Validated result'),
      activity('event-4', 4, 'Loaded context', 'task_two'),
    ]
    const groups = activityDetailGroups(activities)
    expect(groups).toHaveLength(2)
    expect(groups[0].activities).toEqual([
      { key: 'event-1', label: 'Queried ledger', count: 2 },
      { key: 'event-3', label: 'Validated result', count: 1 },
    ])

    const output = renderToStaticMarkup(
      <ProcessingTrace message={message({ trace: trace(activities) })} />,
    )
    expect(output).toContain('Task One')
    expect(output).toContain('Task Two')
    expect(output).toContain('Queried ledger x2')
    expect(output.match(/Queried ledger/g)).toHaveLength(1)
  })
})


describe('message text fidelity', () => {
  it('preserves user whitespace and literal markdown even with structured blocks', () => {
    const content = '  1. first\nsecond\n\n- literal item\n<script>unsafe</script>  '
    const html = renderToStaticMarkup(<TimelineEntry message={message({ role: 'user', content,
      blocks: [{ id: 'text', type: 'text', text: content }] as Message['blocks'] })} />)
    expect(html).toContain('  1. first\nsecond\n\n- literal item\n&lt;script&gt;unsafe&lt;/script&gt;  ')
    expect(html).not.toMatch(/<(ol|ul|script)[ >]/)
  })

  it('retains assistant GFM tables, nested lists and valid fenced code markup', () => {
    const html = renderToStaticMarkup(<TimelineEntry message={message({ content:
      '## Heading\n\n1. First\n   - Nested\n\n| A | B |\n| - | - |\n| value | description |\n\n```text\nexample\n```' })} />)
    expect(html).toContain('<ol>')
    expect(html).toContain('<ul>')
    expect(html).toContain('md-table-scroll')
    expect(html).toContain('class="language-text"')
    expect(html).not.toMatch(/<pre[^>]*><pre/)
  })
})


it('preserves user whitespace after legacy and structured history hydration', () => {
  const content = '  1. first\nnext\n\n- literal\n  '
  const structured = { id: 'u1', conversation_id: 'c1', sequence: 1, role: 'user' as const,
    content, blocks: [], source: null, created_at: '', updated_at: '' }
  for (const recovered of [mapPersistedMessages('c1', [{ role: 'user', content }], false),
    mapStructuredMessages('c1', [structured], false)]) {
    expect(recovered[0].content).toBe(content)
    expect(renderToStaticMarkup(<TimelineEntry message={recovered[0]} />)).toContain(content)
  }
})
