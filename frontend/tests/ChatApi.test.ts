import { afterEach, describe, expect, it, vi } from 'vitest'
import { streamChat } from '../src/api/chat'
import { ApiResponseError, parseJsonResponse } from '../src/api/http'
import { mapHistoryMessages } from '../src/hooks/chat-utils'
import type { ChatChunk, ConversationHistory, PendingActionSummary } from '../src/api/contracts/chat'

afterEach(() => { vi.unstubAllGlobals() })

function runStream(): Promise<{ events: string[]; controller: AbortController }> {
  return new Promise((resolve, reject) => {
    const events: string[] = []
    const controller = streamChat('hello', null, ['attachment-1'], 'client-1',
      (chunk: ChatChunk) => { events.push(chunk.content) },
      (chunk: ChatChunk) => { events.push(`error:${chunk.code}`) },
      () => { events.push('done'); resolve({ events, controller }) },
      reject,
    )
  })
}

describe('extracted chat transport', () => {
  it('preserves UTF-8 and event ordering across fragmented reads, malformed lines, errors, and DONE', async () => {
    const encoder = new TextEncoder()
    const bytes = encoder.encode([
      ': heartbeat',
      'data: {malformed}',
      'data: {"content":"hello 世界"}',
      'data: {"type":"error","code":"RECOVERABLE"}',
      'data: {"type":"fatal","code":"FAILED"}',
      'data: [DONE]',
      'data: {"content":"ignored after DONE"}',
      '',
    ].join('\n'))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5))
        controller.close()
      },
    })
    const fetchMock = vi.fn().mockResolvedValue(new Response(body))
    vi.stubGlobal('fetch', fetchMock)
    const { events, controller } = await runStream()
    expect(events).toEqual(['hello 世界', 'error:RECOVERABLE', 'error:FAILED', 'done'])
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/chat')
    expect(init.credentials).toBe('include')
    expect(init.signal).toBe(controller.signal)
    expect(JSON.parse(String(init.body))).toEqual({
      message: 'hello', time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      file_paths: ['attachment-1'], client_request_id: 'client-1', history_mode: 'incremental',
    })
  })

  it('completes at EOF without a DONE sentinel', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('data: {"content":"answer"}\n')))
    expect((await runStream()).events).toEqual(['answer', 'done'])
  })

  it.each([new Error('broken'), new DOMException('interrupted', 'AbortError')])(
    'distinguishes a failed reader (%s) from HTTP rejection', async (failure) => {
      const broken = new ReadableStream({ start(controller) { controller.error(failure) } })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(broken))
        .mockResolvedValueOnce(new Response('rejected', { status: 400 })))
      const read = () => new Promise<boolean>((resolve) => {
        streamChat('hello', 'a', [], 'c', vi.fn(), vi.fn(), vi.fn(), (_, started) => resolve(started))
      })
      expect(await read()).toBe(true)
      expect(await read()).toBe(false)
    })

  it('preserves correlated HTTP failure messages', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ detail: 'Unavailable', request_id: 'request-1' }), { status: 503 },
    )))
    await expect(runStream()).rejects.toThrow('Unavailable (reference request-1)')
  })

  it('keeps structured error payloads available to onboarding callers', async () => {
    const data = { error: { message: 'Stale setup' }, request_id: 'request-1' }
    try {
      await parseJsonResponse(new Response(JSON.stringify(data), { status: 409 }))
      throw new Error('Expected failure')
    } catch (error) {
      expect(error).toBeInstanceOf(ApiResponseError)
      expect(error).toMatchObject({ status: 409, data, message: 'Stale setup (reference request-1)' })
    }
  })
})

describe('chat state contracts after extraction', () => {
  const action: PendingActionSummary = { id: 'action-1', state: 'active', action_type: 'open_account' }
  const history: ConversationHistory = {
    conversation: { id: 'conversation-1', name: 'Chat', tag: null, account_whitelist: null, created_at: '2026-01-01' },
    messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'preview' }],
    requires_user_input: true,
    pending_actions: [action],
    active_pending_action: action,
    last_client_request_id: 'client-1',
    updated_at: null,
  }

  it('hydrates legacy history with the active server approval', () => {
    const messages = mapHistoryMessages(history)
    expect(messages.map((message) => message.role)).toEqual(['user', 'agent'])
    expect(messages.at(-1)).toMatchObject({ content: 'preview', pendingAction: action, requireUserInput: true, isStreaming: false })
  })

  it('does not restore an executable embedded approval absent from active server actions', () => {
    const messages = mapHistoryMessages({
      ...history, pending_actions: [], active_pending_action: null, requires_user_input: false,
      structured_messages: [{
        id: 'message-1', conversation_id: 'conversation-1', sequence: 1, role: 'assistant',
        blocks: [{ id: 'block-1', type: 'pending_action_summary', pending_action: action }],
        content: 'preview', source: 'agent', created_at: '2026-01-01', updated_at: '2026-01-01',
      }],
    })
    expect(messages[0].pendingActions ?? []).toEqual([])
    expect(messages[0].pendingAction).toBeUndefined()
    expect(messages[0].requireUserInput).toBeFalsy()
  })
})
