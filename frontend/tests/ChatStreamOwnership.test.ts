import { describe, expect, it } from 'vitest'
import { ownsChatStream } from '../src/hooks/chat-stream-ownership'

describe('chat stream ownership', () => {
  it('accepts callbacks only for the mounted owner of the active request', () => {
    expect(ownsChatStream(true, 'request-1', 'request-1')).toBe(true)
    expect(ownsChatStream(true, 'request-2', 'request-1')).toBe(false)
    expect(ownsChatStream(false, 'request-1', 'request-1')).toBe(false)
  })
})
