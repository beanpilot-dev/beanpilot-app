import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRunSummary, ConversationBlock, StructuredConversationMessage } from '../src/api/contracts/chat'
import { chatStreamUpdate } from '../src/hooks/chat-stream-updates'
import type { Message } from '../src/hooks/chat-state'
import { mapChatSnapshot } from '../src/hooks/chat-utils'

const prose = 'Here is the **complete reply**. Please review these entries first.'
const pending = { id: 'action', workflow_id: 'workflow', state: 'active', display_summary: { summary: 'Synthetic preview' } }
const archive = { ...pending, display_summary: {} }
const raw = 'Unlocalized event with an untrusted message'
const decision = { id: 'click', type: 'ui_action', action: 'confirm', pending_action_id: pending.id, text: raw } as const
const row = (id: string, role: StructuredConversationMessage['role'], blocks: ConversationBlock[], content: string | null = null): StructuredConversationMessage => ({
  id, conversation_id: 'chat', sequence: 1, role, content, blocks, source: null, created_at: '', updated_at: '',
})
const assistant = row('reply', 'assistant', [
  { id: 'md', type: 'markdown', text: prose },
  { id: 'review', type: 'pending_action_summary', pending_action: archive },
], prose)
const answer = row('decision', 'system', [decision], raw)
const receipt = row('receipt', 'assistant', [
  { id: 'published', type: 'pending_action_summary', pending_action: { ...archive, state: 'applied' }, text: 'Publication receipt' },
])
const followup = row('follow', 'assistant', [{ id: 'result', type: 'markdown', text: 'Next answer' }])
const copy = {
  en: {
    confirm: 'Approve this change', cancel: 'Discard this change', edit_before_commit: 'Edit before publishing',
    request_changes: 'Request changes', many: 'Approve these 2 changes', paused: 'The next step is paused', failed: 'The next step failed',
  },
  'zh-CN': {
    confirm: '确认这次变更', cancel: '放弃这次变更', edit_before_commit: '先修改再发布',
    request_changes: '需要修改', many: '确认这 2 项变更', paused: '后续步骤已暂停', failed: '后续步骤未能完成',
  },
}

