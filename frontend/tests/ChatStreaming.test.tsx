import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatPreflightError, streamChat } from '../src/api/chat'
import { ModelError } from '../src/api/models'
import { getConversationHistory } from '../src/api/conversations'
import { getChatApproval } from '../src/api/approvals'
import { ApiResponseError } from '../src/api/http'
import { confirmPendingAction, confirmWorkflowPendingActions, discardPendingAction, requestPendingActionChanges } from '../src/api/pending-actions'
import type { AgentRunSummary, ChatChunk, ConversationHistory, PendingActionResolutionResponse, PendingActionSummary, PublicationState } from '../src/api/contracts/chat'
import { ApprovalActivity, createApprovalActivity } from '../src/hooks/useApprovalActivity'
import { reviewTargetFromHash } from '../src/app-navigation'
import { useChat } from '../src/hooks/useChat'
import { createChatDrafts, revisionDraft, useChatDrafts, type ChatDrafts } from '../src/hooks/useChatDrafts'
import { cachedRecovery, clearPendingRequest, createStreamCache, loadMessages, loadPendingRequestId, saveMessages, savePendingRequest } from '../src/hooks/useChatCache'

vi.mock('../src/api/conversations', () => ({ getConversationHistory: vi.fn(() => new Promise(() => {})) }))
vi.mock('../src/api/approvals', () => ({ getChatApproval: vi.fn() }))
vi.mock('../src/api/pending-actions', () => ({
  confirmPendingAction: vi.fn(), confirmWorkflowPendingActions: vi.fn(), discardPendingAction: vi.fn(), requestPendingActionChanges: vi.fn(),
}))
vi.mock(import('../src/api/chat'), async original => ({
  ...await original(), streamChat: vi.fn(() => new AbortController()),
}))
vi.mock('../src/api/cache-warmup', () => ({ triggerCacheWarmup: vi.fn() }))

const delta = (content: string): ChatChunk => ({
  content, is_task_complete: false, require_user_input: false,
})

const finalReview = (id: string, actions: PendingActionSummary[]): ChatChunk => ({
  ...delta(''), type: 'run_status', pending_actions: actions,
  run: { id: 'run', workflow_id: actions[0]?.workflow_id, status: 'succeeded', client_request_id: id } as AgentRunSummary,
})

const history = (id: string, content = 'saved'): ConversationHistory => ({
  conversation: { id, name: '', created_at: '', tag: null, account_whitelist: null },
  messages: [{ role: 'assistant', content }],
  last_client_request_id: null,
  requires_user_input: false,
  updated_at: null,
})

async function openReview() {
  const action = { id: 'action', state: 'active', display_summary: { diff: 'private preview' } }
  vi.mocked(getConversationHistory).mockResolvedValueOnce({
    ...history('a', 'Review'), pending_actions: [action], active_pending_action: action, requires_user_input: true,
  })
  await act(async () => root.render(<Session id="a" />))
}

function twoWorkflows(active = ['A', 'B']): ConversationHistory {
  const all = ['A', 'B'].map((workflow_id, index) => ({
    id: 'action-' + workflow_id, workflow_id, payload_digest: 'digest-' + workflow_id,
    state: 'active', expires_at: new Date(Date.now() + (index + 1) * 1000).toISOString(),
    display_summary: { summary: 'Preview ' + workflow_id },
  }))
  const pending_actions = all.filter(item => active.includes(item.workflow_id))
  return {
    ...history('a'), pending_actions, active_pending_action: pending_actions[0] ?? null,
    requires_user_input: pending_actions.length > 0,
    structured_messages: all.map((action, index) => ({
      role: 'assistant', id: 'message-' + action.workflow_id, conversation_id: 'a', sequence: index + 1,
      source: 'agent', created_at: '', updated_at: '', content: 'Prose ' + action.workflow_id,
      blocks: [{ id: 'preview-' + action.workflow_id, type: 'pending_action_summary', pending_action: action }],
    })),
  }
}

let root: Root
let session: ReturnType<typeof useChat>
let renders: number
const storage = new Map<string, string>()
const setItem = vi.fn((key: string, value: string) => { storage.set(key, value) })

// No elements are rendered. An event target lets React mount the hook, run
// effects, switch props and unmount without adding a DOM emulator dependency.
function Session({ id, hash = '', visible = true, drafts, model }: {
  id: string | null; hash?: string; visible?: boolean; drafts?: ChatDrafts; model?: string
}) {
  session = useChat(id, { reviewTarget: reviewTargetFromHash(hash), visible, drafts,
    modelChoice: model ? { id: model, revision: 'one' } : undefined })
  renders++
  return null
}

function open(id: string | null) {
  act(() => root.render(<Session id={id} />))
}

function send() {
  act(() => session.sendMessage('question'))
  return vi.mocked(streamChat).mock.calls.at(-1)!
}

beforeEach(() => {
  storage.clear()
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key), setItem, removeItem: (key: string) => storage.delete(key) })
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }))
  vi.stubGlobal('window', Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} }))
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 16))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  Object.assign(window, { setTimeout, clearTimeout })
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument: document })
  root = createRoot(container as unknown as Element)
  renders = 0
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('workspace draft lifetime', () => {
  it('survives page renders, drops drafts across binding, user and session changes, and never persists them', () => {
    let active!: ChatDrafts
    function Workspace({ user, binding }: { user: string; binding: string | null }) {
      active = useChatDrafts(user, binding)
      return null
    }
    const visit = (user: string, binding: string | null) =>
      act(() => root.render(<Workspace user={user} binding={binding} />))
    visit('u', 'first')
    active.update(null, { text: 'unsent' })
    const old = active
    visit('u', 'first')
    expect(active.read(null).text).toBe('unsent')
    visit('u', 'second')
    old.update(null, { pendingFiles: [{ name: 'first.txt', path: '/generated/first' }] })
    expect(active.read(null)).toMatchObject({ text: '', pendingFiles: [] })
    visit('u', 'first')
    expect(active.read(null)).toMatchObject({ text: '', pendingFiles: [] })
    active.update('a', { text: 'unsent' })
    visit('other', 'first')
    expect(active.read('a').text).toBe('')
    active.update('a', { text: 'unsent' })
    act(() => root.render(null))
    visit('other', 'first')
    expect(active.read('a').text).toBe('')
    expect(setItem).not.toHaveBeenCalled()
  })
})

