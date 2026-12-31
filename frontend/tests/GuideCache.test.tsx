import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApprovalActivity, createApprovalActivity } from '../src/hooks/useApprovalActivity'
import { GuideCacheProvider, createGuideCache, useGuideCache } from '../src/hooks/useGuideCache'
import { useLedgerGuide } from '../src/hooks/useLedgerGuide'
import { useChatGuideReview } from '../src/hooks/useChatGuideReview'
import { useLedgerMemory } from '../src/components/LedgerMemory'
import { useGuideAccess } from '../src/components/LedgerGuidePage'
import type { WorkspaceGitHubStatus } from '../src/api/contracts/workspace'

const binding = 'a'.repeat(64)
const doc = { state: 'available', binding, head_sha: 'b'.repeat(40), text: 'Example', editable: true, csrf_token: 'old' }
const panel = { version: 3, state: 'available', binding, csrf_token: 'token', choice: { id: 'm', revision: 'r' },
  model: 'model', domain: 'model.example' }
const signal = new AbortController().signal
const fetchMock = vi.fn<typeof fetch>()
let root: Root
let activity: ReturnType<typeof createApprovalActivity>
let cache: ReturnType<typeof useGuideCache>
let guide: ReturnType<typeof useLedgerGuide>
let review: ReturnType<typeof useChatGuideReview>

function Probe({ chat }: { chat: boolean }) {
  cache = useGuideCache()
  guide = useLedgerGuide(chat, 'conversation')
  review = useChatGuideReview(chat, 'conversation', guide)
  return null
}

