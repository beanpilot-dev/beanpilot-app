import { describe, expect, it } from 'vitest'
import {
  hasHydrationRequestEvidence,
  shouldContinueHydrationPolling,
  shouldRetryHydrationAfterError,
} from '../src/hooks/useChatHydration'

describe('chat hydration polling', () => {
  it('keeps recovering a matching active run beyond the request discovery window', () => {
    expect(shouldContinueHydrationPolling({
      requiresClientRequestId: true,
      matchingRunActive: true,
      matchingRunFound: true,
      hasExpectedRequest: true,
      mappedMessageCount: 1,
      targetMessageCount: 2,
      elapsedMs: 95_400,
    })).toBe(true)
  })

  it('stops once the matching run is terminal', () => {
    expect(shouldContinueHydrationPolling({
      requiresClientRequestId: true,
      matchingRunActive: false,
      matchingRunFound: true,
      hasExpectedRequest: true,
      mappedMessageCount: 2,
      targetMessageCount: 2,
      elapsedMs: 95_400,
    })).toBe(false)
  })

  it('bounds discovery when a request never reached the backend', () => {
    expect(shouldContinueHydrationPolling({
      requiresClientRequestId: true,
      matchingRunActive: false,
      matchingRunFound: false,
      hasExpectedRequest: false,
      mappedMessageCount: 1,
      targetMessageCount: 2,
      elapsedMs: 90_000,
    })).toBe(false)
  })

  it('reconciles a matching target run even when another tab started a newer run', () => {
    expect(hasHydrationRequestEvidence({
      requiresClientRequestId: true,
      matchingRunFound: true,
      latestRequestMatches: false,
    })).toBe(true)
  })

  it('retries transient history failures after observing an active run', () => {
    expect(shouldRetryHydrationAfterError({
      requiresClientRequestId: true,
      activeRunObserved: true,
      elapsedMs: 95_400,
    })).toBe(true)
  })
})