describe('streaming cache', () => {
  const prior = { id: 'old', role: 'user' as const, content: 'history'.repeat(500) }
  const reply = { id: 'reply', role: 'agent' as const, clientRequestId: 'request', content: 'first', isStreaming: true }

  function start(id = 'request') {
    savePendingRequest('a', id)
    setItem.mockClear()
    return createStreamCache(id)
  }

  it('only serializes the changed reply after the first snapshot and re-anchors on earlier changes', () => {
    const save = start()
    save('a', [prior, reply])
    save('a', [prior, { ...reply, content: 'second' }])
    expect(setItem.mock.calls.map(([, data]) => data.includes(prior.content))).toEqual([true, false, false])
    expect(loadMessages('a')).toEqual([{ ...prior, isStreaming: false }, { ...reply, content: 'second', isStreaming: false }])
    expect(cachedRecovery('a')).toMatchObject({ requireClientRequestId: 'request', pollUntilMessageCount: 2 })
    save('a', [{ ...prior, content: 'corrected' }, { ...reply, content: 'third' }])
    expect(loadMessages('a').map(m => m.content)).toEqual(['corrected', 'third'])
    savePendingRequest('b', 'request')
    save('b', [prior, reply])
    expect(loadMessages('b')[1].content).toBe('first')
  })

  it('does not attach late writes to a newer snapshot even for the same reply ID', () => {
    const old = start()
    old('a', [prior, reply])
    const next = start()
    next('a', [prior, { ...reply, content: 'newer' }])
    next('a', [prior, { ...reply, content: 'finished', isStreaming: false }])
    old('a', [prior, { ...reply, content: 'stale' }])
    old('a', [{ ...prior, content: 'stale history' }, reply])
    clearPendingRequest('a', 'request')
    expect(loadMessages('a')[1].content).toBe('finished')
    expect(cachedRecovery('a').requireClientRequestId).toBeUndefined()
    expect(storage.size).toBe(3)
    saveMessages('a', [prior, { ...reply, content: 'settled', isStreaming: false }])
    old('a', [prior, { ...reply, content: 'late' }])
    expect(loadMessages('a')[1].content).toBe('settled')
    expect(storage.size).toBe(1)
    expect(cachedRecovery('a').requireClientRequestId).toBeUndefined()
  })

  it.each(['delayed', 'rejected'])('blocks a stale %s first save even after a newer turn settles', (mode) => {
    const old = start()
    if (mode === 'rejected') {
      setItem.mockImplementationOnce(() => { throw new DOMException('full', 'QuotaExceededError') })
      old('a', [prior, reply])
    }
    const next = start('new')
    const latest = { ...reply, content: 'fresh', clientRequestId: 'new' }
    next('a', [prior, latest])
    old('a', [prior, { ...reply, content: 'stale' }])
    expect(loadMessages('a')[1].content).toBe('fresh')
    next('a', [prior, { ...latest, content: 'finished', isStreaming: false }])
    clearPendingRequest('a', 'new')
    old('a', [prior, { ...reply, content: 'late', isStreaming: false }])
    old('a', [{ ...prior, content: 'changed prefix' }])
    expect(loadMessages('a').map(m => m.content)).toEqual([prior.content, 'finished'])
    expect(cachedRecovery('a').requireClientRequestId).toBeUndefined()
  })

  it('can compact a terminal snapshot under quota pressure and preserves a rejected replacement', () => {
    const normal = setItem.getMockImplementation()!
    setItem.mockImplementation((key, value) => {
      const current = Array.from(storage).reduce((n, [k, item]) => n + (k === key ? 0 : item.length), 0)
      if (current + value.length > 1150) throw new DOMException('full', 'QuotaExceededError')
      storage.set(key, value)
    })
    try {
      const save = start()
      const prefix = { ...prior, content: 'a'.repeat(500) }
      save('a', [prefix, reply])
      save('a', [prefix, { ...reply, content: 'b'.repeat(250) }])
      saveMessages('a', [prior, reply], 'request')
      expect(loadMessages('a')[1].content).toHaveLength(250)
      saveMessages('a', [prefix, { ...reply, content: 'c'.repeat(255), isStreaming: false }], 'request')
      clearPendingRequest('a', 'request')
      expect(loadMessages('a')[1].content).toHaveLength(255)
      expect(cachedRecovery('a').requireClientRequestId).toBeUndefined()
      expect(storage.size).toBe(1)
    } finally {
      setItem.mockImplementation(normal)
    }
  })

  it('keeps the active writer when a different tab hydrates an older history', () => {
    const active = start()
    active('a', [prior, reply])
    saveMessages('a', [prior])
    saveMessages('a', [prior], 'previous')
    clearPendingRequest('a', 'previous')
    active('a', [prior, { ...reply, content: 'updated' }])
    expect(loadMessages('a').at(-1)?.content).toBe('updated')
    active('a', [prior, { ...reply, content: 'finished', isStreaming: false }])
    expect(loadMessages('a').at(-1)?.content).toBe('finished')
    saveMessages('a', [prior, { ...reply, content: 'authoritative', isStreaming: false }], 'request')
    expect(loadMessages('a').at(-1)?.content).toBe('authoritative')
  })

  it('retries rejected large snapshots at completion, not at every flush', () => {
    const save = start()
    setItem.mockImplementationOnce(() => { throw new DOMException('full', 'QuotaExceededError') })
    save('a', [prior, reply])
    save('a', [prior, { ...reply, content: 'second' }])
    expect(setItem).toHaveBeenCalledOnce()
    save('a', [prior, { ...reply, content: 'done', isStreaming: false }])
    expect(loadMessages('a')[1].content).toBe('done')
  })
})

