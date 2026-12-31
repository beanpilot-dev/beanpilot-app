import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatPreflightError, streamChat } from '../src/api/chat'
import { ModelError } from '../src/api/models'
import type { AgentRunSummary, ChatChunk, PendingActionResolutionResponse } from '../src/api/contracts/chat'
import { confirmPendingAction, discardPendingAction } from '../src/api/pending-actions'
import { useChat } from '../src/hooks/useChat'
import { clearPendingRequest, loadMessages, saveMessages } from '../src/hooks/useChatCache'

const hydrateFromServer = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock(import('../src/api/chat'), async original => ({ ...await original(), streamChat: vi.fn() }))
vi.mock('../src/api/pending-actions', () => ({
  confirmPendingAction: vi.fn(),
  discardPendingAction: vi.fn(),
}))
vi.mock('../src/hooks/useChatHydration', () => ({
  useChatHydration: () => ({ hydrateFromServer, invalidateHydration: vi.fn(), publications: [],
    observePublications: vi.fn(), trackUnconfirmed: vi.fn() }),
}))
vi.mock('../src/hooks/useChatCache', () => ({
  loadMessages: vi.fn(),
  saveMessages: vi.fn(),
  createStreamCache: () => saveMessages,
  savePendingRequest: vi.fn(),
  clearPendingRequest: vi.fn(),
}))

// Capture the callbacks for a single render. Transport, cache and hydration are
// the external effects under test; React state transitions are tested separately.
function chatSession(canSend = true, options: Parameters<typeof useChat>[1] = {}) {
  let chat!: ReturnType<typeof useChat>
  function Session() {
    chat = useChat('conversation', { canSend, ...options })
    return null
  }
  renderToStaticMarkup(<Session />)
  return chat
}

const receipt = {
  status: 'confirmed',
  messages: [{ role: 'assistant', content: 'Complete' }],
  continuation: { continue_after_approval: true, next_intent_summary: '  Next step  ' },
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(streamChat).mockImplementation(() => new AbortController())
  vi.mocked(loadMessages).mockReturnValue([{
    role: 'agent', id: 'preview', content: 'Review', requireUserInput: true,
    pendingAction: { id: 'action', state: 'active' },
  }])
})

