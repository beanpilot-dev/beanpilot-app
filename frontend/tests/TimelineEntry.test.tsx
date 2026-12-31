import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentRunActivity, AgentRunSummary, PendingActionSummary, ProcessingStateName } from '../src/api/contracts/chat'
import { mapChatSnapshot, mapPersistedMessages, mapStructuredMessages, recoveredActiveProcessingState } from '../src/hooks/chat-utils'
import { TimelineEntry } from '../src/components/TimelineEntry'
import { PendingActionArtifact } from '../src/components/timeline/PendingActionRenderer'
import { ProcessingTrace } from '../src/components/timeline/ProcessingTrace'
import { processingTracePresentation } from '../src/components/timeline/processing-presentation'
import { parseToolDetail } from '../src/api/tool-details'
import { createToolFeed, withObservedActivities } from '../src/hooks/chat-tool-details'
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

function activity(sequence: number, name: string, state: string, overrides: Partial<AgentRunActivity> = {}): AgentRunActivity {
  return {
    run_id: 'run-1',
    event_id: 'event-' + sequence,
    sequence,
    category: 'tool',
    state,
    phase: 'execution',
    actor: 'agent',
    task_id: 'tool_' + name,
    visibility: 'details',
    display_key: 'agent.tool.' + name + '.' + state,
    display_args: {},
    fallback_text: null,
    safe_detail_summary: null,
    ...overrides,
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
  it('only marks the runtime preview as validated when the report covers all operations', () => {
    const render = (validation: unknown) => renderToStaticMarkup(<PendingActionArtifact action={{
      id: 'preview', state: 'active', action_type: 'change_set',
      display_summary: { kind: 'change_set_preview', review: {
        operations: [{ type: 'insert', kind: 'price', diff: 'price change' }], impact: {}, diff: '+price change', validation,
      } },
    }} />)
    expect(render({ status: 'validated', operation_count: 1 })).toContain('bean-check passed')
    expect(render({ status: 'validated', operation_count: 2 })).toContain('Validation result unavailable')
    expect(render(undefined)).not.toContain('bean-check passed')
    const plain = renderToStaticMarkup(<TimelineEntry message={message({ content: '@@ -1 +1 @@\n+example' })} />)
    expect(plain).not.toContain('bean-check passed')
    expect(plain).not.toContain('Confirming will commit')
  })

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
    expect(historical).toContain('Reviewed changes')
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
    expect(output).toContain('Change preview')
    const superseded = renderToStaticMarkup(
      <PendingActionArtifact action={pendingAction('old', 'superseded')} displayOnly />,
    )
    expect(superseded).toContain('Previous preview')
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
    expect(output.match(/bean-check passed/g)).toHaveLength(2)
    expect(output).not.toContain('Validation result unavailable')
    expect(output.indexOf('Review these changes.')).toBeLessThan(output.indexOf('change-set-card'))
  })

  it('keeps an unavailable validation attached only to the member without a report', () => {
    const first = pendingAction('checked')
    const second = { ...pendingAction('unchecked'), display_summary: { summary: 'Preview without a report' } }
    const output = renderToStaticMarkup(<TimelineEntry message={message({
      pendingAction: first, pendingActions: [first, second], requireUserInput: true,
    })} />)
    expect(output.match(/bean-check passed/g)).toHaveLength(1)
    expect(output.match(/Validation result unavailable/g)).toHaveLength(1)
    expect(output.slice(output.lastIndexOf('</details>'))).not.toContain('Validation')
  })
})