describe.each(['en', 'zh-CN'] as const)('structured decisions (%s)', locale => {
  const labels = copy[locale]
  let timeline: (messages: Message[]) => string
  beforeEach(async () => {
    vi.stubGlobal('navigator', { language: locale })
    vi.resetModules()
    const { TimelineMessages } = await import('../src/components/TimelineEntry')
    timeline = messages => renderToStaticMarkup(<TimelineMessages messages={messages} />)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('links the archived section to its original review without reviving any decisions', async () => {
    const { TimelineMessages, OpenApproval } = await import('../src/components/TimelineEntry')
    const messages = mapChatSnapshot('chat', { structured_messages: [assistant, answer, receipt] }, false)
    const html = renderToStaticMarkup(
      <OpenApproval.Provider value={{ conversationId: 'chat', ids: [], selected: null, busy: false, open: vi.fn() }}>
        <TimelineMessages messages={messages} />
      </OpenApproval.Provider>,
    )
    expect(html.match(/href="\/approvals\/chat\/workflow"/g)).toHaveLength(1)
    expect(html).not.toContain('review-composer__commit')
    expect(timeline(messages)).not.toContain('href="/approvals/')
  })

  it('does not navigate to malformed, absent or cross-conversation approvals', async () => {
    const { ReviewLink, OpenApproval } = await import('../src/components/timeline/ReviewLink')
    const html = renderToStaticMarkup(
      <OpenApproval.Provider value={{ conversationId: 'chat', ids: [], selected: null, busy: false, open: vi.fn() }}>
        <ReviewLink workflow="bad/id">one</ReviewLink>
        <ReviewLink workflow="id" conversation="another">two</ReviewLink>
        <ReviewLink workflow={null}>three</ReviewLink>
      </OpenApproval.Provider>,
    )
    expect(html).toBe('')
  })

  it('keeps one read-only link on a receipt when the original preview has been evicted', async () => {
    const { TimelineMessages, OpenApproval } = await import('../src/components/TimelineEntry')
    const messages = mapChatSnapshot('chat', { structured_messages: [receipt] }, false)
    const html = renderToStaticMarkup(
      <OpenApproval.Provider value={{ conversationId: 'chat', ids: [], selected: null, busy: false, open: vi.fn() }}>
        <TimelineMessages messages={messages} />
      </OpenApproval.Provider>,
    )
    expect(html.match(/href="\/approvals\/chat\/workflow"/g)).toHaveLength(1)
    expect(html).not.toContain('review-composer__commit')
  })

  it.each([1, 3])('links each workflow separately and shows the selected group size (%i) inside the reviewed change', async count => {
    const { TimelineMessages, OpenApproval, reviewLabel } = await import('../src/components/TimelineEntry')
    const { ChatInput } = await import('../src/components/ChatInput')
    const { createChatDrafts } = await import('../src/hooks/useChatDrafts')
    const ids = ['first-1234567', 'second-1234567']
    const actions = ids.flatMap((id, index) => Array.from({ length: index === 0 ? count : 1 }, (_, n) =>
      ({ ...pending, action_type: 'change_set', id: 'action-' + id + '-' + n, workflow_id: id })))
    const messages = mapChatSnapshot('chat', {
      structured_messages: ids.map(id => row(id, 'assistant', actions.filter(item => item.workflow_id === id)
        .map(action => ({ id: 'block-' + action.id, type: 'pending_action_summary', pending_action: action })))),
      pending_actions: actions,
    }, true)
    const selected = ids[0]
    const html = renderToStaticMarkup(
      <OpenApproval.Provider value={{ ids, selected, busy: false, open: vi.fn(), select: vi.fn(),
        decision: { message: messages[0], disabled: false, commit: vi.fn(), discard: vi.fn() } }}>
        <TimelineMessages messages={messages} />
        <ChatInput mode="commit" drafts={createChatDrafts()} conversationId="chat" disabled={false}
          selectedReview={{ id: selected, label: reviewLabel(selected, ids), locate: vi.fn() }}
          onSend={vi.fn()} onRequestChanges={vi.fn()} />
      </OpenApproval.Provider>,
    )
    expect(html.match(/class="link approval-link"/g)).toHaveLength(2)
    expect(html.match(/data-selected="true"/g)).toHaveLength(1)
    expect(html).toContain('data-review-target="first-1234567"')
    expect(html.match(/#first-1234567/g)).toHaveLength(4)
    expect(html.match(/#second-1234567/g)).toHaveLength(1)
    expect(html).toContain(locale === 'zh-CN' ? '选择此项' : 'Select this review')
    const text = count === 1 ? ['Approve and publish', '批准并发布'] : ['Confirm group (3)', '确认这组（3）']
    expect(html).toContain(text[locale === 'zh-CN' ? 1 : 0])
    expect(html).not.toMatch(/Confirm all|全部确认/)
    expect(html.match(/<textarea/g)).toHaveLength(1)
    expect(html.match(/review-composer__commit/g)).toHaveLength(1)
    expect(html.indexOf('review-composer__commit')).toBeLessThan(html.indexOf('</article></div>'))
    const described = [...html.matchAll(/aria-describedby="([^"]+)"/g)].map(match => match[1])
    expect(described).toHaveLength(4)
    expect(new Set(described).size).toBe(2)
    for (const id of described) expect(html).toContain('id="' + id + '"')
  })

  it('never promotes a stale duplicate, unavailable group or read-only preview to an enabled decision', async () => {
    const { TimelineMessages, OpenApproval } = await import('../src/components/TimelineEntry')
    const messages = mapChatSnapshot('chat', { structured_messages: [assistant], pending_actions: [pending] }, true)
    const render = (message: Message, selected: string | null, disabled = false) => renderToStaticMarkup(
      <OpenApproval.Provider value={{ ids: ['workflow'], selected, busy: false,
        decision: { message, disabled, commit: vi.fn(), discard: vi.fn() } }}>
        <TimelineMessages messages={messages} />
      </OpenApproval.Provider>,
    )
    expect(render({ ...messages[0] }, 'workflow')).not.toContain('review-composer__commit')
    expect(render(messages[0], null)).not.toContain('review-composer__commit')
    expect(render(messages[0], 'workflow', true)).toMatch(/review-composer__commit" type="button" disabled/)
  })

  it('distinguishes temporary loss of the decision response from an unverifiable Git result', async () => {
    const { OpenApproval, PublicationNotices } = await import('../src/components/TimelineEntry')
    const html = renderToStaticMarkup(
      <OpenApproval.Provider value={{ ids: [], selected: null, busy: false, open: vi.fn() }}>
        <PublicationNotices items={[
          { workflow_id: 'waiting', state: 'publishing' },
          { workflow_id: 'unknown', state: 'unknown' },
          { workflow_id: 'verify', state: 'reconciliation_required' },
        ]} refresh={vi.fn()} />
      </OpenApproval.Provider>)
    expect(html).toContain(locale === 'zh-CN' ? '暂时无法确认审批状态' : 'Could not verify the decision')
    expect(html).toContain(locale === 'zh-CN' ? '发布结果需要核实' : 'The result needs to be verified')
    expect(html.match(/class="link approval-link"/g)).toHaveLength(3)
    expect(html).not.toContain('review-composer__commit')
  })

  it('keeps the complete response and review section together through streaming, history and publication', () => {
    const initial: Message[] = [{ id: 'reply', role: 'agent', content: '', isStreaming: true }]
    const terminal = { is_task_complete: false, require_user_input: true, content: prose }
    const streamed = chatStreamUpdate(terminal, 'reply', 'request')!.updateMessages(initial)
    const staged = chatStreamUpdate({
      ...terminal, type: 'approval_required', content: '', pending_action: pending, pending_actions: [pending],
    }, 'reply', 'request')!.updateMessages(streamed)
    expect(timeline(staged)).not.toContain('Synthetic preview')
    const preview = chatStreamUpdate({
      ...terminal, type: 'run_status', content: '', pending_actions: [pending],
      run: { id: 'run', workflow_id: 'workflow', client_request_id: 'request', status: 'succeeded' } as AgentRunSummary,
    }, 'reply', 'request')!.updateMessages(staged)
    const restored = mapChatSnapshot('chat', { structured_messages: [assistant], pending_actions: [pending] }, true)
    const legacy = mapChatSnapshot('chat', {
      structured_messages: [{ ...assistant, blocks: assistant.blocks.slice(1) }], pending_actions: [pending],
    }, true)
    const targeted = mapChatSnapshot('chat', {
      structured_messages: [{ ...assistant, blocks: assistant.blocks.slice(0, 1) }],
      pending_actions: [{ ...pending, target_message_id: assistant.id }],
    }, true)
    const repeated = mapChatSnapshot('chat', {
      structured_messages: [{ ...assistant, blocks: [...assistant.blocks, { ...assistant.blocks[1], id: 'again' }] }],
      pending_actions: [pending],
    }, true)
    for (const messages of [preview, restored, legacy, targeted, repeated]) {
      expect(messages).toHaveLength(1)
      expect(messages[0]).toMatchObject({ role: 'agent', content: prose, requireUserInput: true })
      const html = timeline(messages)
      expect(html.match(/<strong>complete reply<\/strong>/g)).toHaveLength(1)
      expect(html.match(/Synthetic preview/g)).toHaveLength(1)
      expect(html.indexOf('Please review')).toBeLessThan(html.indexOf('Synthetic preview'))
      expect(html).not.toContain('tl-entry--decision')
      expect(html).not.toContain('processing-trace__summary')
    }

    const published = mapChatSnapshot('chat', {
      structured_messages: [assistant, answer, receipt, followup], pending_actions: [],
    }, false)
    expect(published.map(m => m.role)).toEqual(['agent', 'system', 'agent', 'agent'])
    const html = timeline(published)
    const parts = ['<strong>complete reply</strong>', 'class="previous-preview"', labels.confirm, 'Publication receipt', 'Next answer']
    for (const text of parts) {
      expect(html).toContain(text)
      expect(html.indexOf(text)).toBe(html.lastIndexOf(text))
    }
    const order = parts.map(text => html.indexOf(text))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(html).toContain('tl-entry--decision')
    expect(html).not.toContain('tl-entry--user')
    expect(html).not.toContain(raw)
    expect(html).not.toContain('Synthetic preview')
    expect(html).not.toContain('tl-entry--pending')
    expect(html).toContain(locale === 'zh-CN' ? '已审阅的变更' : 'Reviewed changes')
    expect(html).not.toContain('<details class="previous-preview"')
    expect(html).not.toContain('previous-preview__body')
  })

  it('localizes a successful host receipt and preserves the exact short commit identifier', () => {
    const text = 'Review approved.\nBeanPilot committed the reviewed change after bean-check passed.\nGit commit: abc123456def'
    const host = { ...receipt, blocks: [{ ...receipt.blocks[0], text }] }
    const html = timeline(mapChatSnapshot('chat', { structured_messages: [host] }, false))
    expect(html).toContain(locale === 'zh-CN' ? 'Git 提交' : 'Git commit')
    expect(html).toContain('<code>abc123456def</code>')
    expect(html).not.toContain('Review approved.')
    expect(html).not.toContain('data-decision')
  })

  it('keeps the active review on its own answer when an unrelated publication arrived later', () => {
    const other = row('other', 'assistant', [{
      id: 'later', type: 'pending_action_summary', pending_action: { id: 'another-action', state: 'applied' },
      text: 'Separate receipt',
    }])
    const restored = mapChatSnapshot('chat', { structured_messages: [assistant, other], pending_actions: [pending] }, true)
    expect(restored[0].requireUserInput).toBe(true)
    expect(restored[1].requireUserInput).toBeFalsy()
    expect(restored[1].pendingAction).toBeUndefined()
    expect(timeline(restored).match(/Synthetic preview/g)).toHaveLength(1)
  })

  it('does not turn a partial or expired multi-action group into a single approval', () => {
    for (const expires_at of ['2000-01-01T00:00:00Z', null]) {
      const missing = { ...pending, id: 'unseen', expires_at }
      const [restored] = mapChatSnapshot('chat', {
        structured_messages: [assistant], pending_actions: [pending, missing],
      }, true)
      expect(restored.pendingAction).toBeUndefined()
      expect(restored.requireUserInput).toBeFalsy()
      expect(timeline([restored])).not.toContain('Synthetic preview')
    }
  })

  it('renders only real UI decisions, including one answer for a legacy batch', () => {
    for (const action of ['confirm', 'cancel', 'edit_before_commit', 'request_changes'] as const) {
      const blocks = [{ ...decision, action }]
      const html = timeline([{ id: 'decision', role: 'system', content: raw, blocks }])
      expect(html).toContain(labels[action])
      expect(html).toContain('data-decision="' + action + '"')
      expect(html).not.toContain(raw)
      expect(html).not.toContain('approval-receipt')
      expect(timeline([{ id: 'assistant', role: 'agent', content: raw, blocks }])).not.toContain('data-decision')
    }
    const batch = { ...answer, blocks: [decision, { ...decision, id: 'second', pending_action_id: 'second' }] }
    const grouped = timeline(mapChatSnapshot('chat', { structured_messages: [batch] }, false))
    expect(grouped).toContain(labels.many)
    expect(grouped.match(/data-decision=/g)).toHaveLength(1)
    expect(timeline(mapChatSnapshot('chat', { structured_messages: [receipt] }, false))).not.toContain('data-decision')
  })

  it.each(['POST_APPROVAL_PAUSED', 'POST_APPROVAL_FAILED'])('shows %s after the receipt without exposing run details', failure_code => {
    const run = { id: 'post', status: 'failed', triggering_action_id: pending.id, failure_code, failure_message: raw } as AgentRunSummary
    const mapped = mapChatSnapshot('chat', {
      structured_messages: [assistant, answer, receipt, followup], agent_runs: [run],
    }, false)
    expect(mapped.map(message => message.id)).toEqual(['reply', 'decision', 'receipt', 'run-post', 'follow'])
    const html = timeline(mapped)
    expect(html).toContain('Publication receipt')
    expect(html).toContain(failure_code.endsWith('PAUSED') ? labels.paused : labels.failed)
    expect(html).not.toContain(failure_code)
    expect(html).not.toContain(raw)
  })
})