describe('inline review selection', () => {
  let activity: ReturnType<typeof createApprovalActivity>
  beforeEach(() => { activity = createApprovalActivity() })
  const visit = async (hash = '', visible = true) => {
    await act(async () => root.render(<ApprovalActivity.Provider value={activity}>
      <Session id="a" hash={hash} visible={visible} />
    </ApprovalActivity.Provider>))
  }

  function expectInert(snapshot = session) {
    act(() => {
      snapshot.commit()
      snapshot.editBeforeCommit()
      snapshot.requestChanges('Only revise A')
    })
    expect(confirmPendingAction).not.toHaveBeenCalled()
    expect(discardPendingAction).not.toHaveBeenCalled()
    expect(requestPendingActionChanges).not.toHaveBeenCalled()
    expect(streamChat).not.toHaveBeenCalled()
  }

  it.each(['approve', 'discard', 'revise'])('binds %s to the earlier review selected from details', async decision => {
    vi.mocked(getConversationHistory).mockResolvedValueOnce(twoWorkflows())
    await visit('#review-A')
    expect(session.reviewIds).toEqual(['A', 'B'])
    expect(session.reviewId).toBe('A')
    expect(session.messages.every(row => row.requireUserInput)).toBe(true)
    const remaining = { ...twoWorkflows(['B']), status: 'confirmed' }
    if (decision === 'approve') {
      vi.mocked(confirmPendingAction).mockResolvedValueOnce(remaining)
      await act(async () => session.commit())
      expect(confirmPendingAction).toHaveBeenCalledExactlyOnceWith('a', 'action-A', expect.any(String))
    } else if (decision === 'discard') {
      vi.mocked(discardPendingAction).mockResolvedValueOnce({ ...remaining, status: 'discarded' })
      await act(async () => session.editBeforeCommit())
      expect(discardPendingAction).toHaveBeenCalledExactlyOnceWith('a', 'action-A', expect.any(String))
    } else {
      vi.mocked(requestPendingActionChanges).mockResolvedValueOnce({ ...remaining, status: 'superseded' })
      await act(async () => session.requestChanges('Only revise A'))
      expect(requestPendingActionChanges).toHaveBeenCalledExactlyOnceWith('a', 'action-A', 'Only revise A', expect.any(String))
      expect(streamChat).toHaveBeenCalledOnce()
    }
    expect(session.reviewId).toBeNull()
    expect(session.reviewIds).toEqual(['B'])
  })

  it.each(['', '#review-A'])('does not retarget any controls when A expires in %s', async hash => {
    vi.mocked(getConversationHistory).mockResolvedValueOnce(twoWorkflows())
    await visit(hash)
    const original = session
    if (!hash) expectInert()
    expect(session.reviewId).toBe(hash ? 'A' : null)
    await act(async () => { await vi.advanceTimersByTimeAsync(1001) })
    expect(session.reviewIds).toEqual(['B'])
    expect(session.reviewId).toBeNull()
    expectInert(original)
    expectInert()
    await visit('#review-B')
    expect(session.reviewId).toBe('B')
  })

  it.each(['#review-A', '#review-missing', '#review-', '#review-invalid%2Ftarget'])(
    'does not fall back to another workflow on a stale or malformed deep link %s', async hash => {
      vi.mocked(getConversationHistory).mockResolvedValueOnce(twoWorkflows(['B']))
      await visit(hash)
      expect(session.reviewIds).toEqual(['B'])
      expect(session.reviewId).toBeNull()
      expectInert()
    },
  )

  it('only a new explicit selection can move the action after a cross-tab replacement', async () => {
    vi.mocked(getConversationHistory).mockResolvedValueOnce(twoWorkflows(['A'])).mockResolvedValueOnce(twoWorkflows(['B']))
    await visit()
    const original = session
    expect(session.reviewId).toBe('A')
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(session.reviewId).toBeNull()
    expectInert(original)
    expectInert()
    await visit('#review-B')
    expect(session.reviewId).toBe('B')
    expectInert(original)
  })

  it('re-reads a previously hidden conversation after MCP replaces its reviewed version', async () => {
    vi.mocked(getConversationHistory).mockResolvedValueOnce(twoWorkflows(['A'])).mockResolvedValueOnce(twoWorkflows([]))
    await visit()
    expect(session.reviewId).toBe('A')
    const original = session
    await visit('', false)
    act(() => activity.begin({ source: 'mcp', id: 'B', origin: 'detail' })?.())
    expect(session.messages.some(message => message.pendingAction)).toBe(false)
    await visit('#review-A')
    expect(getConversationHistory).toHaveBeenCalledTimes(2)
    expect(session.reviewIds).toEqual([])
    expectInert(original)
    expectInert()
  })

  it.each([true, false])('reads a linked review created elsewhere once on returning to an idle chat (exists %s)', async present => {
    vi.mocked(getConversationHistory).mockResolvedValueOnce(history('a')).mockResolvedValueOnce(twoWorkflows(present ? ['A'] : []))
    await visit()
    await visit('', false)
    await visit('#review-A')
    expect(session.reviewId).toBe(present ? 'A' : null)
    await visit('#review-A')
    expect(getConversationHistory).toHaveBeenCalledTimes(2)
    expect(confirmPendingAction).not.toHaveBeenCalled()
  })

  it.each([-48, 48])('withdraws expired B while A is being applied using server time (clock offset %i h)', async offset => {
    const now = Date.now() + offset * 3_600_000
    const initial = twoWorkflows()
    initial.now = new Date(now).toISOString()
    for (const action of initial.pending_actions!) {
      action.expires_at = new Date(now + (action.workflow_id === 'A' ? 45_000 : 1000)).toISOString()
    }
    const decision = Promise.withResolvers<PendingActionResolutionResponse>()
    vi.mocked(getConversationHistory).mockResolvedValueOnce(initial)
    vi.mocked(confirmPendingAction).mockReturnValueOnce(decision.promise)
    await visit('#review-A')
    expect(session.reviewIds).toEqual(['A', 'B'])
    act(() => session.commit())
    expect(session.messages[1].pendingAction?.workflow_id).toBe('B')
    await act(async () => { await vi.advanceTimersByTimeAsync(1001) })
    expect(session.messages[0].processing?.state).toBe('applying_changes')
    expect(session.messages[1].requireUserInput).toBe(false)
    expect(session.messages[1].pendingAction).toBeUndefined()
    expect(JSON.stringify(session.messages[1])).not.toContain('Preview B')
    expect(getConversationHistory).toHaveBeenCalledOnce()
    await act(async () => decision.resolve({ ...history('a', 'receipt A'), status: 'confirmed' }))
    expect(session.messages.at(-1)?.content).toBe('receipt A')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('uses the authoritative streamed clock when authorizing and expiring a review', async () => {
    open('a')
    const stream = send()
    const clock = Date.now() - 3_600_000
    const now = new Date(clock).toISOString()
    const action = { id: 'a', workflow_id: 'workflow', state: 'active', expires_at: new Date(clock + 2000).toISOString() }
    act(() => {
      stream[4]({ ...delta('review'), now, type: 'approval_required', pending_action: action })
      stream[4]({ ...finalReview(stream[3], [action]), now })
    })
    expect(session.reviewId).toBe('workflow')
    await act(async () => { await vi.advanceTimersByTimeAsync(2001) })
    expect(session.reviewId).toBeNull()
    expect(session.messages.at(-1)?.pendingAction).toBeUndefined()
    expect(getConversationHistory).toHaveBeenCalledOnce()
  })

  it('withdraws a visible card immediately when a queued MCP operation settles', async () => {
    const fresh = Promise.withResolvers<ConversationHistory>()
    vi.mocked(getConversationHistory).mockResolvedValueOnce(twoWorkflows(['A'])).mockReturnValueOnce(fresh.promise)
    await visit()
    const original = session
    act(() => activity.notify({ source: 'mcp', id: 'B', origin: 'status' }))
    expect(session.hasPendingProposal).toBe(false)
    expectInert(original)
    await act(async () => fresh.resolve(twoWorkflows([])))
    expectInert()
  })
})

describe('streaming chat', () => {
  it('flushes concurrent chunks before final, approval and abort callbacks', () => {
    open('a')
    const first = send()
    expect(loadPendingRequestId('a')).toBe(first[3])
    expect(setItem).toHaveBeenCalledOnce()
    act(() => {
      first[4](delta('a'))
      first[4](delta('b'))
      first[4]({ ...delta(''), is_task_complete: true })
      expect(loadMessages('a').at(-1)?.content).toBe('ab')
      first[6]()
    })
    expect(setItem).toHaveBeenCalledTimes(2)
    const next = send()
    act(() => {
      next[4](delta('preview'))
      next[4]({ ...delta('fallback'), type: 'approval_required', pending_action: { id: 'action' } })
      next[4](finalReview(next[3], [{ id: 'action' }]))
      next[6]()
    })
    expect(session.messages.at(-1)).toMatchObject({ content: 'preview', requireUserInput: true })
    open('b')
    const aborted = send()
    act(() => {
      aborted[4](delta('partial'))
      vi.mocked(streamChat).mock.results.at(-1)!.value.abort()
    })
    expect(session.isStreaming).toBe(false)
    expect(loadMessages('b').at(-1)?.content).toBe('partial')
    expect(loadPendingRequestId('b')).toBe(aborted[3])
    expect(getConversationHistory).toHaveBeenLastCalledWith('b', 0, expect.any(AbortSignal))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('flushes on hide, pagehide, switch and unmount without overwriting the next conversation', () => {
    open(null)
    const current = send()
    act(() => {
      current[4]({ ...delta(''), type: 'conversation_created', conversation: history('a').conversation })
      current[4](delta('1'))
    })
    open('a')
    expect(loadPendingRequestId('a')).toBe(current[3])
    act(() => {
      Object.assign(document, { hidden: true })
      document.dispatchEvent(new Event('visibilitychange'))
      expect(loadMessages('a').at(-1)?.content).toBe('1')
      current[4](delta('2'))
      window.dispatchEvent(new Event('pagehide'))
      expect(loadMessages('a').at(-1)?.content).toBe('12')
      current[4](delta('3'))
    })
    open('b')
    expect(loadMessages('a').at(-1)?.content).toBe('123')
    expect(session.messages).toEqual([])
    const newer = send()
    act(() => {
      current[4](delta('stale'))
      current[6]()
      newer[4](delta('latest'))
      root.render(null)
    })
    expect(loadMessages('b').at(-1)?.content).toBe('latest')
    expect(vi.getTimerCount()).toBe(0)
    open('a')
    expect(session.messages.at(-1)).toMatchObject({ content: '123', isStreaming: false })
    expect(loadPendingRequestId('a')).toBe(current[3])
  })

  it('keeps a buffered completion across the newly created id effect', async () => {
    const result = Promise.withResolvers<ConversationHistory>()
    vi.mocked(getConversationHistory).mockReturnValueOnce(result.promise)
    open(null)
    const stream = send()
    act(() => {
      stream[4]({ ...delta(''), type: 'conversation_created', conversation: history('a').conversation })
      stream[6]()
    })
    open('a')
    await act(async () => result.resolve({ ...history('a', 'saved reply'), last_client_request_id: stream[3] }))
    expect(session.messages[0].content).toBe('saved reply')
    expect(loadPendingRequestId('a')).toBeNull()
    expect(getConversationHistory).toHaveBeenCalledOnce()
  })

  it('recovers a broken established stream from the server', async () => {
    open('a')
    const stream = send()
    vi.mocked(getConversationHistory).mockResolvedValueOnce({ ...history('a'), last_client_request_id: stream[3] })
    await act(async () => stream[7](new Error('offline'), true))
    expect(session.messages[0].content).toBe('saved')
    expect(loadPendingRequestId('a')).toBeNull()
    expect(session.isStreaming).toBe(false)
  })

  it('hydrates after switching and rejects late replies from the previous conversation', async () => {
    const old = Promise.withResolvers<ConversationHistory>()
    vi.mocked(getConversationHistory).mockReturnValueOnce(old.promise).mockResolvedValueOnce(history('b', 'second'))
    open('a')
    await act(async () => root.render(<Session id="b" />))
    expect(getConversationHistory).toHaveBeenLastCalledWith('b', 0, expect.any(AbortSignal))
    await act(async () => old.resolve(history('a', 'first')))
    expect(session.messages[0].content).toBe('second')
    expect(loadMessages('b')[0].content).toBe('second')
  })

  it('does not replace another tab’s live reply with a delayed history response', async () => {
    const delayed = Promise.withResolvers<ConversationHistory>()
    vi.mocked(getConversationHistory).mockReturnValueOnce(delayed.promise)
    open('a')
    savePendingRequest('a', 'other')
    const update = createStreamCache('other')
    const response = { id: 'm', role: 'agent' as const, clientRequestId: 'other', content: 'active', isStreaming: true }
    update('a', [response])
    await act(async () => delayed.resolve(history('a', 'older history')))
    expect(loadMessages('a').at(-1)?.content).toBe('active')
    update('a', [{ ...response, content: 'final', isStreaming: false }])
    expect(loadMessages('a').at(-1)?.content).toBe('final')
  })

  it('stops rediscovering a missing run after the recovery timeout and remount', async () => {
    savePendingRequest('a', 'missing')
    saveMessages('a', [{
      id: 'partial', role: 'agent', content: 'pending', isStreaming: true, clientRequestId: 'missing',
    }], 'missing')
    const saved = history('a')
    vi.mocked(getConversationHistory).mockResolvedValueOnce(saved).mockResolvedValueOnce(saved)
    await act(async () => root.render(<Session id="a" />))
    expect(loadPendingRequestId('a')).toBe('missing')
    expect(cachedRecovery('a').requireClientRequestId).toBe('missing')
    await act(async () => { vi.advanceTimersByTime(90_000) })
    expect(loadPendingRequestId('a')).toBeNull()
    expect(cachedRecovery('a').requireClientRequestId).toBeUndefined()
    act(() => root.render(null))
    vi.mocked(getConversationHistory).mockResolvedValueOnce(saved)
    await act(async () => root.render(<Session id="a" />))
    expect(session.messages[0].content).toBe('saved')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['other-tab', null])('recovers the accepted turn on conflict with request %s', async (acceptedId) => {
    open('a')
    const stream = send()
    const accepted = { id: 'run', conversation_id: 'a', client_request_id: acceptedId, status: 'running' } as AgentRunSummary
    vi.mocked(getConversationHistory).mockResolvedValueOnce({
      ...history('a', 'accepted answer'),
      agent_runs: [{ ...accepted, status: 'succeeded' }],
      last_client_request_id: acceptedId,
    })
    await act(async () => {
      stream[4]({ ...delta(''), type: 'run_status', run: accepted, agent_runs: [accepted] })
      expect(loadPendingRequestId('a')).toBe(acceptedId)
      stream[6]()
      stream[4](delta('stale'))
    })
    expect(loadPendingRequestId('a')).toBeNull()
    expect(session.messages.map((m) => m.content)).toEqual(['accepted answer'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refreshes newly created reviews and receipts on visibility changes across tabs', async () => {
    open('a')
    expect(session.hasPendingProposal).toBe(false)
    savePendingRequest('a', 'active')
    const action = { id: 'action', state: 'active' as const }
    vi.mocked(getConversationHistory).mockResolvedValueOnce({
      ...history('a'), pending_actions: [action], active_pending_action: action,
      requires_user_input: true, last_client_request_id: 'active',
    })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(session.hasPendingProposal).toBe(true)
    expect(loadPendingRequestId('a')).toBeNull()
    vi.mocked(getConversationHistory).mockResolvedValueOnce(history('a', 'resolved elsewhere'))
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(session.hasPendingProposal).toBe(false)
    expect(session.messages[0].content).toBe('resolved elsewhere')
    send()
    document.dispatchEvent(new Event('visibilitychange'))
    expect(getConversationHistory).toHaveBeenCalledTimes(3)
  })

  it('invalidates in-flight history on approval and ignores a late receipt after a switch', async () => {
    open('a')
    const stream = send()
    const previous = Promise.withResolvers<ConversationHistory>()
    const receipt = Promise.withResolvers<PendingActionResolutionResponse>()
    vi.mocked(getConversationHistory).mockReturnValueOnce(previous.promise)
    vi.mocked(confirmPendingAction).mockReturnValueOnce(receipt.promise)
    act(() => {
      stream[4]({ ...delta('Review'), type: 'approval_required', pending_action: { id: 'action' } })
      stream[4](finalReview(stream[3], [{ id: 'action' }]))
      stream[6]()
    })
    act(() => session.commit())
    await act(async () => previous.resolve(history('a', 'stale')))
    expect(session.messages.at(-1)?.content).toBe('Review')
    open('b')
    send()
    await act(async () => receipt.resolve({
      status: 'confirmed', messages: [{ role: 'assistant', content: 'receipt' }],
      agent_runs: [{ id: 'follow-up', triggering_action_id: 'action', status: 'queued' } as AgentRunSummary],
    }))
    expect(session.isStreaming).toBe(true)
    expect(session.messages[0].content).toBe('question')
    expect(streamChat).toHaveBeenCalledTimes(2)
  })

  it('retires an optimistic review resolved elsewhere before history can load', () => {
    open('a')
    const stream = send()
    const run = { id: 'run', client_request_id: stream[3], status: 'succeeded' } as AgentRunSummary
    act(() => stream[4]({ ...delta('review'), type: 'approval_required', pending_action: { id: 'action' } }))
    expect(session.hasPendingProposal).toBe(false)
    act(() => session.commit())
    expect(confirmPendingAction).not.toHaveBeenCalled()
    act(() => stream[4]({ ...delta(''), type: 'run_status', run, pending_actions: [] }))
    expect(session.hasPendingProposal).toBe(false)
    expect(session.messages.at(-1)?.processing).toBeUndefined()
    expect(loadMessages('a').at(-1)?.pendingAction).toBeUndefined()
  })

  it('keeps the approval receipt when the source stream finishes late', async () => {
    open('a')
    const stream = send()
    act(() => stream[4]({ ...delta('review'), type: 'approval_required', pending_action: { id: 'action' } }))
    expect(session.hasPendingProposal).toBe(false)
    act(() => stream[4](finalReview(stream[3], [{ id: 'action' }])))
    expect(session.hasPendingProposal).toBe(true)
    vi.mocked(confirmPendingAction).mockResolvedValueOnce({
      status: 'confirmed', last_client_request_id: stream[3],
      messages: [{ role: 'assistant', content: 'receipt' }],
    })
    await act(async () => session.commit())
    act(() => {
      stream[4](delta('late'))
      stream[6]()
    })
    expect(loadPendingRequestId('a')).toBeNull()
    expect(loadMessages('a')[0].content).toBe('receipt')
    expect(session.hasPendingProposal).toBe(false)
    expect(getConversationHistory).toHaveBeenCalledOnce()
  })

  it('polls an accepted server follow-up to completion without sending the approval as a new message', async () => {
    await openReview()
    const receipt = history('a', 'receipt')
    const run = { id: 'next', status: 'queued', conversation_id: 'a', triggering_action_id: 'action' } as AgentRunSummary
    vi.mocked(confirmPendingAction).mockResolvedValueOnce({ ...receipt, status: 'confirmed', agent_runs: [run] })
    vi.mocked(getConversationHistory)
      .mockResolvedValueOnce({ ...receipt, agent_runs: [{ ...run, status: 'running' }] })
      .mockResolvedValueOnce({
        ...receipt, messages: [...receipt.messages, { role: 'assistant', content: 'next answer' }],
        agent_runs: [{ ...run, status: 'succeeded' }],
      })
    await act(async () => session.commit())
    expect(session.isStreaming).toBe(true)
    expect(session.messages.at(-1)?.trace?.id).toBe('next')
    expect(session.hasPendingProposal).toBe(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(session.messages.map(message => message.content)).toEqual(['receipt', 'next answer'])
    expect(session.isStreaming).toBe(false)
    expect(streamChat).not.toHaveBeenCalled()
    expect(confirmPendingAction).toHaveBeenCalledOnce()
    expect(getConversationHistory).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('only restores review data and controls from authenticated history, never from a saved transcript', async () => {
    await openReview()
    expect(session.hasPendingProposal).toBe(true)
    expect(JSON.stringify([...storage.values()])).not.toContain('private preview')
    expect(loadMessages('a')[0]).toMatchObject({ content: 'Review', requireUserInput: false })
    open('b')
    open('a')
    expect(session.hasPendingProposal).toBe(false)
    act(() => session.commit())
    expect(confirmPendingAction).not.toHaveBeenCalled()
  })

  it('retires all members together on expiration while the history refresh is unavailable', async () => {
    open('a')
    const stream = send()
    const group = [1, 2].map(n => ({
      id: 'action' + n, workflow_id: 'group', state: 'active', expires_at: new Date(Date.now() + n * 1000).toISOString(),
    }))
    act(() => {
      stream[4]({ ...delta('full reply'), type: 'approval_required', pending_actions: group })
      stream[4](finalReview(stream[3], group))
      stream[6]()
    })
    expect(session.pendingProposalCount).toBe(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1010) })
    expect(session.hasPendingProposal).toBe(false)
    expect(session.messages.at(-1)?.content).toBe('full reply')
    expect(session.messages.at(-1)?.requireUserInput).toBe(false)
    act(() => session.commit())
    expect(confirmPendingAction).not.toHaveBeenCalled()
  })

  it.each([
    new ChatPreflightError('REPO_UNREACHABLE'), new ChatPreflightError('REPO_AUTH_FAILED'),
    new ChatPreflightError('LEDGER_UNAVAILABLE'), new ModelError('model_guide_conflict'),
  ])('removes just the refused turn from the timeline and storage after a slow $code', error => {
    const prior = [{ id: 'existing', role: 'agent' as const, content: 'saved', isStreaming: false }]
    saveMessages('a', prior)
    act(() => root.render(<Session id="a" model="builtin" />))
    const stream = send()
    act(() => vi.advanceTimersByTime(600))
    expect(session.messages).toHaveLength(3)
    expect(loadMessages('a').map(message => message.content)).toEqual(['saved', 'question'])
    act(() => stream[7](error, false))
    expect(session.messages).toEqual(prior)
    expect(loadMessages('a')).toEqual(prior)
    expect(loadPendingRequestId('a')).toBeNull()
    expect(session.isStreaming).toBe(false)
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('withdraws a late refusal after switching away and back, even with cached optimistic rows', () => {
    const drafts = createChatDrafts()
    const file = { name: 'test.txt', path: 'opaque' }
    const visit = (id: string) => act(() => root.render(<Session key={id} id={id} model="builtin" drafts={drafts} />))
    visit('a')
    drafts.update('a', { text: 'question', pendingFiles: [file] })
    const stream = send()
    expect(drafts.read('a').text).toBe('')
    visit('b')
    drafts.update('b', { text: 'independent' })
    visit('a')
    expect(session.messages.at(-1)?.content).toBe('question')
    act(() => stream[7](new ChatPreflightError('REPO_UNREACHABLE'), false))
    expect(drafts.read('a')).toMatchObject({ text: 'question', pendingFiles: [file] })
    expect(drafts.read('b').text).toBe('independent')
    expect(loadPendingRequestId('a')).toBeNull()
    expect(loadMessages('a')).toEqual([])
    expect(session.messages).toEqual([])
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('leaves a new turn and its pending marker alone when an earlier view receives a refusal', () => {
    const drafts = createChatDrafts()
    act(() => root.render(<Session key="first" id="a" model="builtin" drafts={drafts} />))
    drafts.update('a', { text: 'question' })
    const first = send()
    act(() => root.render(<Session key="second" id="a" model="builtin" drafts={drafts} />))
    drafts.update('a', { text: 'newer' })
    act(() => session.sendMessage('newer'))
    const second = vi.mocked(streamChat).mock.calls.at(-1)!
    act(() => first[7](new ModelError('model_guide_conflict'), false))
    expect(session.isStreaming).toBe(true)
    expect(loadPendingRequestId('a')).toBe(second[3])
    expect(drafts.read('a').text).toBe('')
    expect(session.messages.map(row => row.content)).toEqual(['newer', ''])
    act(() => second[7](new ChatPreflightError('LEDGER_UNAVAILABLE'), false))
    expect(drafts.read('a').text).toBe('newer')
  })

  it('parks a late first rejection for explicit recovery without filling a different composer', () => {
    const drafts = createChatDrafts()
    act(() => root.render(<Session key="new" id={null} model="builtin" drafts={drafts} />))
    drafts.update(null, { text: 'question' })
    const first = send()
    act(() => root.render(<Session key="saved" id="a" model="builtin" drafts={drafts} />))
    act(() => first[7](new ChatPreflightError('LEDGER_UNAVAILABLE'), false))
    expect(drafts.read(null).text).toBe('')
    expect(drafts.read('a').text).toBe('')
    expect(drafts.hasPreviousDraft()).toBe(true)
    drafts.restorePreviousDraft()
    expect(drafts.read(null).text).toBe('question')
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('keeps the reattachment hint after an accepted stream conflicts and history replaces the error', async () => {
    const drafts = createChatDrafts()
    act(() => root.render(<Session id="a" model="builtin" drafts={drafts} />))
    drafts.update('a', { text: 'question', pendingFiles: [{ name: 'test.txt', path: 'expired-path' }] })
    act(() => session.sendMessage('question', ['expired-path']))
    const request = vi.mocked(streamChat).mock.calls.at(-1)!
    vi.mocked(getConversationHistory).mockResolvedValueOnce({
      ...history('a', 'Recorded conflict'), last_client_request_id: request[3],
    })
    await act(async () => {
      request[5]({ ...delta(''), type: 'error', code: 'MODEL_GUIDE_CONFLICT' })
      request[4]({ ...delta(''), type: 'history_snapshot', messages: history('a', 'Recorded conflict').messages })
      request[6]()
    })
    expect(drafts.read('a')).toMatchObject({ text: 'question', pendingFiles: [], reattach: true })
    expect(session.messages.at(-1)?.content).toBe('Recorded conflict')
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('restores text without consumed uploads on a late stream conflict in a previous conversation', () => {
    const drafts = createChatDrafts()
    act(() => root.render(<Session key="a" id="a" model="builtin" drafts={drafts} />))
    drafts.update('a', { text: 'question', pendingFiles: [{ name: 'test.txt', path: 'expired-path' }] })
    act(() => session.sendMessage('question', ['expired-path']))
    const request = vi.mocked(streamChat).mock.calls.at(-1)!
    act(() => root.render(<Session key="b" id="b" model="builtin" drafts={drafts} />))
    drafts.update('b', { text: 'unrelated' })
    act(() => {
      request[5]({ ...delta(''), type: 'error', code: 'MODEL_GUIDE_CONFLICT' })
      request[6]()
    })
    expect(drafts.read('a')).toMatchObject({ text: 'question', pendingFiles: [], reattach: true })
    expect(drafts.read('b')).toMatchObject({ text: 'unrelated', pendingFiles: [] })
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('parks only text if the stream fails after leaving a first send before the id arrives', () => {
    const drafts = createChatDrafts()
    act(() => root.render(<Session key="first" id={null} model="builtin" drafts={drafts} />))
    drafts.update(null, { text: 'question', pendingFiles: [{ name: 'test.txt', path: 'expired-path' }] })
    act(() => session.sendMessage('question', ['expired-path']))
    const request = vi.mocked(streamChat).mock.calls.at(-1)!
    act(() => root.render(<Session key="b" id="b" model="builtin" drafts={drafts} />))
    act(() => {
      request[4]({ ...delta(''), type: 'conversation_created', conversation: history('a').conversation })
      request[5]({ ...delta(''), type: 'error', code: 'MODEL_GUIDE_CONFLICT' })
      request[6]()
    })
    expect(drafts.read('b').text).toBe('')
    expect(drafts.read(null).text).toBe('')
    expect(drafts.hasPreviousDraft()).toBe(true)
    drafts.restorePreviousDraft()
    expect(drafts.read(null)).toMatchObject({ text: 'question', pendingFiles: [], reattach: true })
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('keeps the session usable when storage is unavailable', () => {
    const denied = () => { throw new DOMException('full', 'QuotaExceededError') }
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied, removeItem: denied })
    open('a')
    const first = send()
    act(() => {
      first[4](delta('answer'))
      first[6]()
    })
    expect(session.messages.at(-1)?.content).toBe('answer')
    const next = send()
    act(() => next[7](new Error('offline')))
    expect(session.isStreaming).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps demo messages and request markers in memory only until reload', async () => {
    Object.assign(document, { documentElement: { dataset: { mode: 'guest' } } })
    open('demo')
    const demo = send()
    act(() => {
      demo[4](delta('temporary'))
      demo[6]()
    })
    expect(loadMessages('demo').at(-1)?.content).toBe('temporary')
    expect(loadPendingRequestId('demo')).toBe(demo[3])
    expect(setItem).not.toHaveBeenCalled()
    vi.resetModules()
    const reloaded = await import('../src/hooks/useChatCache')
    expect(reloaded.loadMessages('demo')).toEqual([])
    expect(reloaded.loadPendingRequestId('demo')).toBeNull()
  })

  it('bounds renders and serialized writes on a long transcript under sustained load', () => {
    const history = Array.from({ length: 1000 }, (_, id) => ({
      id: String(id), role: 'user' as const, content: 'x'.repeat(256),
    }))
    saveMessages('long', history)
    open('long')
    const stream = send()
    const stableRow = session.messages[0]
    setItem.mockClear()
    renders = 0
    const start = performance.now()
    for (let frame = 0; frame < 60; frame++) {
      for (let part = 0; part < 20; part++) stream[4](delta('x'))
      act(() => vi.advanceTimersByTime(16))
    }
    act(() => stream[6]())
    const elapsedMs = performance.now() - start
    expect(session.messages[0]).toBe(stableRow)
    expect(loadMessages('long').at(-1)?.content).toBe('x'.repeat(1200))
    expect(renders).toBeLessThanOrEqual(61)
    // One full snapshot, one small revision marker and one reply update.
    expect(setItem).toHaveBeenCalledTimes(3)
    const sizes = setItem.mock.calls.map(([, value]) => value.length)
    expect(sizes.filter(size => size > 100_000)).toHaveLength(1)
    expect(sizes[1] + sizes[2]).toBeLessThan(2_000)
    console.info({ rows: 1000, deltas: 1200, renders, writes: setItem.mock.calls.length, elapsedMs })
  })
})
describe('recovering publication separately from the agent run', () => {
  function afterDecision(state?: PublicationState['state'], receipts: string[] = []) {
    const response = twoWorkflows([])
    const rows = response.structured_messages!
    rows.push({
      ...rows[0], role: 'system', id: 'decision', source: 'ui_action', content: 'Confirmed', sequence: 3,
      blocks: [{ id: 'click', type: 'ui_action', action: 'confirm', text: 'Confirmed', pending_action_id: 'action-A' }],
    })
    for (const id of receipts) {
      rows.push({
        ...rows[0], id: 'receipt-' + id, source: 'pending_action_resolution', content: 'Receipt ' + id, sequence: rows.length + 1,
        blocks: [{ id: 'published-' + id, type: 'pending_action_summary', pending_action: {
          id, workflow_id: id === 'action-B' ? 'B' : 'A', state: 'applied',
        } }],
      })
    }
    response.publication_states = state ? [{ state, workflow_id: 'A' }] : []
    return response
  }
  async function start(grouped = false) {
    const first = twoWorkflows(['A'])
    if (grouped) {
      const member = { ...first.pending_actions![0], id: 'extra', payload_digest: 'version' }
      first.pending_actions!.push(member)
      first.structured_messages![0].blocks.push({ id: 'extra', type: 'pending_action_summary', pending_action: member })
    }
    vi.mocked(getConversationHistory).mockResolvedValueOnce(first)
    await act(async () => root.render(<Session id="a" />))
    expect(session.reviewId).toBe('A')
    vi.mocked(grouped ? confirmWorkflowPendingActions : confirmPendingAction).mockRejectedValueOnce(new Error('connection lost'))
  }
  const advance = async (ms = 2000) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  }

  it('keeps the recorded answer visible through a lost POST, a long apply and the eventual server reply', async () => {
    await start()
    const reads = vi.mocked(getConversationHistory)
      .mockResolvedValueOnce(afterDecision('queued'))
      .mockRejectedValueOnce(new Error('network offline'))
    for (let i = 0; i < 50; i++) reads.mockResolvedValueOnce(afterDecision('publishing'))
    const finished = afterDecision(undefined, ['action-A'])
    const run = { id: 'next', triggering_action_id: 'action-A', status: 'running', conversation_id: 'a' } as AgentRunSummary
    reads.mockResolvedValueOnce(afterDecision('confirming_receipt'))
      .mockResolvedValueOnce({ ...finished, agent_runs: [run] })
      .mockResolvedValueOnce({ ...finished, structured_messages: [
        ...finished.structured_messages!,
        { ...finished.structured_messages![0], id: 'next-answer', sequence: 5, content: 'Next answer', blocks: [] },
      ], agent_runs: [{ ...run, status: 'succeeded', final_assistant_message_id: 'next-answer' }] })
    await act(async () => session.commit())
    expect(session.messages.at(-1)?.id).toBe('decision')
    expect(session.publications[0]).toMatchObject({ workflow_id: 'A', state: 'queued' })
    expect(session.hasPendingProposal).toBe(false)
    expect(session.isStreaming).toBe(true)
    await advance(102_000)
    expect(session.publications[0].state).toBe('publishing')
    await advance()
    expect(session.publications[0].state).toBe('confirming_receipt')
    await advance()
    expect(session.publications).toHaveLength(0)
    expect(session.messages.at(-1)?.trace?.id).toBe('next')
    expect(session.isStreaming).toBe(true)
    await advance()
    expect(session.messages.slice(-3).map(message => message.id)).toEqual(['decision', 'receipt-action-A', 'next-answer'])
    expect(session.isStreaming).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(confirmPendingAction).toHaveBeenCalledOnce()
    expect(streamChat).not.toHaveBeenCalled()
    expect(getChatApproval).not.toHaveBeenCalled()
  })

  it('recovers after the first history request also fails and stops at an explicit verification requirement', async () => {
    await start()
    vi.mocked(getConversationHistory).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(afterDecision('publishing')).mockResolvedValueOnce(afterDecision('reconciliation_required'))
    await act(async () => session.commit())
    expect(session.publications[0].state).toBe('unknown')
    await advance()
    expect(session.publications[0].state).toBe('publishing')
    await advance()
    expect(session.publications[0].state).toBe('reconciliation_required')
    expect(session.isStreaming).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    vi.mocked(getConversationHistory).mockResolvedValueOnce(afterDecision(undefined, ['action-A']))
    await act(async () => session.refreshPublication('A'))
    expect(session.publications).toHaveLength(0)
    expect(session.messages.at(-1)?.id).toBe('receipt-action-A')
    expect(confirmPendingAction).toHaveBeenCalledOnce()
  })

  it('checks a legacy partial batch by workflow and does not settle on an unrelated or first member receipt', async () => {
    await start(true)
    const partial = afterDecision(undefined, ['action-B', 'action-A'])
    delete partial.publication_states
    vi.mocked(getConversationHistory).mockResolvedValueOnce(partial)
      .mockResolvedValueOnce(afterDecision('publishing', ['action-A']))
      .mockResolvedValueOnce(afterDecision(undefined, ['action-A', 'extra']))
    vi.mocked(getChatApproval).mockResolvedValueOnce({
      item: { id: 'A', conversation_id: 'a', state: 'publishing' },
      actions: [{ id: 'action-A' }, { id: 'extra' }],
    } as Awaited<ReturnType<typeof getChatApproval>>)
    await act(async () => session.commit())
    expect(getChatApproval).toHaveBeenCalledExactlyOnceWith('A', expect.any(AbortSignal))
    expect(session.publications[0]?.state).toBe('publishing')
    await advance()
    expect(session.publications[0]?.state).toBe('publishing')
    await advance()
    expect(session.publications).toHaveLength(0)
    expect(session.messages.at(-1)?.id).toBe('receipt-extra')
    expect(confirmWorkflowPendingActions).toHaveBeenCalledOnce()
    expect(confirmPendingAction).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not re-enable a lost decision on a missing metadata response with a conflicting detail identity', async () => {
    await start()
    vi.mocked(getConversationHistory).mockResolvedValueOnce(twoWorkflows(['A']))
    vi.mocked(getChatApproval).mockResolvedValueOnce({
      item: { id: 'A', conversation_id: 'b', state: 'published' }, actions: [{ id: 'action-A' }],
    } as Awaited<ReturnType<typeof getChatApproval>>)
    await act(async () => session.commit())
    expect(session.publications[0]?.state).toBe('unknown')
    expect(session.reviewId).toBeNull()
    await act(async () => session.commit())
    expect(confirmPendingAction).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([400, 429, 0])('restores a refused decision only after checking the original members (%i)', async status => {
    await start()
    if (status) vi.mocked(confirmPendingAction).mockReset().mockRejectedValueOnce(
      new ApiResponseError('Unavailable', status, { error: { code: 'REPO_AUTH_FAILED' } }))
    const active = { ...twoWorkflows(['A']), publication_states: [] }
    const detail = {
      item: { id: 'A', conversation_id: 'a', state: 'active' }, actions: active.pending_actions,
    } as Awaited<ReturnType<typeof getChatApproval>>
    vi.mocked(getConversationHistory).mockResolvedValueOnce(active)
    vi.mocked(getChatApproval).mockResolvedValueOnce(detail)
    await act(async () => session.commit())
    if (!status) {
      expect(session.reviewId).toBeNull()
      expect(session.messages[0]?.pendingAction).toBeUndefined()
      vi.mocked(getConversationHistory).mockResolvedValueOnce(active).mockResolvedValueOnce(active)
      vi.mocked(getChatApproval).mockResolvedValueOnce({ ...detail, actions: [{ ...detail.actions[0], payload_digest: 'changed' }] })
        .mockResolvedValueOnce(detail)
      await act(async () => session.refreshPublication('A'))
      expect(session.reviewId).toBeNull()
      await act(async () => session.refreshPublication('A'))
    }
    expect(session.publications).toHaveLength(0)
    expect(session.reviewId).toBe('A')
    expect(confirmPendingAction).toHaveBeenCalledOnce()
  })

  it('recovers on a fresh page, aborts on a conversation change, then discovers the receipt after return', async () => {
    const previous = Promise.withResolvers<ConversationHistory>()
    vi.mocked(getConversationHistory).mockResolvedValueOnce(afterDecision('publishing')).mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(history('b', 'Other chat')).mockResolvedValueOnce(afterDecision('publishing'))
      .mockResolvedValueOnce(afterDecision(undefined, ['action-A']))
    await act(async () => root.render(<Session id="a" />))
    expect(session.publications[0].state).toBe('publishing')
    await advance()
    const signal = vi.mocked(getConversationHistory).mock.calls.at(-1)![2]
    await act(async () => root.render(<Session id="b" />))
    expect(signal?.aborted).toBe(true)
    expect(session.publications).toHaveLength(0)
    await act(async () => previous.resolve(afterDecision('reconciliation_required')))
    expect(session.messages.at(-1)?.content).toBe('Other chat')
    await act(async () => root.render(<Session id="a" />))
    expect(session.publications[0].state).toBe('publishing')
    await advance()
    expect(session.messages.at(-1)?.id).toBe('receipt-action-A')
    expect(session.publications).toHaveLength(0)
    expect(confirmPendingAction).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('pauses status reads in a hidden browser tab and resumes on visibility without losing the publication', async () => {
    vi.mocked(getConversationHistory).mockResolvedValueOnce(afterDecision('publishing'))
      .mockResolvedValueOnce(afterDecision(undefined, ['action-A']))
    await act(async () => root.render(<Session id="a" />))
    Object.assign(document, { hidden: true })
    await advance(120_000)
    expect(getConversationHistory).toHaveBeenCalledOnce()
    Object.assign(document, { hidden: false })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(session.messages.at(-1)?.id).toBe('receipt-action-A')
    expect(session.publications).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('polls a successful POST that still reports a queued write and cancels polling on session replacement', async () => {
    await start()
    vi.mocked(confirmPendingAction).mockReset().mockResolvedValueOnce({ ...afterDecision('queued'), status: 'running' })
    vi.mocked(getConversationHistory).mockResolvedValueOnce(afterDecision('publishing')).mockResolvedValueOnce(history('b', 'New identity'))
    await act(async () => session.commit())
    expect(session.publications[0]?.state).toBe('publishing')
    await act(async () => root.render(<Session key="another-session" id="b" />))
    expect(session.publications).toHaveLength(0)
    expect(session.messages.at(-1)?.content).toBe('New identity')
    expect(vi.getTimerCount()).toBe(0)
  })
})
describe('manual revision delivery', () => {
  const text = 'Private revision instructions'
  const original = revisionDraft('a', 'A')
  async function begin() {
    const drafts = createChatDrafts()
    drafts.update('a', { text: 'Regular draft' })
    drafts.update(original, { text })
    vi.mocked(getConversationHistory).mockResolvedValueOnce(twoWorkflows(['A']))
    await act(async () => root.render(<Session id="a" drafts={drafts} model="first" />))
    const deferred = Promise.withResolvers<PendingActionResolutionResponse>()
    vi.mocked(requestPendingActionChanges).mockReturnValueOnce(deferred.promise)
    act(() => session.requestChanges(text))
    expect(drafts.recover('a')).toEqual([{ workflow: 'A' }])
    return { deferred, drafts }
  }

  it.each(['hidden', 'conversation', 'model', 'lost'])('keeps unsent changes on %s and isolates regular drafts', async mode => {
    const { deferred, drafts } = await begin()
    if (mode === 'conversation') vi.mocked(getConversationHistory).mockResolvedValueOnce(history('b', 'Other'))
    await act(async () => root.render(<Session id={mode === 'conversation' ? 'b' : 'a'} visible={mode !== 'hidden'}
      drafts={drafts} model={mode === 'model' ? 'second' : 'first'} />))
    if (mode === 'lost') {
      vi.mocked(getConversationHistory).mockResolvedValueOnce(twoWorkflows([]))
      await act(async () => deferred.reject(new Error('offline')))
    } else await act(async () => deferred.resolve({ ...twoWorkflows([]), status: 'superseded' }))
    expect(drafts.recover('b')).toHaveLength(0)
    expect(drafts.recover('a')).toHaveLength(1)
    expect(drafts.read(original).text).toBe(text)
    expect(drafts.read('a').text).toBe('Regular draft')
    expect(JSON.stringify([...storage.values()])).not.toContain(text)
    expect(streamChat).not.toHaveBeenCalled()
  })

  it('only clears a revision on matching server evidence, including after a lost request response', async () => {
    const { deferred, drafts } = await begin()
    await act(async () => deferred.resolve({ ...twoWorkflows([]), status: 'superseded' }))
    const stream = vi.mocked(streamChat).mock.calls.at(-1)!
    expect(stream[0]).toBe(text)
    expect(drafts.read(original).requestId).toBe(stream[3])
    act(() => stream[7](new Error('lost'), false))
    expect(JSON.stringify([...storage.values()])).not.toContain(text)
    expect(drafts.read(original).text).toBe(text)
    vi.mocked(getConversationHistory).mockResolvedValueOnce({ ...history('a'), last_client_request_id: stream[3] })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(drafts.recover('a')).toHaveLength(0)
    expect(drafts.read('a').text).toBe('Regular draft')
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('accepts a user revision only on its own chat run and leaves the regular draft intact', async () => {
    const { deferred, drafts } = await begin()
    await act(async () => deferred.resolve({ ...twoWorkflows([]), status: 'superseded' }))
    const stream = vi.mocked(streamChat).mock.calls.at(-1)!
    const status = (conversation_id: string) => ({
      ...delta(''), type: 'run_status' as const,
      run: { id: 'next', status: 'succeeded', conversation_id, client_request_id: stream[3] } as AgentRunSummary,
    })
    act(() => stream[4](status('b')))
    expect(drafts.recover('a')).toHaveLength(1)
    act(() => stream[4](status('a')))
    expect(drafts.recover('a')).toHaveLength(0)
    expect(drafts.read('a').text).toBe('Regular draft')
    expect(JSON.stringify([...storage.values()])).not.toContain(text)
  })

  it('never clears a revised draft when a previous delivery is later acknowledged', async () => {
    const { deferred, drafts } = await begin()
    await act(async () => deferred.resolve({ ...twoWorkflows([]), status: 'superseded' }))
    const stream = vi.mocked(streamChat).mock.calls.at(-1)!
    drafts.update(original, { text: 'More recent edits' })
    act(() => stream[4](finalReview(stream[3], [])))
    drafts.accepted('a', stream[3])
    expect(drafts.read(original).text).toBe('More recent edits')
    expect(drafts.recover('a')).toHaveLength(1)
  })
})
