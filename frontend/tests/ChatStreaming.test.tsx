import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { streamChat } from '../src/api/chat'
import { getConversationHistory } from '../src/api/conversations'
import { confirmPendingAction } from '../src/api/pending-actions'
import type { AgentRunSummary, ChatChunk, ConversationHistory, PendingActionResolutionResponse } from '../src/api/contracts/chat'
import { useChat } from '../src/hooks/useChat'
import { useChatDrafts, type ChatDrafts } from '../src/hooks/useChatDrafts'
import { cachedRecovery, loadMessages, loadPendingRequestId, saveMessages, savePendingRequest } from '../src/hooks/useChatCache'

vi.mock('../src/api/conversations', () => ({ getConversationHistory: vi.fn(() => new Promise(() => {})) }))
vi.mock('../src/api/pending-actions', () => ({ confirmPendingAction: vi.fn() }))
vi.mock('../src/api/chat', () => ({ streamChat: vi.fn(() => new AbortController()) }))
vi.mock('../src/api/cache-warmup', () => ({ triggerCacheWarmup: vi.fn() }))

const delta = (content: string): ChatChunk => ({
  content, is_task_complete: false, require_user_input: false,
})

const history = (id: string, content = 'saved'): ConversationHistory => ({
  conversation: { id, name: '', created_at: '', tag: null, account_whitelist: null },
  messages: [{ role: 'assistant', content }],
  last_client_request_id: null,
  requires_user_input: false,
  updated_at: null,
})

function cacheReview() {
  saveMessages('a', [{
    id: 'p', role: 'agent', content: 'Review', requireUserInput: true,
    pendingAction: { id: 'action', state: 'active' },
  }])
}

let root: Root
let session: ReturnType<typeof useChat>
let renders: number
const storage = new Map<string, string>()
const setItem = vi.fn((key: string, value: string) => { storage.set(key, value) })

// No elements are rendered. An event target lets React mount the hook, run
// effects, switch props and unmount without adding a DOM emulator dependency.
function Session({ id }: { id: string | null }) {
  session = useChat(id)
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
    expect(getConversationHistory).toHaveBeenLastCalledWith('b', 0)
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
    expect(getConversationHistory).toHaveBeenLastCalledWith('b', 0)
    await act(async () => old.resolve(history('a', 'first')))
    expect(session.messages[0].content).toBe('second')
    expect(loadMessages('b')[0].content).toBe('second')
  })

  it('stops rediscovering a missing run after the recovery timeout and remount', async () => {
    savePendingRequest('a', 'missing')
    saveMessages('a', [{
      id: 'partial', role: 'agent', content: 'pending', isStreaming: true, clientRequestId: 'missing',
    }])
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
    cacheReview()
    const previous = Promise.withResolvers<ConversationHistory>()
    const receipt = Promise.withResolvers<PendingActionResolutionResponse>()
    vi.mocked(getConversationHistory).mockReturnValueOnce(previous.promise)
    vi.mocked(confirmPendingAction).mockReturnValueOnce(receipt.promise)
    open('a')
    act(() => session.commit())
    await act(async () => previous.resolve(history('a', 'stale')))
    expect(session.messages[0].content).toBe('Review')
    open('b')
    send()
    await act(async () => receipt.resolve({
      status: 'confirmed', messages: [{ role: 'assistant', content: 'receipt' }],
      continuation: { continue_after_approval: true, next_intent_summary: 'follow up' },
    }))
    expect(session.isStreaming).toBe(true)
    expect(session.messages[0].content).toBe('question')
    expect(streamChat).toHaveBeenCalledOnce()
  })

  it('retires an optimistic review resolved elsewhere before history can load', () => {
    open('a')
    const stream = send()
    const run = { id: 'run', client_request_id: stream[3], status: 'succeeded' } as AgentRunSummary
    act(() => stream[4]({ ...delta('review'), type: 'approval_required', pending_action: { id: 'action' } }))
    expect(session.hasPendingProposal).toBe(true)
    act(() => stream[4]({ ...delta(''), type: 'run_status', run, pending_actions: [] }))
    expect(session.hasPendingProposal).toBe(false)
    expect(session.messages.at(-1)?.processing).toBeUndefined()
    expect(loadMessages('a').at(-1)?.pendingAction).toBeUndefined()
  })

  it('keeps the approval receipt when the source stream finishes late', async () => {
    open('a')
    const stream = send()
    act(() => stream[4]({ ...delta('review'), type: 'approval_required', pending_action: { id: 'action' } }))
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
    expect(setItem).toHaveBeenCalledTimes(2)
    console.info({ rows: 1000, deltas: 1200, renders, writes: setItem.mock.calls.length, elapsedMs })
  })
})
