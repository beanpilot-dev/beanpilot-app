import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TEMP_CONVERSATION_NAME } from '../src/api/conversations'
import { createTitleRecovery } from '../src/hooks/conversation-titles'

describe('first-message title recovery', () => {
  const fetch = vi.fn()
  const onReady = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', fetch)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  it('avoids reads when the title arrives in the chat stream', async () => {
    const titles = createTitleRecovery()
    titles.watch('a', onReady)
    titles.stop('a')
    await vi.runAllTimersAsync()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('recovers one saved title after a network failure and a temporary name', async () => {
    fetch.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ id: 'a', name: TEMP_CONVERSATION_NAME }))
      .mockResolvedValueOnce(Response.json({ id: 'a', name: 'Ready' }))
    const titles = createTitleRecovery()
    titles.watch('a', onReady)
    titles.watch('a', onReady)
    await vi.runAllTimersAsync()
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch.mock.calls.every(([url]) => url === '/api/conversations/a')).toBe(true)
    expect(onReady).toHaveBeenCalledExactlyOnceWith({ id: 'a', name: 'Ready' })
  })

  it('keeps separate conversations independent and ignores a stale in-flight response', async () => {
    const late = Promise.withResolvers<Response>()
    fetch.mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json({ id: 'b', name: 'Second' }))
    const titles = createTitleRecovery()
    titles.watch('a', onReady)
    titles.watch('b', onReady)
    await vi.advanceTimersByTimeAsync(1000)
    titles.stop('a')
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
    late.resolve(Response.json({ id: 'a', name: 'Stale' }))
    await vi.runAllTimersAsync()
    expect(onReady).toHaveBeenCalledExactlyOnceWith({ id: 'b', name: 'Second' })
  })

  it('stops on loss of access and never applies a different conversation', async () => {
    fetch.mockResolvedValueOnce(Response.json({ id: 'b', name: 'Other' }))
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    createTitleRecovery().watch('a', onReady)
    await vi.runAllTimersAsync()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(onReady).not.toHaveBeenCalled()
  })

  it('bounds retries when generation fails and aborts a stalled request', async () => {
    fetch.mockImplementation((url: string) => url.endsWith('/b')
      ? new Promise(() => {})
      : Promise.resolve(Response.json({ id: 'a', name: TEMP_CONVERSATION_NAME })))
    const titles = createTitleRecovery()
    titles.watch('a', onReady)
    titles.watch('b', onReady)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetch).toHaveBeenCalledTimes(8)
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(onReady).not.toHaveBeenCalled()
  })

  it('cancels all pending reads on session change', async () => {
    const titles = createTitleRecovery()
    titles.watch('a', onReady)
    titles.watch('b', onReady)
    titles.clear()
    await vi.runAllTimersAsync()
    expect(fetch).not.toHaveBeenCalled()
  })
})
