import { describe, expect, it } from 'vitest'
import type { AgentRunSummary, ChatChunk } from '../src/api/contracts/chat'
import type { Message } from '../src/hooks/chat-state'
import { chatStreamUpdate } from '../src/hooks/chat-stream-updates'
import { mapChatSnapshot, mergeWithOptimisticMessages } from '../src/hooks/chat-utils'

const pending: Message[] = [
  { id: 'user', role: 'user', content: 'Please review', clientRequestId: 'current' },
  { id: 'answer', role: 'agent', content: '', isStreaming: true, clientRequestId: 'current' },
]

function update(partial: Partial<ChatChunk>) {
  return chatStreamUpdate({
    content: '', require_user_input: false, is_task_complete: false, ...partial,
  }, 'answer', 'current')
}

describe('streamed timeline updates', () => {
  it('applies batched deltas in order and retains prose on grouped approvals', () => {
    const first = update({ content: 'Hello' })!
    const second = update({ content: ' world' })!
    expect(first.stopStreaming).toBe(false)
    const messages = second.updateMessages(first.updateMessages(pending))
    const actions = [{ id: 'first' }, { id: 'second' }]
    const approval = update({
      type: 'approval_required', content: 'Review', pending_actions: [
        { id: 'older', state: 'discarded' }, ...actions,
      ],
    })!
    const staged = approval.updateMessages(messages)
    expect(staged[1].pendingAction).toBeUndefined()
    expect(staged[1].requireUserInput).toBe(false)
    expect(approval.stopStreaming).toBe(false)
    const result = update({
      type: 'run_status', run: { id: 'run', status: 'succeeded', client_request_id: 'current' } as AgentRunSummary,
      pending_actions: actions,
    })!.updateMessages(staged)
    expect(result[0]).toBe(pending[0])
    expect(result[1]).toMatchObject({
      content: 'Hello world', pendingAction: actions[0], pendingActions: actions,
      requireUserInput: true, isStreaming: false, processing: { state: 'waiting_for_review' },
    })
    expect(pending[1].content).toBe('')
  })

  it('replaces partial content with a complete answer and ignores invalid metadata', () => {
    const partial = update({ content: 'He' })!.updateMessages(pending)
    const complete = update({ content: 'Hello', is_task_complete: true })!
    expect(complete.updateMessages(partial)[1]).toMatchObject({ content: 'Hello', isStreaming: false })
    expect(complete.stopStreaming).toBe(true)
    expect(update({ type: 'activity' })).toBeNull()
    expect(update({ type: 'processing_state', state: 'unknown' })).toBeNull()
  })

  it('merges repeated activities before the processing state becomes terminal', () => {
    const activity = update({ type: 'activity', run_id: 'run', event_id: 'event', sequence: 1 })!
    const messages = activity.updateMessages(activity.updateMessages(pending))
    expect(messages[1].trace?.activities).toHaveLength(1)
    const review = update({ type: 'processing_state', processing_state: 'waiting_for_review' })!
    expect(review.stopStreaming).toBe(false)
    expect(review.updateMessages(messages)[1]).toMatchObject({ requireUserInput: false, isStreaming: true })
  })

  it('requires an exact terminal group and ignores other workflows on the same ledger', () => {
    const first = { id: 'one', workflow_id: 'a', payload_digest: 'one-v1' }
    const second = { id: 'two', workflow_id: 'a', payload_digest: 'two-v1' }
    const unrelated = { id: 'third', workflow_id: 'b' }
    const run = { id: 'run', workflow_id: 'a', status: 'succeeded', client_request_id: 'current' } as AgentRunSummary
    const staged = update({ type: 'approval_required', pending_actions: [first, second] })!.updateMessages(pending)
    for (const pending_actions of [undefined, [], [first], [first, unrelated], [first, second, { ...second, id: 'extra' }],
      [first, { ...second, payload_digest: 'changed' }]]) {
      const current = update({ type: 'run_status', run, pending_actions })!.updateMessages(staged)
      expect(current[1].pendingAction).toBeUndefined()
      expect(current[1].requireUserInput).toBeFalsy()
    }
    const ready = update({ type: 'run_status', run, pending_actions: [unrelated, second, first] })!.updateMessages(staged)
    expect(ready[1].pendingActions).toEqual([first, second])
    expect(ready[1].requireUserInput).toBe(true)
  })

  it('only stops a multi-run stream when the current run ends or all runs are terminal', () => {
    const active = { id: 'run', status: 'running', client_request_id: 'current' } as AgentRunSummary
    const older = { ...active, id: 'old', status: 'failed', client_request_id: 'older' }
    const working = update({ type: 'run_status', agent_runs: [older, active] })!
    expect(working.stopStreaming).toBe(false)
    expect(working.updateMessages(pending)[1].trace).toBe(active)
    expect(update({ type: 'run_status', agent_runs: [older] })!.stopStreaming).toBe(true)
    const ended = { ...active, status: 'succeeded' }
    expect(update({ type: 'run_status', agent_runs: [ended, { ...older, status: 'running' }] })!.stopStreaming).toBe(true)
  })

  it('preserves optimistic messages until a structured answer supersedes them', () => {
    const waiting = mapChatSnapshot('conv', { messages: [] }, false)
    expect(mergeWithOptimisticMessages(waiting, pending, 'current')).toEqual(pending)
    const mapped = mapChatSnapshot('conv', {
      messages: [{ role: 'assistant', content: 'stale' }],
      structured_messages: [{
        id: 'durable', conversation_id: 'conv', sequence: 2, role: 'assistant', source: 'agent',
        blocks: [{ type: 'markdown', id: 'body', text: 'Done' }], content: null, created_at: '', updated_at: '',
      }],
    }, false)
    expect(mergeWithOptimisticMessages(mapped, pending, 'current')).toMatchObject([
      { id: 'durable', content: 'Done' },
    ])
  })
})
