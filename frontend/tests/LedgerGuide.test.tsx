import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { streamChat } from '../src/api/chat'
import { asGuideChange, decideGuide, fetchGuide, fetchGuideDocument, forgetGuide, type GuideChange, type GuideClient, type GuideState } from '../src/api/guide'
import { undoMcpGuide } from '../src/api/mcp'
import { GuideHelp } from '../src/components/GuideHelp'
import { GuideReviewCard } from '../src/components/GuideReviewCard'
import { LedgerMemory } from '../src/components/LedgerMemory'
import { t } from '../src/i18n'

const client = { csrf: 'csrf', binding: 'e'.repeat(64), choice: { id: 'selection', revision: 'shown' } }
const state: GuideState = { state: 'available', binding: client.binding, choice: client.choice,
  model: 'Selected model', domain: 'model.example', csrf_token: 'csrf' }
const change: GuideChange = { action: 'replace', before: 'Old', after: '<img src="invalid">', created: false, deleted: false,
  old_digest: 'digest', new_digest: 'new' }
const signal = new AbortController().signal
const mockFetch = vi.fn<typeof fetch>()
afterEach(() => {
  vi.unstubAllGlobals()
  mockFetch.mockReset()
})

function stream(guide?: GuideClient) {
  return new Promise<void>((resolve, reject) => {
    streamChat('hello', null, [], 'client', vi.fn(), vi.fn(), resolve, reject, undefined, guide)
  })
}

describe('ledger memory transport', () => {
  it('uses the new capability only and never forwards text or grants', async () => {
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ ...state, text: 'private', version: 2 }))
      .mockResolvedValueOnce(Response.json({ ...state, remembered: true }))
      .mockResolvedValueOnce(Response.json({ ...state, version: 2, binding: '' })))
    expect(await fetchGuide('test/id', signal)).toEqual(state)
    expect(mockFetch.mock.calls[0][0]).toMatch(/models\/guide\?conversation_id=test%2Fid$/)
    await expect(fetchGuide(null, signal)).rejects.toThrow('guide_unavailable')
    await expect(fetchGuide(null, signal)).rejects.toThrow('guide_unavailable')
  })

  it('leaves legacy chat untouched and requests ledger defaults from a v2 service', async () => {
    vi.stubGlobal('fetch', mockFetch.mockImplementation(async () => new Response('data: [DONE]\n\n')))
    await stream()
    await stream(client)
    const [legacy, enabled] = mockFetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
    expect(legacy).not.toHaveProperty('guide_client')
    expect(enabled.guide_client).toBe(2)
    expect(enabled.guide_binding).toBe(client.binding)
    expect(enabled.model_choice).toEqual(client.choice)
    expect(enabled).not.toHaveProperty('guide_consent')
    expect(new Headers(mockFetch.mock.calls[1][1]?.headers).get('X-CSRF-Token')).toBe('csrf')
  })

  it('binds management actions to the exact ledger and revision, without sending the document', async () => {
    const doc = { ...state, text: '- Only one\n- Hidden', binding: 'binding', head_sha: 'revision' }
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json(doc))
      .mockResolvedValueOnce(Response.json({ status: 'applied', review_id: 'r' }))
      .mockResolvedValueOnce(new Response(null, { status: 409 })))
    const loaded = await fetchGuideDocument(signal)
    expect(await forgetGuide(loaded, { action: 'remove', before: 'Only one' }, signal)).toEqual({ status: 'applied', review_id: 'r' })
    expect(await forgetGuide(loaded, { action: 'clear' }, signal)).toEqual({ status: 'stale' })
    const [fetch, remove, clear] = mockFetch.mock.calls
    expect(fetch[1]?.cache).toBe('no-store')
    expect(JSON.parse(String(remove[1]?.body))).toEqual({ action: 'remove', before: 'Only one', binding: 'binding', expected_head_sha: 'revision' })
    expect(JSON.parse(String(clear[1]?.body))).toEqual({ action: 'clear', binding: 'binding', expected_head_sha: 'revision' })
    expect(new Headers(clear[1]?.headers).get('X-CSRF-Token')).toBe('csrf')
  })

  it('reports a conflict even when the model picker is unavailable', async () => {
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ code: 'model_guide_conflict' }, { status: 409 })))
    await expect(stream(client)).rejects.toMatchObject({ code: 'model_guide_conflict' })
  })

  it('undo is a direct owner action, with no replay on conflict or success on an unknown receipt', async () => {
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ status: 'applied', review_id: 'inverse' }))
      .mockResolvedValueOnce(new Response(null, { status: 409 })).mockResolvedValueOnce(Response.json({})))
    const undo = await decideGuide('csrf', 'old', 'undo', signal)
    expect(undo).toMatchObject({ status: 'applied', review_id: 'inverse' })
    expect(JSON.parse(String(mockFetch.mock.calls[0][1]?.body))).toEqual({ review_id: 'old', decision: 'undo' })
    expect(await decideGuide('csrf', 'inverse', 'approve', signal)).toEqual({ status: 'stale' })
    expect(await decideGuide('csrf', 'other', 'approve', signal)).toEqual({ status: 'unknown' })
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it('requests a fresh MCP approval with the owner token', async () => {
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ proposal: { id: 'inverse' } })))
    expect((await undoMcpGuide('old/id', 'owner')).proposal.id).toBe('inverse')
    const [[url, options]] = mockFetch.mock.calls
    expect(url).toMatch(/mcp\/proposals\/old%2Fid\/undo$/)
    expect(options).toMatchObject({ method: 'POST', credentials: 'include', body: '{}' })
    expect(new Headers(options?.headers).get('X-CSRF-Token')).toBe('owner')
  })
})

describe('ledger memory review', () => {
  it('renders rules as plain text without separate model authorization', () => {
    const props = { change, canApprove: true, busy: false, onDecide: vi.fn() }
    const html = renderToStaticMarkup(<GuideReviewCard {...props} />)
    expect(html).toContain('Old')
    expect(html).toContain('&lt;img')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('type="checkbox"')
    expect(asGuideChange({ ...change, after: null })).toBeUndefined()
  })

  it('does not offer ongoing access to removed rules and warns before clearing', () => {
    const clear = { ...change, action: 'clear' as const, after: null, before: null, new_digest: null, deleted: true }
    expect(asGuideChange(clear)).toEqual(clear)
    const html = renderToStaticMarkup(<GuideReviewCard change={clear} canApprove={false} busy={false} onDecide={vi.fn()} />)
    expect(html).toContain(t('guide.clearWarning'))
    expect(html).toContain('disabled=')
    expect(html).not.toContain('type="checkbox"')
  })

  it('loads the guide on demand and documents the default MCP behavior', () => {
    expect(renderToStaticMarkup(<LedgerMemory />)).toContain('aria-expanded="false"')
    const help = renderToStaticMarkup(<GuideHelp branch="feature/ledger" />)
    for (const text of ['feature/ledger', 'include_guide=false', 'expected_head_sha', 'prepare_guide_change']) {
      expect(help).toContain(text)
    }
  })
})