describe('processing trace rendering', () => {
  it('only carries authorized, completed activity references past the recent run window', () => {
    const snapshot = { structured_messages: [{
      conversation_id: 'conversation-1', id: 'message-1', sequence: 1, source: null,
      role: 'assistant' as const, content: null, blocks: [], created_at: '', updated_at: '',
    }] }
    const saved = activity(2, 'ledger_accounts', 'completed', { display_args: { detail_start_sequence: 1 } })
    const previous = (row: AgentRunActivity) => [message({ trace: trace([row]) })]
    const archive = (row: AgentRunActivity) => mapChatSnapshot('conversation-1', snapshot, false, previous(row))[0]
    expect(archive(saved).storedToolRun).toEqual({ id: 'run-1', conversation_id: 'conversation-1', status: 'succeeded', workflow_id: null })
    expect(archive(saved).trace).toBeUndefined()
    for (const invalid of [{ run_id: 'other' }, { state: 'started' }, { visibility: 'internal' as const },
      { display_args: {} }, { display_args: { detail_start_sequence: 2 } }]) {
      expect(archive({ ...saved, ...invalid }).storedToolRun).toBeUndefined()
    }
    const recent = { ...snapshot, agent_runs: [trace([saved])] }
    expect(mapChatSnapshot('conversation-1', recent, false, previous(saved))[0].storedToolRun).toBeUndefined()
  })

  it('keeps real streamed pairs in memory after a terminal snapshot without stored activity', () => {
    const feed = createToolFeed()
    const name = 'ledger_accounts'
    const activities = [activity(1, name, 'started'), activity(2, name, 'completed')]
    feed.record('chat', {
      type: 'tool_detail', run_id: 'run-1', version: 1, tool_name: name,
      outcome: 'returned', arguments: {}, result: {}, truncated: false, start_sequence: 1, end_sequence: 2,
    }, activities)
    const terminal = { ...trace([]), conversation_id: 'chat' }
    const render = (conversation: string) => {
      const live = feed.get(conversation, terminal.id)
      const row = message({ trace: withObservedActivities(terminal, live) })
      return processingTracePresentation(row, live)
    }
    expect(render('chat')?.steps[0].detail?.tool_name).toBe(name)
    expect(terminal.activities).toEqual([])
    expect(render('other')).toBeNull()
    feed.clear()
    expect(render('chat')).toBeNull()
  })

  it('pairs concurrent calls in start order, even when the second call fails first', () => {
    const name = 'ledger_accounts'
    const activities = [activity(1, name, 'started'), activity(2, name, 'started'),
      activity(3, name, 'failed'), activity(4, name, 'completed', { display_args: { detail_start_sequence: 1 } })]
    const frame = {
      type: 'tool_detail', run_id: 'run-1', version: 1, tool_name: name,
      outcome: 'returned', arguments: {}, result: {}, truncated: false, start_sequence: 1, end_sequence: 4,
    }
    const first = parseToolDetail(frame)!
    const second = parseToolDetail({ ...frame, start_sequence: 2, end_sequence: 3, outcome: 'failed' })!
    const row = message({ trace: trace(activities) })
    const steps = processingTracePresentation(row, [second, first, first])!.steps
    expect(steps.map(step => [step.state, step.detail?.start_sequence])).toEqual([['completed', 1], ['failed', 2]])
    for (const bad of [{ start_sequence: 2 }, { run_id: 'elsewhere' }, { tool_name: 'ledger_status' },
      { outcome: 'failed' } as const, { end_sequence: 12 }]) {
      expect(processingTracePresentation(row, [{ ...first, ...bad }])!.steps.some(step => step.detail)).toBe(false)
    }
  })

  it('distinguishes a proven approval from an unanswered deferred start and from publishing', () => {
    const start = activity(1, 'prepare_change_set', 'started')
    const pending = { id: 'preview', workflow_id: 'flow' }
    const run = { ...trace([start]), workflow_id: 'flow' }
    const row = message({ trace: run, pendingAction: pending })
    const html = renderToStaticMarkup(<ProcessingTrace message={row} />)
    expect(html).toContain('Review created')
    expect(html).not.toMatch(/No result|Written to ledger/)
    const other = message({ trace: run, pendingAction: { ...pending, workflow_id: 'another' } })
    expect(processingTracePresentation(other)!.steps[0].state).toBe('unreported')
    const complete = { ...run, activities: [start, activity(2, 'prepare_change_set', 'completed')] }
    const detail = parseToolDetail({
      type: 'tool_detail', run_id: 'run-1', version: 1, tool_name: 'prepare_change_set', workflow_id: 'flow',
      outcome: 'approval_required', arguments: {}, result: {}, truncated: false, start_sequence: 1, end_sequence: 2,
    })!
    const withRun = message({ trace: complete })
    expect(processingTracePresentation(withRun, [detail])!.steps[0].review).toBe('flow')
    expect(processingTracePresentation(withRun, [{ ...detail, workflow_id: 'wrong' }])!.steps[0].detail).toBeUndefined()
  })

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

  it('uses the completed workflow count, merges starts with results and preserves repeated calls in sequence', () => {
    const activities = [
      activity(4, 'ledger_query', 'completed'),
      activity(1, 'ledger_accounts', 'started'),
      activity(2, 'ledger_accounts', 'completed'),
      activity(3, 'ledger_query', 'started'),
      activity(4, 'ledger_query', 'completed'),
      activity(5, 'ledger_query', 'completed'),
      activity(6, 'prepare_change_set', 'started'),
      activity(7, 'workflow', 'completed', { category: 'workflow', display_key: 'workflow.awaiting_approval',
        display_args: { tool_count: 7 }, visibility: 'timeline' }),
    ]
    const html = renderToStaticMarkup(<ProcessingTrace message={message({ trace: trace(activities) })} />)
    expect(html).toContain('<details><summary>')
    expect(html).toContain('class="processing-trace__count">7')
    expect(html.match(/<code>ledger_accounts<\/code>/g)).toHaveLength(1)
    expect(html.match(/<code>ledger_query<\/code>/g)).toHaveLength(2)
    expect(html.indexOf('Find accounts')).toBeLessThan(html.indexOf('Query ledger'))
    expect(html).toContain('No result')
    expect(html).not.toContain('In progress')
  })

  it('only exposes public metadata, including failed timeline events and unknown tools', () => {
    const untrusted = 'private_probe'
    const activities = [
      activity(1, untrusted, 'completed', { fallback_text: untrusted, safe_detail_summary: untrusted,
        display_args: { untrusted, tool_count: 1 }, actor: untrusted, phase: untrusted }),
      activity(2, 'ledger_query', 'failed', { visibility: 'timeline' }),
      activity(3, 'ledger_status', 'completed', { visibility: 'internal' }),
      activity(4, 'run_code', 'completed', { run_id: 'another-run' }),
      activity(5, 'ledger_accounts', 'completed', { display_key: 'agent.tool.ledger_accounts.started' }),
    ]
    const html = renderToStaticMarkup(<ProcessingTrace message={message({
      trace: { ...trace(activities), status: 'failed', failure_message: untrusted },
    })} />)
    expect(html).toContain('Processing failed')
    expect(html).toContain('Tool call')
    expect(html).toContain('<code>ledger_query</code>')
    expect(html).toContain('data-state="failed"')
    expect(html).not.toContain('processing-trace__count')
    expect(html).not.toMatch(/private_probe|ledger_status|run_code|ledger_accounts/)
  })

  it.each([undefined, '2', -2, 1.5, Number.MAX_SAFE_INTEGER + 1])('does not infer totals with an invalid counter (%s)', count => {
    const activities = [
      activity(1, 'ledger_status', 'completed'),
      activity(2, 'workflow', 'completed', { category: 'workflow', display_key: 'workflow.execution.completed',
        display_args: { tool_count: count } }),
    ]
    const html = renderToStaticMarkup(<ProcessingTrace message={message({ trace: trace(activities) })} />)
    expect(html).not.toContain('processing-trace__count')
  })

  it('shows live progress once and keeps details when structured output supersedes the live status', () => {
    const live = { ...trace([activity(1, 'ledger_query', 'started')]), status: 'running' }
    const processing = { state: 'working' as const }
    const html = renderToStaticMarkup(<TimelineEntry message={message({ trace: live, processing, isStreaming: true })} />)
    expect(html.match(/Working on your request/g)).toHaveLength(1)
    expect(html).not.toContain('typing-dots')
    expect(html).toContain('In progress')
    const done = renderToStaticMarkup(<TimelineEntry message={message({
      processing, trace: { ...live, status: 'succeeded' }, blocks: [{ type: 'text', id: 'answer', text: 'Ready' }],
    })} />)
    expect(done).not.toMatch(/Working on your request|In progress/)
    expect(done).toContain('ledger_query')
  })

  it('does not keep a working spinner after a plain response or a terminal run failure', () => {
    const processing = { state: 'working' as const }
    const plain = renderToStaticMarkup(<TimelineEntry message={message({ processing, content: 'Done', isStreaming: false })} />)
    expect(plain).not.toContain('Working on your request')
    const failed = renderToStaticMarkup(<TimelineEntry message={message({
      processing, trace: { ...trace([]), status: 'failed' }, isStreaming: false,
    })} />)
    expect(failed).toContain('Processing failed')
    expect(failed).not.toContain('Working on your request')
  })

  it('does not invent a read-only guarantee when reconnecting to a running history row', () => {
    expect(recoveredActiveProcessingState().ledgerMutationState).toBeUndefined()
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
    expect(html).not.toContain('node="[object Object]"')
  })

  it('only adds decorative comparisons to a single-currency expense table, preserving text and precision', () => {
    const content = '| 分类 | 金额 |\n|---|---:|\n| 地铁 | 100.00 CNY |\n| 公交 | 50.0000 CNY |'
    const html = renderToStaticMarkup(<TimelineEntry message={message({ content })} />)
    expect(html).toContain('<table class="category-table">')
    expect(html).toContain('100.00 CNY')
    expect(html).toContain('50.0000 CNY')
    expect(html).toContain('width:50%')
    expect(html).toContain('scope="row">地铁')
    expect(html).toContain('scope="col">金额')
  })

  it.each([
    ['Category', '7', '14'], ['Count', '7.00 USD', '14.00 USD'],
    ['Category', '7.00 CNY', '14.00 USD'], ['Category', '-7.00 USD', '14.00 USD'],
    ['Category', '7.00 PTS', '14.00 PTS'], ['Category', '**7.00 CNY**', '14.00 CNY'],
    ['Category', '0.00 CNY', '0.00 CNY'],
  ])('keeps ordinary GFM for ambiguous %s rows with %s and %s', (category, a, b) => {
    const content = `| ${category} | Amount |\n|---|---:|\n| First | ${a} |\n| Second | ${b} |`
    const html = renderToStaticMarkup(<TimelineEntry message={message({ content })} />)
    expect(html).toContain('md-table-scroll')
    expect(html).not.toContain('category-table')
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
