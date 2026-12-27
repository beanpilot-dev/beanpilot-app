import { describe, expect, it, vi } from 'vitest'
import type { ConversationHistory } from '../src/api/contracts/chat'
import { syncHistory } from '../src/hooks/history-sync'

const current = () => true
function page(after: number, sequences: number[], more = false, revision = 'a'): ConversationHistory {
  return {
    conversation: { id: 'c', name: '', tag: null, account_whitelist: null, created_at: '' },
    messages: [], last_client_request_id: null, updated_at: null, requires_user_input: false,
    history_page: { after, anchor_id: after ? String(after) : null, has_more: more, revision },
    structured_messages: sequences.map((sequence) => ({
      sequence, id: String(sequence), conversation_id: 'c', role: 'assistant',
      content: 'test', source: sequence === 1 ? 'onboarding_welcome_prompt' : null,
      created_at: '', updated_at: '', blocks: [],
    })),
  }
}

describe('sequence history hydration', () => {
  it('restores through hidden rows, resumes after reconnect and reuses an idle snapshot', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(page(0, [1, 2], true))
      .mockResolvedValueOnce(page(2, [3])).mockResolvedValueOnce(page(3, [4]))
      .mockResolvedValueOnce(page(4, []))
    const loaded = await syncHistory(fetch, 'c', undefined, current)
    const resumed = await syncHistory(fetch, 'c', loaded, current)
    expect(await syncHistory(fetch, 'c', resumed, current)).toBe(resumed)
    expect(fetch.mock.calls.map(([, n]) => n)).toEqual([0, 2, 3, 4])
    expect(resumed?.structured_messages?.map((row) => row.sequence)).toEqual([1, 2, 3, 4])
    expect(loaded?.structured_messages).toHaveLength(3)
  })

  it('replaces mutable metadata after another tab resolves an approval with no new rows', async () => {
    const base = { ...page(0, [1]), requires_user_input: true }
    const result = await syncHistory(async () => page(1, [], false, 'b'), 'c', base, current)
    expect(result?.requires_user_input).toBe(false)
    expect(result?.structured_messages).toBe(base.structured_messages)
  })

  it('abandons an obsolete read before loading any more pages', async () => {
    let valid = true
    const read = vi.fn(async () => { valid = false; return page(0, [1], true) })
    expect(await syncHistory(read, 'c', undefined, () => valid)).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('recovers replaced anchors, empty nonterminal pages and missing sequences in full', async () => {
    const replaced = page(1, [2])
    replaced.history_page!.anchor_id = 'replaced'
    const full = { ...page(0, [1, 2]), history_page: undefined }
    for (const broken of [replaced, page(1, [], true), page(1, [3]), page(1, [2, 2])]) {
      const read = vi.fn().mockResolvedValueOnce(broken).mockResolvedValueOnce(full)
      expect(await syncHistory(read, 'c', page(0, [1]), current)).toBe(full)
      expect(read).toHaveBeenLastCalledWith('c')
    }
  })

  it('treats old server responses as complete and rejects crossed conversations', async () => {
    const old = { ...page(0, [1, 2]), history_page: undefined }
    expect(await syncHistory(async () => old, 'c', page(0, [1]), current)).toBe(old)
    await expect(syncHistory(async () => old, 'other', undefined, current)).rejects.toThrow()
  })
})
