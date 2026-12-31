import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalItem, ApprovalSource, ChatApproval } from '../src/api/contracts/approvals'
import { getApprovalList, getApprovalSummary, getChatApproval } from '../src/api/approvals'
import { confirmWorkflowPendingActions, discardWorkflowPendingActions, requestWorkflowPendingActionChanges } from '../src/api/pending-actions'
import { ApprovalActivity, createApprovalActivity } from '../src/hooks/useApprovalActivity'
import { useApprovalDetail } from '../src/hooks/useApprovalDetail'
import { createApprovalGuard, useApprovalSummary, type AcceptScope } from '../src/hooks/useApprovalSummary'
import { useConversationList } from '../src/hooks/useConversationList'
import { ApprovalBadge, approvalLabel } from '../src/components/ApprovalIndicator'
import { approvalPath, parseAppRoute, workspaceRouteRedirect } from '../src/app-navigation'

const fetchMock = vi.fn()
const now = '2026-03-26T14:00:00Z'
const expires = '2026-03-26T14:20:00Z'
const scope = { repository_id: 'test', branch: 'test', revision: 'access-1' }
const base = { status: 'ok' as const, now, request_id: 'mock-request', scope }
const target = { repository_id: 'test', branch: 'test', base_head_sha: 'a'.repeat(40) }
const review = {
  validation: { status: 'validated' }, target_files: ['fixture.bean'], impact: {},
  operations: [{ type: 'insert', kind: 'transaction', diff: 'example' }], diff: 'example',
}
const mcp = { id: 'mcp-1', action_type: 'change_set', target, created_at: now, expires_at: expires, review }
const item: ApprovalItem = {
  id: 'flow-1', source: 'chat', state: 'active', kind: 'change_set', counts: null,
  created_at: now, updated_at: now, expires_at: expires, conversation_id: 'conversation', source_name: 'Fixture',
}
const member = (id: string) => ({
  id, workflow_id: item.id, conversation_id: item.conversation_id, state: 'active',
  payload_digest: id + '-proof', failure_code: null, reconciliation_required: false, result_receipt: null,
  display_summary: { kind: 'change_set_preview', review },
})
const chat: ChatApproval = { ...base, item, target, csrf_token: 'original', actions: [member('first'), member('second')] }
const summary = { ...base, sources: ['chat', 'mcp'] as ApprovalSource[], pending_count: 2,
  reconciliation_count: 0, next_expiry: expires, unavailable_sources: [] as ApprovalSource[] }
const json = (body: unknown, status = 200) => Response.json(body, { status })
const proposal = (status: string) => json({ ...base, csrf_token: 'original', proposal: { ...mcp, status } })

let root: Root
let view: ReturnType<typeof useApprovalDetail>
let badge: ReturnType<typeof useApprovalSummary>
const navigation = vi.fn()
let activity: ReturnType<typeof createApprovalActivity>

function Detail({ source, id, accept }: { source: ApprovalSource; id: string; accept?: AcceptScope }) {
  view = useApprovalDetail(source, id, navigation, accept)
  return null
}

async function open(source: ApprovalSource, id: string) {
  await act(async () => root.render(<ApprovalActivity.Provider value={activity}>
    <Detail source={source} id={id} key={source + id} />
  </ApprovalActivity.Provider>))
}

