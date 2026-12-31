import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { guideMatchesHistory } from '../src/hooks/useChatGuideReview'
import type { ConversationHistory } from '../src/api/contracts/chat'
import { streamChat } from '../src/api/chat'
import { asGuideChange, decideGuide, fetchGuide, fetchGuideDocument, clearGuide, type GuideChange, type GuideClient, type GuideState } from '../src/api/guide'
import { undoMcpGuide } from '../src/api/mcp'
import { GuideHelp } from '../src/components/GuideHelp'
import { ChatGuideReview, GuideReviewCard } from '../src/components/GuideReviewCard'
import { guideDestination, GuideText, LedgerMemory } from '../src/components/LedgerMemory'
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
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ ...state, text: 'private', version: 3 }))
      .mockResolvedValueOnce(Response.json({ ...state, version: 2 }))
      .mockResolvedValueOnce(Response.json({ ...state, version: 3, binding: '' })))
    expect(await fetchGuide('test/id', signal)).toEqual(state)
    expect(mockFetch.mock.calls[0][0]).toMatch(/models\/guide\?conversation_id=test%2Fid$/)
    await expect(fetchGuide(null, signal)).rejects.toThrow('guide_unavailable')
    await expect(fetchGuide(null, signal)).rejects.toThrow('guide_unavailable')
  })

  it('leaves legacy chat untouched and requests ledger defaults from a v3 service', async () => {
    vi.stubGlobal('fetch', mockFetch.mockImplementation(async () => new Response('data: [DONE]\n\n')))
    await stream()
    await stream(client)
    const [legacy, enabled] = mockFetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
    expect(legacy).not.toHaveProperty('guide_client')
    expect(enabled.guide_client).toBe(3)
    expect(enabled.guide_binding).toBe(client.binding)
    expect(enabled.model_choice).toEqual(client.choice)
    expect(enabled).not.toHaveProperty('guide_consent')
    expect(new Headers(mockFetch.mock.calls[1][1]?.headers).get('X-CSRF-Token')).toBe('csrf')
  })

  it('binds management actions to the exact ledger and revision, without sending the document', async () => {
    const doc = { ...state, editable: true, text: '- Only one\n- Hidden', binding: 'binding', head_sha: 'revision' }
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json(doc))
      .mockResolvedValueOnce(Response.json({ status: 'applied', review_id: 'r' }))
      .mockResolvedValueOnce(new Response(null, { status: 409 })))
    const loaded = await fetchGuideDocument(signal)
    expect(await clearGuide(loaded, signal)).toEqual({ status: 'applied', review_id: 'r' })
    expect(await clearGuide(loaded, signal)).toEqual({ status: 'stale' })
    const [fetch, , clear] = mockFetch.mock.calls
    expect(fetch[1]?.cache).toBe('no-store')
    expect(JSON.parse(String(clear[1]?.body))).toEqual({ action: 'clear', binding: 'binding', expected_head_sha: 'revision' })
    expect(new Headers(clear[1]?.headers).get('X-CSRF-Token')).toBe('csrf')
  })

  it.each([{ editable: false }, {}, { state: 'rejected', editable: true }])('keeps unsupported documents read-only %o', async patch => {
    const doc = { ...state, head_sha: 'revision', text: 'hidden', ...patch }
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json(doc)))
    const loaded = await fetchGuideDocument(signal)
    expect(loaded.editable).toBe(false)
    if (loaded.state === 'rejected') expect(loaded.text).toBe('')
    await expect(clearGuide(loaded, signal)).rejects.toThrow('guide_unavailable')
    expect(mockFetch).toHaveBeenCalledOnce()
  })

  it('offers only an available v3 chat for this exact ledger and never sends while navigating', async () => {
    const chat = { currentId: 'old', canCreate: true, open: vi.fn() }
    const panel = { ...state, version: 3 }
    vi.stubGlobal('fetch', mockFetch
      .mockResolvedValueOnce(Response.json(panel))
      .mockResolvedValueOnce(Response.json({ ...panel, state: 'unsupported' }))
      .mockResolvedValueOnce(Response.json(panel))
      .mockResolvedValueOnce(Response.json({ ...panel, binding: 'b'.repeat(64) }))
      .mockResolvedValueOnce(Response.json({ ...panel, version: 2 })))
    expect(await guideDestination(chat, state.binding, signal)).toBe('old')
    expect(await guideDestination(chat, state.binding, signal)).toBeNull()
    expect(await guideDestination(chat, state.binding, signal)).toBeUndefined()
    expect(await guideDestination({ ...chat, canCreate: false, currentId: null }, state.binding, signal)).toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(5)
    expect(mockFetch.mock.calls.every(([, options]) => !options?.body)).toBe(true)
    expect(chat.open).not.toHaveBeenCalled()
  })

  it('reports a conflict even when the model picker is unavailable', async () => {
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ code: 'model_guide_conflict' }, { status: 409 })))
    await expect(stream(client)).rejects.toMatchObject({ code: 'model_guide_conflict' })
  })

  it.each([
    [503, 'REPO_UNREACHABLE', 'chat.repoUnreachable'],
    [403, 'REPO_AUTH_FAILED', 'chat.repoAuthFailed'],
    [503, 'LEDGER_UNAVAILABLE', 'chat.ledgerUnavailable'],
    [502, 'REPO_AUTH_FAILED', 'model.error'],
    [502, 'model_guide_conflict', 'model.error'],
    [503, { reason: 'internal' }, 'model.error'],
    [503, 'UNKNOWN', 'model.error'],
  ] as const)('uses safe, localized feedback for %s %s', async (status, code, key) => {
    vi.stubGlobal('fetch', mockFetch.mockResolvedValueOnce(Response.json({ code, detail: 'private' }, { status })))
    await expect(stream(client)).rejects.toMatchObject({ message: t(key) })
    expect(mockFetch).toHaveBeenCalledOnce()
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
  it('expires the suggestion when a refreshed history shows another turn or a transaction review', () => {
    const history = {
      last_client_request_id: 'original', requires_user_input: false,
      structured_messages: [{ role: 'assistant', id: 'm1' }],
      agent_runs: [{ client_request_id: 'original', final_assistant_message_id: 'm1' }],
    } as ConversationHistory
    expect(guideMatchesHistory('original', history)).toBe(true)
    expect(guideMatchesHistory('original', { ...history, last_client_request_id: 'another-tab' })).toBe(false)
    expect(guideMatchesHistory('original', { ...history, requires_user_input: true })).toBe(false)
    expect(guideMatchesHistory('original', { ...history, structured_messages: [
      { ...history.structured_messages![0], id: 'm2' },
    ] })).toBe(false)
  })

  it('distinguishes a proposed paragraph from a published receipt, including destructive changes', () => {
    function render(guide: GuideChange, status: 'pending' | 'applied' = 'pending') {
      return renderToStaticMarkup(<ChatGuideReview data={state} canApprove busy={false}
        state={{ event: { status, review_id: 'r', guide, diff: '<hidden>' }, working: false,
          decide: vi.fn(), onHistory: vi.fn(), receive: vi.fn(), clear: vi.fn() }} />)
    }
    const proposed = render(change)
    expect(proposed).toContain('&lt;img')
    expect(proposed).not.toContain('Old')
    expect(proposed).toContain(t('guide.original'))
    expect(proposed).toContain(t('guide.once'))
    expect(proposed).toContain(t('guide.adopt'))
    expect(proposed).not.toContain(t('guide.undoNow'))
    const saved = render(change, 'applied')
    expect(saved).toContain(t('guide.applied'))
    expect(saved).toContain(t('guide.undoNow'))
    expect(saved).not.toContain(t('guide.adopt'))
    const remove = { ...change, action: 'remove' as const, after: undefined }
    expect(render(remove)).toContain(t('guide.confirmDelete'))
    const last = render({ ...remove, deleted: true })
    expect(last).toContain(t('guide.confirmClear'))
    expect(last).toContain('Old')
    expect(last).toContain(t('guide.clearWarning'))
    expect(last).toContain('&lt;hidden&gt;')
    expect(last).not.toContain(t('guide.adopt'))
  })

  it('renders rules as plain text without separate model authorization', () => {
    const props = { change, canApprove: true, busy: false, onDecide: vi.fn() }
    const html = renderToStaticMarkup(<GuideReviewCard {...props} />)
    expect(html).toContain('Old')
    expect(html).toContain('&lt;img')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('type="checkbox"')
    expect(asGuideChange({ ...change, after: null })).toBeUndefined()
  })

  it('treats a final paragraph removal as a clear on the external approval page', () => {
    const last: GuideChange = { ...change, action: 'remove', after: undefined, new_digest: null, deleted: true }
    const html = renderToStaticMarkup(<GuideReviewCard change={last} canApprove busy={false} onDecide={vi.fn()} />)
    expect(html).toContain('Old')
    expect(html).toContain(t('guide.clearWarning'))
    expect(html).toContain(t('guide.confirmClear'))
    expect(html).toContain('workspace-button--danger')
    expect(html).not.toContain(t('guide.confirmRemove'))
  })

  it('does not offer ongoing access to removed rules and warns before clearing', () => {
    const clear = { ...change, action: 'clear' as const, after: null, before: null, new_digest: null, deleted: true }
    expect(asGuideChange(clear)).toEqual(clear)
    const html = renderToStaticMarkup(<GuideReviewCard change={clear} canApprove={false} busy={false} onDecide={vi.fn()} />)
    expect(html).toContain(t('guide.clearWarning'))
    expect(html).toContain('disabled=')
    expect(html).not.toContain('type="checkbox"')
  })

  it('renders headings and paragraphs in source order without interpreting inline Markdown', () => {
    const text = '- First\r\n## Exceptions\r\n- <img src=x> [test](https://example.test)\r\nPlain line'
    const html = renderToStaticMarkup(<GuideText text={text} raw={false} />)
    expect(html).toMatch(/^<p>.*First.*<h3>.*Exceptions.*<p>.*&lt;img.*<p>.*Plain line/)
    expect(html).not.toMatch(/<img|<a |<button/)
    expect(renderToStaticMarkup(<GuideText text={text} raw />)).toBe('<pre>' + text.replace('<img src=x>', '&lt;img src=x&gt;') + '</pre>')
  })

  it('opens the document by default and documents MCP behavior separately', () => {
    expect(renderToStaticMarkup(<LedgerMemory />)).toContain(t('guide.title'))
    const help = renderToStaticMarkup(<GuideHelp branch="feature/ledger" />)
    for (const text of ['feature/ledger', 'include_guide=true', 'expected_head_sha', 'prepare_guide_change']) {
      expect(help).toContain(text)
    }
  })
})
