import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { streamChat } from '../src/api/chat'
import { asGuideChange, decideGuide, fetchGuide, grantFor, saveGuideConsent, type GuideChange, type GuideClient, type GuideState } from '../src/api/guide'
import { undoMcpGuide } from '../src/api/mcp'
import { GuideHelp } from '../src/components/GuideHelp'
import { GuideReviewCard } from '../src/components/GuideReviewCard'
import { GuideChoices } from '../src/components/GuideScope'
import { useLedgerGuide } from '../src/hooks/useLedgerGuide'
import { t } from '../src/i18n'

const state: GuideState = { state: 'available', digest: 'digest', binding: 'binding', model_id: 'chosen',
  model: 'Selected model', domain: 'model.example', csrf_token: 'csrf', remembered: false }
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
  it('only authorizes the current ledger binding, digest and model with explicit permission', () => {
    for (const data of [null, { ...state, binding: undefined }, { ...state, model_id: undefined },
      { ...state, digest: undefined }, { ...state, state: 'rejected' as const }]) {
      expect(grantFor(data, 'always')).toBeUndefined()
    }
    expect(grantFor(state, 'off')).toBeUndefined()
    expect(grantFor(state, 'session')).toEqual({ csrf: 'csrf', consent: {
      digest: 'digest', binding: 'binding', model_id: 'chosen', mode: 'session',
    } })
  })

  it('projects only preflight metadata and sends no text when allowing or revoking ongoing access', async () => {
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ ...state, text: 'private' }))
      .mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(Response.json({ ok: true })))
    const data = await fetchGuide('test/id', signal)
    expect(mockFetch.mock.calls[0][0]).toMatch(/models\/guide\?conversation_id=test%2Fid$/)
    expect(data).toEqual(state)
    await saveGuideConsent('test', data, true, signal)
    await saveGuideConsent(null, data, false, signal)
    const [, enable, revoke] = mockFetch.mock.calls
    expect(new Headers(enable[1]?.headers).get('X-CSRF-Token')).toBe('csrf')
    expect(JSON.parse(String(enable[1]?.body))).toEqual({ conversation_id: 'test', ...grantFor(data, 'always')?.consent })
    expect(JSON.parse(String(revoke[1]?.body))).toEqual({ mode: 'off' })
  })

  it('distinguishes no support, proposal capability and an explicit per-chat grant', async () => {
    vi.stubGlobal('fetch', mockFetch.mockImplementation(async () => new Response('data: [DONE]\n\n')))
    const grant = grantFor(state, 'session')
    await stream()
    await stream({ csrf: 'csrf' })
    await stream(grant)
    const [legacy, off, enabled] = mockFetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
    expect(legacy).not.toHaveProperty('guide_client')
    expect(off.guide_client).toBe(true)
    expect(off).not.toHaveProperty('guide_consent')
    expect(enabled.guide_consent).toEqual(grant?.consent)
    expect(new Headers(mockFetch.mock.calls[1][1]?.headers).get('X-CSRF-Token')).toBe('csrf')
  })

  it('reports a conflict even when the model picker is unavailable', async () => {
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ code: 'model_guide_conflict' }, { status: 409 })))
    await expect(stream({ csrf: 'csrf' })).rejects.toMatchObject({ code: 'model_guide_conflict' })
  })

  it('does not silently approve an undo, retry stale approvals, or claim success without a receipt', async () => {
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ status: 'pending', review_id: 'inverse', guide: change }))
      .mockResolvedValueOnce(new Response(null, { status: 409 })).mockResolvedValueOnce(Response.json({})))
    const undo = await decideGuide('csrf', 'old', 'undo', true, signal)
    expect(undo).toMatchObject({ status: 'pending', review_id: 'inverse', guide: change })
    expect(JSON.parse(String(mockFetch.mock.calls[0][1]?.body))).toEqual({ review_id: 'old', decision: 'undo' })
    expect(await decideGuide('csrf', 'inverse', 'approve', false, signal)).toEqual({ status: 'stale' })
    expect(await decideGuide('csrf', 'other', 'approve', true, signal)).toEqual({ status: 'unknown' })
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
  it('renders rules as plain text with separate opt-in for future sharing', () => {
    const props = { change, canApprove: true, busy: false, onDecide: vi.fn() }
    const html = renderToStaticMarkup(<GuideReviewCard {...props} recipient={state} />)
    expect(html).toContain('Old')
    expect(html).toContain('&lt;img')
    expect(html).not.toContain('<img')
    expect(html).toContain('model.example')
    expect(html).toContain('type="checkbox"')
    expect(html).not.toContain('checked=')
    expect(renderToStaticMarkup(<GuideReviewCard {...props} />)).not.toContain('type="checkbox"')
    expect(asGuideChange({ ...change, after: null })).toBeUndefined()
  })

  it('does not offer ongoing access to removed rules and warns before clearing', () => {
    const clear = { ...change, action: 'clear' as const, after: null, before: null, new_digest: null, deleted: true }
    expect(asGuideChange(clear)).toEqual(clear)
    const html = renderToStaticMarkup(<GuideReviewCard change={clear} recipient={state} canApprove={false} busy={false} onDecide={vi.fn()} />)
    expect(html).toContain(t('guide.clearWarning'))
    expect(html).toContain('disabled=')
    expect(html).not.toContain('type="checkbox"')
  })

  it('offers three scopes with no implicit grant and a branch-specific MCP handoff', () => {
    function Scope() {
      const guide = useLedgerGuide(false, null)
      return <GuideChoices guide={{ ...guide, data: state }} busy={false} onClose={vi.fn()} />
    }
    const scope = renderToStaticMarkup(<Scope />)
    expect(scope.match(/type="radio"/g)).toHaveLength(3)
    expect(scope).toMatch(/<input [^>]*checked=""[^>]*value="off"/)
    const help = renderToStaticMarkup(<GuideHelp branch="feature/ledger" />)
    for (const text of ['feature/ledger', 'include_guide=true', 'expected_head_sha', 'prepare_guide_change']) {
      expect(help).toContain(text)
    }
  })
})
