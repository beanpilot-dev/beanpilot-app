import { describe, expect, it } from 'vitest'
import type { AgentRunSummary, PendingActionSummary, StructuredConversationMessage } from '../src/api/contracts/chat'
import { attachRunsToMessages, mapStructuredMessages } from '../src/hooks/chat-utils'

const run: AgentRunSummary = {
  id: 'run-2', workflow_id: 'flow-2', conversation_id: 'conv',
  client_request_id: 'client-2', request_id: 'req-2', status: 'running', phase: 'dispatch',
  triggering_message_id: 'trigger', triggering_action_id: null, final_assistant_message_id: null,
  context_manifest: {}, failure_code: null, failure_message: null, failure_metadata: {},
  started_at: null, ended_at: null, created_at: '', updated_at: '',
}
const action: PendingActionSummary = { id: 'a', workflow_id: 'flow-2', state: 'active' }
const messages: StructuredConversationMessage[] = [
  { id: 'old', sequence: 1, conversation_id: 'conv', role: 'assistant', content: 'Previous', blocks: [], source: 'agent', created_at: '', updated_at: '' },
  { id: 'trigger', sequence: 2, conversation_id: 'conv', role: 'user', content: 'Next', blocks: [], source: 'user', created_at: '', updated_at: '' },
]

describe('approval recovery before final history', () => {
  it('links only the running workflow to a temporary review without modifying the old assistant', () => {
    const other = { ...action, id: 'other', workflow_id: 'flow-1' }
    const mapped = mapStructuredMessages('conv', messages, true, [run], [other, action])
    expect(mapped).toHaveLength(3)
    expect(mapped[0].pendingAction).toBeUndefined()
    expect(mapped[0].trace).toBeUndefined()
    expect(mapped[2]).toMatchObject({
      content: '', pendingActions: [action], clientRequestId: 'client-2',
      requireUserInput: true, isStreaming: false, processing: { state: 'waiting_for_review' },
    })
  })

  it('shows progress only when there is no live action for the active workflow', () => {
    const mapped = mapStructuredMessages('conv', messages, true, [run], [
      { ...action, state: 'expired' }, { ...action, id: 'another', workflow_id: 'flow-1' },
    ])
    expect(mapped[2].pendingAction).toBeUndefined()
    expect(mapped[2].isStreaming).toBe(true)
  })

  it('replaces the temporary review with one durable, empty-text approval', () => {
    const mapped = mapStructuredMessages('conv', [...messages, {
      ...messages[0], id: 'final', sequence: 3, content: '',
      blocks: [{ id: 'block', type: 'pending_action_summary', pending_action: action }],
    }], true, [{ ...run, status: 'succeeded', final_assistant_message_id: 'final' }], [action])
    expect(mapped).toHaveLength(3)
    expect(mapped[2]).toMatchObject({ id: 'final', pendingActions: [action], requireUserInput: true })
  })
})

it('links an optimistic answer only to its own request while the history read is pending', () => {
  const current = { ...run, status: 'succeeded' as const, final_assistant_message_id: 'final' }
  const old = { ...current, id: 'run-1', client_request_id: 'client-1', final_assistant_message_id: 'old' }
  const optimistic = { id: 'local', role: 'agent' as const, content: 'answer', clientRequestId: 'client-2' }
  expect(attachRunsToMessages([optimistic], [current, old])[0].trace).toBe(current)
  expect(attachRunsToMessages([optimistic], [old])[0].trace).toBeUndefined()
})