function Summary({ scope, accept }: { scope: string | null; accept?: AcceptScope }) {
  badge = useApprovalSummary(scope, false, accept)
  return null
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  // Service time is authoritative even when the device clock is wrong.
  vi.setSystemTime(new Date('2027-01-01T10:00:00Z'))
  fetchMock.mockReset()
  navigation.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, cookie: 'mcp_csrf=current' }))
  vi.stubGlobal('window', Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, setTimeout, clearTimeout }))
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument: document })
  root = createRoot(container as unknown as Element)
  activity = createApprovalActivity()
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('authenticated approval discovery', () => {
  it.each([{ repository_id: 'other' }, { branch: 'another' }, { revision: 'access-2' }])(
    'rejects stale results after a scope switch, even when only the grant changed (%o)', async patch => {
      const reset = vi.fn()
      const guard = createApprovalGuard('test', 'test', reset)
      const next = { ...scope, ...patch }
      fetchMock.mockResolvedValueOnce(json(summary)).mockResolvedValueOnce(json({ ...summary, scope: next }))
      await act(async () => root.render(<Summary scope="binding" accept={guard} />))
      expect(badge?.summary?.scope).toEqual(scope)
      act(() => {
        Object.assign(document, { hidden: true })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(badge?.summary).toBeUndefined()
      await act(async () => {
        Object.assign(document, { hidden: false })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(reset).toHaveBeenCalledExactlyOnceWith(next)
      expect(badge?.summary).toBeNull()
      expect(guard(scope)).toBe(false)
      expect(guard(next)).toBe(false)
      expect(reset).toHaveBeenCalledOnce()
    })

  it('refuses mismatched details and does not offer actions before the workspace is rechecked', async () => {
    const reset = vi.fn()
    const guard = createApprovalGuard('test', 'test', reset)
    expect(guard(scope)).toBe(true)
    fetchMock.mockResolvedValueOnce(json({ ...chat, scope: { ...scope, revision: 'new-grant' } }))
    await act(async () => root.render(<Detail source="chat" id={item.id} accept={guard} />))
    expect(view.ready).toBe(false)
    expect(view.detail).toBeUndefined()
    expect(reset).toHaveBeenCalledOnce()
    await act(async () => view.resolve('approve'))
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('requires independently verifiable scopes for lists and chat details', async () => {
    const signal = new AbortController().signal
    fetchMock.mockResolvedValueOnce(json({ ...summary, scope: undefined }))
      .mockResolvedValueOnce(json({ ...base, scope: { ...scope, revision: '' }, items: [], total: 0 }))
      .mockResolvedValueOnce(json({ ...chat, target: { ...target, repository_id: 'another' } }))
    await expect(getApprovalSummary(signal)).rejects.toThrow()
    await expect(getApprovalList('pending', 'all', null, signal)).rejects.toThrow()
    await expect(getChatApproval(item.id, signal)).rejects.toThrow()
  })

  it('routes by complete source and identity through setup, preserving only valid IDs', () => {
    for (const source of ['chat', 'mcp'] as const) {
      const route = parseAppRoute(approvalPath(source, 'same-id'))
      expect(route).toEqual({ kind: 'approval', source, id: 'same-id' })
      expect(workspaceRouteRedirect(route, 'setting_up')).toBeNull()
    }
    expect(parseAppRoute('/approvals').kind).toBe('approvals')
    expect(parseAppRoute('/approvals/chat/not%2Fan-id').kind).toBe('overview')
    expect(parseAppRoute('/approvals/chat/' + 'a'.repeat(161)).kind).toBe('overview')
    expect(parseAppRoute('/approvals/unknown/abc').kind).toBe('overview')
  })

  it('uses only bounded, uncacheable metadata reads and preserves partial results', async () => {
    const signal = new AbortController().signal
    fetchMock.mockResolvedValueOnce(json({ ...summary, pending_count: null, unavailable_sources: ['mcp'] }))
      .mockResolvedValueOnce(json({ ...base, items: [item], total: null, next_cursor: null, unavailable_sources: ['mcp'] }))
    expect((await getApprovalSummary(signal)).pending_count).toBeNull()
    const result = await getApprovalList('pending', 'all', 'cursor-value', signal)
    expect(result.items).toEqual([item])
    expect(result.total).toBeNull()
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/approvals/summary', '/api/approvals?section=pending&source=all&limit=10&cursor=cursor-value',
    ])
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toMatchObject({ signal, credentials: 'include', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
    }
  })

  it('omits empty badges, marks unavailable totals, and keeps reconciling outcomes separate', () => {
    const props = { visible: true, refreshing: false, refresh: vi.fn(), revision: 0 }
    const empty = { ...summary, pending_count: 0 }
    expect(renderToStaticMarkup(<ApprovalBadge {...props} summary={empty} />)).toBe('')
    expect(renderToStaticMarkup(<ApprovalBadge {...props} summary={null} />)).toContain('?')
    expect(approvalLabel({ ...props, summary: { ...empty, reconciliation_count: 1 } })).toContain('1 to verify')
    expect(approvalLabel({ ...props, summary: { ...empty, reconciliation_count: 1 } })).not.toContain('pending')
  })

  it('coalesces visible refreshes, stops while hidden and rejects a late response from an old binding', async () => {
    const previous = Promise.withResolvers<Response>()
    fetchMock.mockReturnValueOnce(previous.promise)
      .mockImplementation(() => Promise.resolve(json(summary)))
    await act(async () => root.render(<Summary scope="old" />))
    await act(async () => root.render(<Summary scope="new" />))
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
    await act(async () => previous.resolve(json({ ...summary, pending_count: 99 })))
    expect(badge?.summary?.pending_count).toBe(2)
    act(() => { badge?.refresh(); badge?.refresh() })
    await act(async () => { await vi.advanceTimersByTimeAsync(70) })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await act(async () => {
      Object.assign(document, { hidden: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await act(async () => {
      Object.assign(document, { hidden: false })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    await act(async () => root.render(<Summary scope={null} />))
    expect(badge).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('one decision per visible proposal', () => {
  it('rejects mismatched workflow, conversation or duplicate member identity', async () => {
    const signal = new AbortController().signal
    for (const actions of [[{ ...member('first'), workflow_id: 'other' }],
      [{ ...member('first'), conversation_id: 'other' }], [member('same'), member('same')]]) {
      fetchMock.mockResolvedValueOnce(json({ ...chat, actions }))
      await expect(getChatApproval(item.id, signal)).rejects.toThrow('Invalid chat approval')
    }
  })

  it('sends exact reviewed members, fresh cookie proof and no preview on every batch action', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ status: 'ok' })))
    await confirmWorkflowPendingActions(item.id, 'request', chat.actions)
    await discardWorkflowPendingActions(item.id, 'request', chat.actions)
    await requestWorkflowPendingActionChanges(item.id, 'revise', 'request', chat.actions)
    for (const [index, [path, init]] of fetchMock.mock.calls.entries()) {
      expect(path).toBe('/api/workflows/flow-1/' + ['confirm-all', 'discard-all', 'request-changes-all'][index])
      expect(init.headers['X-CSRF-Token']).toBe('current')
      expect(JSON.parse(init.body)).toEqual({
        idempotency_key: 'request', ...(index === 2 ? { instructions: 'revise' } : {}),
        reviewed_members: [{ id: 'first', payload_digest: 'first-proof' }, { id: 'second', payload_digest: 'second-proof' }],
      })
    }
    await expect(confirmWorkflowPendingActions(item.id, 'request', [member('first'), member('first')])).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('locks both entry points and reads the exact chat outcome without sending a chat prompt', async () => {
    const decision = Promise.withResolvers<Response>()
    fetchMock.mockResolvedValueOnce(json(chat)).mockReturnValueOnce(decision.promise)
      .mockResolvedValueOnce(json({ ...chat, item: { ...item, state: 'partial' } }))
    await open('chat', item.id)
    expect(view.ready).toBe(true)
    let pending!: Promise<void>
    act(() => {
      pending = view.resolve('approve')
      void view.resolve('reject')
    })
    expect(view.busy).toBe(true)
    expect(activity.begin({ source: 'chat', origin: 'inline', id: item.id })).toBeNull()
    await act(async () => {
      decision.resolve(json({ status: 'partial' }))
      await pending
    })
    expect(view.state).toBe('partial')
    expect(view.ready).toBe(false)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/approvals/chat/flow-1', '/api/workflows/flow-1/confirm-all', '/api/approvals/chat/flow-1',
    ])
  })

  it('uses the single action id even when the exact workflow is different', async () => {
    fetchMock.mockResolvedValueOnce(json({ ...chat, actions: [member('one')] }))
      .mockResolvedValueOnce(json({ status: 'discarded' }))
      .mockResolvedValueOnce(json({ ...chat, item: { ...item, state: 'rejected' } }))
    await open('chat', item.id)
    await act(async () => view.resolve('reject'))
    expect(fetchMock.mock.calls[1][0]).toBe('/api/pending-actions/one/discard')
    expect(Object.keys(JSON.parse(fetchMock.mock.calls[1][1].body))).toEqual(['idempotency_key'])
    expect(view.state).toBe('rejected')
  })

  it.each(['same', 'grant', 'one-published', 'uncertain'])(
    'keeps dismissed chat content only after a complete, verified rejection (%s)', async variant => {
      const actions = chat.actions.map(action => ({ ...action, state: 'discarded', display_summary: {} }))
      if (variant === 'one-published') actions[1].state = 'confirmed'
      if (variant === 'uncertain') actions[0].reconciliation_required = true
      const dismissed = { ...chat, item: { ...item, state: 'rejected' }, actions,
        scope: variant === 'grant' ? { ...scope, revision: 'new-grant' } : scope }
      fetchMock.mockResolvedValueOnce(json(chat)).mockResolvedValueOnce(json({ status: 'discarded' }))
        .mockResolvedValueOnce(json(dismissed))
      await open('chat', item.id)
      await act(async () => view.resolve('reject'))
      expect(view.state).toBe('rejected')
      expect(view.ready).toBe(false)
      expect(view.detail?.reviewed).toEqual(variant === 'same' ? [review, review] : undefined)
      expect(fetchMock.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1)
    })

  it.each(['same', 'unverified', 'changed'])('checks the MCP grant again after rejection (%s)', async variant => {
    const active = { ...mcp, status: 'active', target: { ...target, config_revision: 'config' },
      digest: 'exact', review_revision: 'grant' }
    const dismissed = { ...active, review: null, status: 'rejected',
      review_revision: variant === 'same' ? 'grant' : variant === 'unverified' ? null : 'new' }
    fetchMock.mockResolvedValueOnce(json({ ...base, csrf_token: 'csrf', proposal: active }))
      .mockResolvedValueOnce(json({ ...base, proposal: dismissed }))
    await open('mcp', mcp.id)
    await act(async () => view.resolve('reject'))
    expect(view.state).toBe('rejected')
    expect(view.ready).toBe(false)
    expect(view.undoable).toBe(false)
    expect(view.detail?.reviewed).toEqual(variant === 'same' ? [review] : undefined)
    expect(view.proposal?.review).toBeNull()
  })

  it('does not trust stale reads when switching source with the same id', async () => {
    const previous = Promise.withResolvers<Response>()
    fetchMock.mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(json({ ...base, proposal: { ...mcp, id: item.id, status: 'active' }, csrf_token: 'csrf' }))
    await open('chat', item.id)
    await open('mcp', item.id)
    await act(async () => previous.resolve(json(chat)))
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
    expect(view.chat).toBeUndefined()
    expect(view.proposal?.id).toBe(item.id)
  })

  it('treats a lost response as a status read, never as Git uncertainty or a replay', async () => {
    fetchMock.mockResolvedValueOnce(proposal('active')).mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(proposal('queued')).mockResolvedValueOnce(proposal('succeeded'))
    await open('mcp', mcp.id)
    await act(async () => view.resolve('approve'))
    expect(view.state).toBe('queued')
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(view.state).toBe('succeeded')
    expect(view.ready).toBe(false)
    expect(fetchMock.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('requires an authenticated status refresh after a double network failure', async () => {
    fetchMock.mockResolvedValueOnce(proposal('active')).mockRejectedValueOnce(new TypeError())
      .mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(proposal('reconciliation_required'))
    await open('mcp', mcp.id)
    await act(async () => view.resolve('approve'))
    expect(view.state).toBe('unknown')
    expect(view.proposal).toBeUndefined()
    expect(view.lost).toBe(true)
    await act(async () => view.resolve('approve'))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    act(() => view.retry())
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(view.state).toBe('reconciliation_required')
    expect(view.ready).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops at expiry even without further user input', async () => {
    fetchMock.mockResolvedValueOnce(proposal('active')).mockResolvedValueOnce(proposal('expired'))
    await open('mcp', mcp.id)
    expect(view.ready).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_201_000) })
    expect(view.state).toBe('expired')
    expect(view.ready).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the active review mounted while rechecking focus, without allowing a decision', async () => {
    const update = Promise.withResolvers<Response>()
    fetchMock.mockResolvedValueOnce(json(chat)).mockReturnValueOnce(update.promise)
    await open('chat', item.id)
    const original = view.detail
    await act(async () => {
      // Initial visibility restoration coalesces the first 250ms of focus events.
      await vi.advanceTimersByTimeAsync(300)
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(view.loading).toBe(true)
    expect(view.detail).toBe(original)
    await act(async () => view.resolve('approve'))
    expect(fetchMock.mock.calls).toHaveLength(2)
    await act(async () => update.resolve(json({}, 403)))
    expect(view.detail).toBeUndefined()
    expect(view.ready).toBe(false)
  })

  it('retains the chat preview as display data only on a matching publication', async () => {
    const published = { ...chat, item: { ...item, state: 'published' },
      actions: chat.actions.map(action => ({ ...action, state: 'applied', display_summary: {} })) }
    fetchMock.mockResolvedValueOnce(json(chat)).mockResolvedValueOnce(json({ status: 'ok' }))
      .mockResolvedValueOnce(json(published)).mockResolvedValueOnce(json(published))
    await open('chat', item.id)
    await act(async () => view.resolve('approve'))
    expect(view.state).toBe('succeeded')
    expect(view.ready).toBe(false)
    expect(view.detail?.reviewed).toEqual([review, review])
    expect(view.chat?.actions[0].display_summary).toEqual({})
    act(() => {
      Object.assign(document, { hidden: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(view.detail).toBeUndefined()
    await act(async () => {
      Object.assign(document, { hidden: false })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(view.state).toBe('succeeded')
    expect(view.detail?.reviewed).toBeUndefined()
  })

  it.each(['grant', 'digest', 'branch', 'members', 'conversation', 'uncertain', 'partial'])(
    'does not carry chat changes across a different %s or ambiguous outcome', async mismatch => {
      const state = mismatch === 'partial' ? 'partial' : mismatch === 'uncertain' ? 'reconciliation_required' : 'published'
      const published = {
        ...chat, item: { ...item, state }, actions: chat.actions.map(action => ({ ...action, state: 'applied', display_summary: {} })),
        scope: { ...scope }, target: { ...target },
      }
      if (mismatch === 'grant') published.scope.revision = 'access-2'
      if (mismatch === 'digest') published.actions[1].payload_digest = 'new-proof'
      if (mismatch === 'branch') published.target.branch = published.scope.branch = 'other'
      if (mismatch === 'members') published.actions.pop()
      if (mismatch === 'conversation') {
        published.item.conversation_id = 'other'
        published.actions.forEach(action => { action.conversation_id = 'other' })
      }
      fetchMock.mockResolvedValueOnce(json(chat)).mockResolvedValueOnce(json({ status: 'ok' }))
        .mockResolvedValueOnce(json(published))
      await open('chat', item.id)
      await act(async () => view.resolve('approve'))
      expect(view.detail).toBeDefined()
      expect(view.detail?.reviewed).toBeUndefined()
      expect(view.ready).toBe(false)
    })

  it('carries MCP changes from a queue to the receipt and drops them on a new config', async () => {
    const revision = 'rev-one'
    const mcpResult = (status: string, config_revision = revision) => json({ ...base, csrf_token: 'csrf',
      proposal: { ...mcp, status, target: { ...target, config_revision }, digest: 'exact', review_revision: 'grant',
        review: status === 'active' ? review : null } })
    fetchMock.mockResolvedValueOnce(mcpResult('active')).mockResolvedValueOnce(mcpResult('queued'))
      .mockResolvedValueOnce(mcpResult('succeeded')).mockResolvedValueOnce(mcpResult('succeeded', 'other'))
    await open('mcp', mcp.id)
    await act(async () => view.resolve('approve'))
    expect(view.state).toBe('queued')
    expect(view.detail?.reviewed).toEqual([review])
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(view.state).toBe('succeeded')
    expect(view.detail?.reviewed).toEqual([review])
    expect(view.proposal?.review).toBeNull()
    act(() => view.retry())
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(view.detail?.reviewed).toBeUndefined()
    expect(fetchMock.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1)
  })

  it.each(['replacement', null, undefined])('drops the MCP preview and undo after a grant change (%s)', async revision => {
    const guideReview = { validation: { status: 'CLEAN' }, diff: '+ example',
      guide: { action: 'add', created: true, deleted: false, after: 'example' } }
    const result = (status: string, review_revision?: string | null) => json({ ...base, csrf_token: 'csrf',
      proposal: { ...mcp, status, target: { ...target, config_revision: 'same' }, action_type: 'guide_change',
        digest: 'exact', review_revision, review: status === 'active' ? guideReview : null } })
    fetchMock.mockResolvedValueOnce(result('active', 'grant')).mockResolvedValueOnce(result('succeeded', 'grant'))
      .mockResolvedValueOnce(result('succeeded', revision))
    await open('mcp', mcp.id)
    await act(async () => view.resolve('approve'))
    expect(view.detail?.reviewed).toEqual([guideReview])
    expect(view.undoable).toBe(true)
    act(() => view.retry())
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(view.state).toBe('succeeded')
    expect(view.detail?.reviewed).toBeUndefined()
    expect(view.undoable).toBe(false)
    await act(async () => view.resolve('undo'))
    expect(fetchMock.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1)
  })

  it('notifies the workspace when a delayed MCP publication or a post-approval run settles', async () => {
    const changed = vi.fn()
    activity.subscribe(changed)
    fetchMock.mockResolvedValueOnce(proposal('queued')).mockResolvedValueOnce(proposal('succeeded'))
    await open('mcp', mcp.id)
    await act(async () => { await vi.advanceTimersByTimeAsync(2600) })
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ source: 'mcp', id: mcp.id, origin: 'status' }))
    changed.mockClear()
    fetchMock.mockResolvedValueOnce(json({ ...chat, item: { ...item, state: 'published', run_state: 'processing' } }))
      .mockResolvedValueOnce(json({ ...chat, item: { ...item, state: 'published', run_state: null } }))
    await open('chat', item.id)
    await act(async () => { await vi.advanceTimersByTimeAsync(2600) })
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ source: 'chat', id: item.id, origin: 'status' }))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('removes review access on hide and requires a fresh read before showing it again', async () => {
    fetchMock.mockResolvedValueOnce(proposal('active')).mockResolvedValueOnce(json({}, 403))
    await open('mcp', mcp.id)
    expect(view.ready).toBe(true)
    const hide = (hidden: boolean) => {
      Object.assign(document, { hidden })
      document.dispatchEvent(new Event('visibilitychange'))
    }
    act(() => hide(true))
    expect(view.detail).toBeUndefined()
    expect(view.ready).toBe(false)
    await act(async () => hide(false))
    expect(view.detail).toBeUndefined()
    expect(view.ready).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
describe('sidebar review badges outside the current conversation', () => {
  let sidebar: ReturnType<typeof useConversationList>
  let state: { marker: string | null; pending: string; expiry?: string; fail?: boolean }
  const batches = vi.fn()
  function Workspace({ user }: { user: string }) {
    badge = useApprovalSummary(user, false)
    sidebar = useConversationList(user, 'unrelated', 0, badge?.summary)
    return null
  }
  async function render(user = 'owner') {
    await act(async () => root.render(<Workspace user={user} />))
  }
  async function refresh() {
    act(() => badge?.refresh())
    await act(async () => { await vi.advanceTimersByTimeAsync(70) })
  }
  const counts = () => sidebar.conversations.map(row => row.pending_action_count)
  beforeEach(() => {
    batches.mockClear()
    state = { marker: '1:one', pending: 'A' }
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/approvals/summary') return json({
        ...summary, chat_revision: state.marker, pending_count: state.pending ? 1 : 0, next_expiry: state.expiry ?? null,
      })
      if (path !== '/api/conversations') throw new Error('unexpected per-chat request')
      batches()
      if (state.fail) throw new Error('network')
      return json(['A', 'B'].map(id => ({ id, name: id, pending_action_count: id === state.pending ? 1 : 0 })))
    })
  })

  it('updates another conversation at expiry but never reloads unchanged lists on the minute', async () => {
    state.expiry = new Date(Date.parse(now) + 1000).toISOString()
    await render()
    expect(counts()).toEqual([1, 0])
    expect(batches).toHaveBeenCalledOnce()
    state = { marker: '0:0', pending: '' }
    await act(async () => { await vi.advanceTimersByTimeAsync(1200) })
    expect(counts()).toEqual([0, 0])
    expect(batches).toHaveBeenCalledTimes(2)
    for (let n = 0; n < 2; n++) await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
    expect(batches).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls.every(([path]) => ['/api/approvals/summary', '/api/conversations'].includes(path))).toBe(true)
  })

  it('retains the baseline through hidden and unavailable summaries when the total stays constant', async () => {
    await render()
    await act(async () => {
      Object.assign(document, { hidden: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    state = { marker: null, pending: 'B' }
    await act(async () => {
      Object.assign(document, { hidden: false })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(batches).toHaveBeenCalledOnce()
    state.marker = '1:two'
    await refresh()
    expect(counts()).toEqual([0, 1])
    expect(batches).toHaveBeenCalledTimes(2)
    await render('another')
    expect(batches).toHaveBeenCalledTimes(3)
  })

  it('reads a local decision once, then retries a failed external update on the next successful summary', async () => {
    await render()
    state = { marker: '0:0', pending: '' }
    await act(async () => sidebar.refreshBadges())
    await refresh()
    expect(batches).toHaveBeenCalledTimes(2)
    state = { marker: '1:three', pending: 'B', fail: true }
    await refresh()
    expect(counts()).toEqual([0, 0])
    expect(batches).toHaveBeenCalledTimes(3)
    state.fail = false
    await refresh()
    expect(counts()).toEqual([0, 1])
    await refresh()
    expect(batches).toHaveBeenCalledTimes(4)
  })
})