async function open(enabled = true, chat = false, workspace = 'owner') {
  await act(async () => root.render(<ApprovalActivity.Provider value={activity}>
    <GuideCacheProvider key={workspace} enabled={enabled}><Probe chat={chat} /></GuideCacheProvider>
  </ApprovalActivity.Provider>))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.stubGlobal('fetch', fetchMock.mockReset())
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { cookie: 'mcp_csrf=fresh' }))
  vi.stubGlobal('window', Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, setTimeout, clearTimeout }))
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument: document }) as unknown as Element)
  activity = createApprovalActivity()
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('owner guide reading snapshot', () => {
  it('abandons an interrupted refresh when leaving the page and rechecks on return', async () => {
    let memory: ReturnType<typeof useLedgerMemory>
    function ReadingView() {
      memory = useLedgerMemory({ binding })
      return null
    }
    const render = (visible: boolean) => act(async () => root.render(visible ? <ReadingView /> : null))
    let complete!: (response: Response) => void
    fetchMock.mockResolvedValueOnce(Response.json(doc))
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
      .mockResolvedValueOnce(Response.json({ ...doc, text: 'Current' }))

    await render(true)
    expect(memory!.doc?.text).toBe('Example')
    let refreshing!: Promise<void>
    act(() => { refreshing = memory.load() })
    expect(memory!.busy).toBe(true)
    await render(false)
    expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await render(true)
    expect(memory!.busy).toBe(false)
    expect(memory!.doc?.text).toBe('Current')
    await act(async () => {
      complete(Response.json({ ...doc, text: 'Interrupted' }))
      await refreshing
    })
    expect(memory!.doc?.text).toBe('Current')
    expect(memory!.busy).toBe(false)
  })

  it('checks each visit without relying on MCP or a model and drops revoked snapshots', async () => {
    let access!: ReturnType<typeof useGuideAccess>
    let memory: ReturnType<typeof useLedgerMemory> | undefined
    const grant = { kind: 'local', access_id: 'access', management_enabled: true, validation: 'CLEAN',
      guide_binding: binding, csrf_token: 'csrf' }
    function Document() {
      const { guide_binding, validation, csrf_token } = access.ledger!
      memory = useLedgerMemory({ binding: guide_binding!, readOnly: validation !== 'CLEAN', csrf: csrf_token })
      return null
    }
    function Page() {
      access = useGuideAccess(true, null)
      cache = useGuideCache()
      return access.ledger ? <Document /> : null
    }
    const visit = async (result: Response) => {
      fetchMock.mockResolvedValueOnce(result)
      if (!fetchMock.mock.calls.length) fetchMock.mockResolvedValueOnce(Response.json(doc))
      await act(async () => root.render(<GuideCacheProvider enabled><Page /></GuideCacheProvider>))
    }
    const leave = () => act(async () => root.render(<GuideCacheProvider enabled>{null}</GuideCacheProvider>))
    await visit(Response.json(grant))
    expect(memory?.doc?.text).toBe(doc.text)
    expect(memory?.editable).toBe(true)
    await leave()
    await visit(Response.json({ ...grant, validation: 'BALANCE_ERRORS' }))
    expect(memory?.doc?.text).toBe(doc.text)
    expect(memory?.editable).toBe(false)
    await act(async () => memory?.setConfirm(true))
    await act(async () => memory?.clear())
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/workspace/ledger/access', '/api/models/guide/document', '/api/workspace/ledger/access',
    ])
    await leave()
    for (const response of [Response.json({}, { status: 403 }), Response.json({ ...grant, management_enabled: false }),
      Response.json({ ...grant, guide_binding: null }), Response.json({ ...grant, validation: 'UNCHECKED' })]) {
      await visit(response)
      expect(access.ledger).toBeUndefined()
      expect(cache!.read(binding)).toBeUndefined()
      await leave()
    }
    expect(fetchMock).toHaveBeenCalledTimes(7)
  })

  it('ignores late grants and fails closed on a hosted branch mismatch or revoked installation', async () => {
    let access!: ReturnType<typeof useGuideAccess>
    const source: WorkspaceGitHubStatus = {
      workspace: { id: 'one', name: 'Workspace', integration_status: 'ready', integration_status_reason: null },
      repository: { id: 'one', full_name: 'fixture/ledger', default_branch: 'main' },
      github_check: { status: 'healthy', checked_at: null, reason_code: null },
      ledger_snapshot: { setup_status: 'completed', entry_path: 'main.bean', sidecar_main_path: null,
        sidecar_write_dir: null, validation_status: 'valid', validated_revision: null, validated_at: null },
    }
    const grant = { kind: 'github', repository: 'fixture/ledger', branch: 'main', entry_path: 'main.bean',
      management_enabled: true, validation: 'CLEAN', guide_binding: binding }
    function Page({ status }: { status: WorkspaceGitHubStatus }) {
      access = useGuideAccess(false, status)
      return null
    }
    const visit = (status: WorkspaceGitHubStatus) => act(async () => root.render(<Page status={status}/>))
    let complete!: (result: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
      .mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(Response.json(grant))
    await visit(source)
    expect(access.checking).toBe(true)
    await visit({ ...source, repository: { ...source.repository!, default_branch: 'new' } })
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(access.ledger).toBeUndefined()
    await act(async () => complete(Response.json(grant)))
    expect(access.ledger).toBeUndefined()
    await visit(source)
    expect(access.ledger?.guide_binding).toBe(binding)
    await visit({ ...source, github_check: { ...source.github_check!, status: 'app_removed' } })
    expect(access.ledger).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('checks the document binding even with the read cache disabled', async () => {
    let memory!: ReturnType<typeof useLedgerMemory>
    function ReadingView() {
      memory = useLedgerMemory({ binding })
      return null
    }
    fetchMock.mockResolvedValueOnce(Response.json({ ...doc, binding: 'different' }))
    await act(async () => root.render(<ReadingView />))
    expect(memory.doc).toBeUndefined()
    expect(memory.notice).toBe('error')
  })

  it('reuses one document without extending its lifetime or reusing its CSRF token', async () => {
    const store = createGuideCache()
    fetchMock.mockResolvedValueOnce(Response.json(doc))
    await store.load(binding, signal)
    vi.advanceTimersByTime(29_999)
    expect(store.read(binding)).toEqual({ ...doc, csrf_token: 'fresh' })
    expect(store.read('another-grant')).toBeUndefined()
    expect(store.read(undefined)).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1)
    expect(store.read(binding)).toBeUndefined()
  })

  it('forces a fresh check on refresh and fails closed on errors and binding races', async () => {
    const store = createGuideCache()
    fetchMock.mockResolvedValueOnce(Response.json(doc))
      .mockResolvedValueOnce(Response.json({ ...doc, state: 'absent' }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ...doc, binding: 'other' }))
      .mockResolvedValueOnce(Response.json({ ...doc, state: 'rejected' }))
      .mockResolvedValueOnce(Response.json(doc))
    await store.load(binding, signal)
    await store.load(binding, signal)
    expect(store.read(binding)).toMatchObject({ state: 'absent', text: '' })
    await expect(store.load(binding, signal)).rejects.toThrow()
    expect(store.read(binding)).toBeUndefined()
    await expect(store.load(binding, signal)).rejects.toThrow()
    expect(store.read('other')).toBeUndefined()
    await store.load(binding, signal)
    expect(store.read(binding)).toBeUndefined()
    await store.load(undefined, signal)
    expect(store.read(binding)).toBeUndefined()
  })

  it('never restores a snapshot from a late request after a workspace switch or grant revocation', async () => {
    fetchMock.mockImplementation(async () => Response.json(doc))
    await open()
    const old = cache!
    const pending = old.load(binding, signal)
    old.clear()
    await expect(pending).rejects.toThrow()
    expect(old.read(binding)).toBeUndefined()
    await old.load(binding, signal)
    await open(false)
    expect(cache).toBeNull()
    expect(old.read(binding)).toBeUndefined()
    await open()
    await cache!.load(binding, signal)
    await open(true, false, 'next')
    expect(cache!.read(binding)).toBeUndefined()
    expect(old.read(binding)).toBeUndefined()
  })

  it('drops the document on MCP decisions and page exit', async () => {
    fetchMock.mockImplementation(async () => Response.json(doc))
    await open()
    await cache!.load(binding, signal)
    activity.notify({ source: 'mcp', id: 'fixture', origin: 'detail' })
    expect(cache!.read(binding)).toBeUndefined()
    await cache!.load(binding, signal)
    act(() => { window.dispatchEvent(new Event('pagehide')) })
    expect(cache!.read(binding)).toBeUndefined()
  })

  it('invalidates after adoption and undo from the conversation', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(panel))
    await open(true, true)
    act(() => review.receive('conversation', { status: 'pending', review_id: 'suggestion',
      guide: { action: 'add', created: true, deleted: false, after: 'New', old_digest: null, new_digest: 'changed' },
    }, 'request'))
    for (const decision of ['approve', 'undo'] as const) {
      fetchMock.mockResolvedValueOnce(Response.json(doc)).mockResolvedValueOnce(Response.json({ status: 'applied' }))
      await cache!.load(binding, signal)
      expect(cache!.read(binding)).toBeDefined()
      await act(async () => review.decide(decision))
      expect(cache!.read(binding)).toBeUndefined()
    }
    expect(review.event?.status).toBe('undone')
  })
})

describe('guide support in chat', () => {
  it('keeps unsupported workspaces quiet and offers retry on actual failures', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ version: 3, state: 'unsupported', csrf_token: 'token' }))
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json(panel))
    await open(true, true)
    expect(guide).toMatchObject({ unavailable: false, loading: false, client: undefined })
    await act(async () => guide.refresh())
    expect(guide).toMatchObject({ unavailable: true, loading: false, client: undefined })
    await act(async () => guide.refresh())
    expect(guide).toMatchObject({ unavailable: false, client: { binding, choice: panel.choice } })
  })

  it('lets the user continue after a guide timeout without granting access', async () => {
    fetchMock.mockReturnValueOnce(new Promise(() => {}))
    await open(true, true)
    expect(guide.loading).toBe(true)
    act(() => vi.advanceTimersByTime(3500))
    expect(guide).toMatchObject({ unavailable: true, loading: false, client: undefined })
  })
})