describe('chat session callbacks', () => {
  const guideClient = { csrf: 'csrf', binding: 'e'.repeat(64), choice: { id: 'selection', revision: 'shown' } }
  const guide = { action: 'add', created: true, deleted: false, after: 'Hidden review text' }
  const suggestion: ChatChunk = { type: 'guide_review', content: '', require_user_input: false, is_task_complete: true,
    review_id: 'pending', guide, diff: 'Hidden review diff' }

  it('only offers the guide suggestion after DONE and keeps it out of the conversation cache', () => {
    vi.mocked(loadMessages).mockReturnValue([])
    const onGuideReview = vi.fn()
    chatSession(true, { onGuideReview, guideClient }).sendMessage('remember')
    const [request] = vi.mocked(streamChat).mock.calls
    request[4](suggestion)
    expect(onGuideReview).not.toHaveBeenCalled()
    request[6]()
    expect(onGuideReview).toHaveBeenCalledExactlyOnceWith('conversation', {
      status: 'pending', review_id: 'pending', guide, diff: 'Hidden review diff' }, request[3])
    expect(JSON.stringify(vi.mocked(saveMessages).mock.calls)).not.toContain('Hidden review')
  })

  it.each(['legacy', 'unnegotiated', 'duplicate', 'malformed', 'fatal', 'interrupted', 'mixed', 'attachment', 'abort', 'failed', 'waiting_for_review'])(
    'rejects a %s suggestion and keeps it out of history', reason => {
      vi.mocked(loadMessages).mockReturnValue([])
      const onGuideReview = vi.fn()
      const controller = new AbortController()
      vi.mocked(streamChat).mockReturnValueOnce(controller)
      chatSession(true, { onGuideReview, guideClient: reason === 'unnegotiated' ? undefined : guideClient })
        .sendMessage('remember', reason === 'attachment' ? ['upload'] : [])
      const [request] = vi.mocked(streamChat).mock.calls
      request[4]({ ...suggestion, type: reason === 'legacy' ? 'guide_updated' : 'guide_review',
        diff: reason === 'malformed' ? undefined : suggestion.diff })
      if (reason === 'duplicate') request[4](suggestion)
      if (reason === 'fatal') request[5]({ ...suggestion, type: 'fatal' })
      if (reason === 'interrupted') request[7](new Error(), true)
      if (reason === 'mixed') request[4]({ type: 'approval_required', content: '', require_user_input: true, is_task_complete: true })
      if (reason === 'failed' || reason === 'waiting_for_review') {
        request[4]({ type: 'processing_state', state: reason, content: '', require_user_input: false, is_task_complete: true })
      }
      if (reason === 'abort') controller.abort()
      request[6]()
      expect(onGuideReview).not.toHaveBeenCalled()
      expect(JSON.stringify(vi.mocked(saveMessages).mock.calls)).not.toContain('Hidden review')
    })

  it.each(['model_guide_conflict', 'MODEL_GUIDE_CONFLICT'])('restores a rejected draft on SSE %s', (code) => {
    vi.mocked(loadMessages).mockReturnValue([])
    const onGuideConflict = vi.fn()
    const onRejected = vi.fn()
    chatSession(true, { onGuideConflict, onRejected }).sendMessage('remember')
    const [request] = vi.mocked(streamChat).mock.calls
    request[5]({ type: 'error', content: '', require_user_input: false, is_task_complete: true, code })
    request[6]()
    expect(onGuideConflict).toHaveBeenCalledOnce()
    expect(onRejected).toHaveBeenCalledOnce()
  })

  it.each(['model_guide_conflict', 'model_conflict'])('requests refreshed bindings on HTTP %s, without replay', (code) => {
    vi.mocked(loadMessages).mockReturnValue([])
    const onGuideConflict = vi.fn()
    const onRejected = vi.fn()
    const guideClient = { csrf: 'csrf', binding: 'e'.repeat(64), choice: { id: 'selection', revision: 'initial' } }
    chatSession(true, { onGuideConflict, onRejected, guideClient }).sendMessage('remember')
    const [request] = vi.mocked(streamChat).mock.calls
    const error = new ModelError(code)
    request[7](error, false)
    expect(onGuideConflict).toHaveBeenCalledOnce()
    expect(onRejected).toHaveBeenCalledExactlyOnceWith(error.message)
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('restores a preflight refusal without blocking the current model or resending', () => {
    vi.mocked(loadMessages).mockReturnValue([])
    const onGuideConflict = vi.fn()
    const onModelError = vi.fn()
    const onRejected = vi.fn()
    chatSession(true, { onGuideConflict, onModelError, onRejected, guideClient, modelChoice: guideClient.choice })
      .sendMessage('remember')
    const [request] = vi.mocked(streamChat).mock.calls
    const error = new ChatPreflightError('REPO_UNREACHABLE')
    request[7](error, false)
    expect(onRejected).toHaveBeenCalledExactlyOnceWith(error.message)
    expect(onGuideConflict).not.toHaveBeenCalled()
    expect(onModelError).not.toHaveBeenCalled()
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('allows explicit approval without sending a follow-up when only history is available', async () => {
    vi.mocked(confirmPendingAction).mockResolvedValue(receipt)
    const session = chatSession(false)
    session.sendMessage('test')
    session.commit()
    await vi.waitFor(() => expect(saveMessages).toHaveBeenCalledOnce())
    expect(confirmPendingAction).toHaveBeenCalledOnce()
    expect(streamChat).not.toHaveBeenCalled()
  })

  it('ignores snapshots, failures and completions from a superseded stream', () => {
    vi.mocked(loadMessages).mockReturnValue([])
    const chat = chatSession()
    chat.sendMessage('first')
    chat.sendMessage('next')
    // Superseding the previous request flushes its optimistic snapshot.
    expect(saveMessages).toHaveBeenCalledOnce()
    vi.mocked(saveMessages).mockClear()
    const [old, current] = vi.mocked(streamChat).mock.calls
    const snapshot: ChatChunk = {
      type: 'history_snapshot', messages: [{ role: 'assistant', content: 'Ready' }],
      content: '', require_user_input: false, is_task_complete: true,
    }
    old[4](snapshot)
    old[7](new Error('expired stream'))
    old[6]()
    expect(saveMessages).not.toHaveBeenCalled()
    expect(clearPendingRequest).not.toHaveBeenCalled()
    expect(hydrateFromServer).not.toHaveBeenCalled()

    current[4](snapshot)
    expect(saveMessages).toHaveBeenCalledWith('conversation', [
      expect.objectContaining({ role: 'agent', content: 'Ready' }),
    ])
    current[6]()
    expect(hydrateFromServer).toHaveBeenCalledExactlyOnceWith('conversation', {
      requireClientRequestId: current[3], pollUntilMessageCount: 4,
    })
  })

  it('accepts a legacy confirmation snapshot without impersonating the user', async () => {
    vi.mocked(confirmPendingAction).mockResolvedValue(receipt)
    chatSession().commit()
    await vi.waitFor(() => expect(saveMessages).toHaveBeenCalledOnce())
    expect(streamChat).not.toHaveBeenCalled()
    expect(hydrateFromServer).not.toHaveBeenCalled()
  })

  it('follows a server-owned run through history even when sending chat is unavailable', async () => {
    vi.mocked(confirmPendingAction).mockResolvedValue({
      ...receipt, agent_runs: [{ id: 'follow-up', triggering_action_id: 'action', status: 'queued' } as AgentRunSummary],
    })
    chatSession(false).commit()
    await vi.waitFor(() => expect(hydrateFromServer).toHaveBeenCalledExactlyOnceWith('conversation', { pollUntilMessageCount: 0 }))
    expect(saveMessages).toHaveBeenCalledBefore(hydrateFromServer)
    expect(streamChat).not.toHaveBeenCalled()
  })

  it('never continues on discard, even if the response has a continuation hint', async () => {
    vi.mocked(discardPendingAction).mockResolvedValue({ ...receipt, status: 'discarded' })
    chatSession().editBeforeCommit()
    await vi.waitFor(() => expect(saveMessages).toHaveBeenCalledOnce())
    expect(streamChat).not.toHaveBeenCalled()
  })
})
