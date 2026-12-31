import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseToolDetail, readToolDetails } from '../src/api/tool-details'
import { ToolPayload } from '../src/components/timeline/ToolPayload'
import { createToolFeed } from '../src/hooks/chat-tool-details'
import { mapChatSnapshot, mapStructuredMessages } from '../src/hooks/chat-utils'
import { processingTracePresentation } from '../src/components/timeline/processing-presentation'
import { ProcessingTrace } from '../src/components/timeline/ProcessingTrace'
import { setOwnerRuntime } from '../src/runtime'

const frame = {
  type: 'tool_detail', version: 1, run_id: 'run', tool_name: 'ledger_accounts',
  outcome: 'returned', truncated: true, start_sequence: 6, end_sequence: 7,
  arguments: { query: '<img src=x>' }, result: { rows: [{ status: 'open' }], total: 1 },
  fallback_text: 'private-probe', content: 'private-probe',
}

describe('chat-only tool details', () => {
  afterEach(() => { setOwnerRuntime(false); vi.unstubAllGlobals() })

  it('renders only the two projected objects as inert text and identifies omissions', () => {
    const call = parseToolDetail(frame)!
    expect(call).not.toHaveProperty('content')
    const html = renderToStaticMarkup(<ToolPayload call={call} />)
    expect(html).toContain('&lt;img src=x&gt;')
    expect(html).toContain('Some fields omitted')
    expect(html).toContain('open')
    expect(html).not.toMatch(/<img|private-probe/)
    const empty = (truncated: boolean) => renderToStaticMarkup(
      <ToolPayload call={{ ...call, arguments: {}, truncated }} />,
    )
    expect(empty(true)).toContain('No visible fields')
    expect(empty(true)).not.toContain('No arguments')
    expect(empty(false)).toContain('No arguments')
  })

  it('rejects invalid envelopes, workflow confusion and unsupported event versions', () => {
    for (const bad of [{ version: 2 }, { type: 'activity' }, { outcome: 'unknown' }, { arguments: [] },
      { result: null }, { end_sequence: 6 }, { start_sequence: 0 }, { workflow_id: 'other' },
      { tool_name: 'prepare_change_set' }, { tool_name: 'prepare_change_set', outcome: 'approval_required' }]) {
      expect(parseToolDetail({ ...frame, ...bad })).toBeNull()
    }
  })

  it('isolates live calls by chat, deduplicates replayed frames and clears them on navigation', () => {
    const feed = createToolFeed()
    const changed = vi.fn()
    const unsubscribe = feed.subscribe(changed)
    feed.record('chat', frame)
    feed.record('chat', frame)
    feed.record('elsewhere', { ...frame, run_id: 'run-2' })
    expect(changed).toHaveBeenCalledTimes(1)
    expect(feed.get('chat', 'run')).toHaveLength(1)
    expect(feed.get('elsewhere', 'run')).toEqual([])
    expect(feed.get('chat', 'run-2')).toEqual([])
    unsubscribe()
    feed.clear()
    expect(feed.get('chat', 'run')).toEqual([])
    expect(changed).toHaveBeenCalledTimes(1)
    feed.record('elsewhere', frame)
    for (let i = 0; i < 20; i++) feed.record('elsewhere', { ...frame, run_id: `recent-${i}` })
    expect(feed.get('elsewhere', 'run')).toEqual([])
  })

  it('requests retained calls only from the owner endpoint for the exact run', async () => {
    const signal = new AbortController().signal
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ run_id: 'run',
      tool_details: [frame, { ...frame, run_id: 'unrelated' }] }))
      .mockResolvedValueOnce(Response.json({ run_id: 'unrelated', tool_details: [frame] }))
    vi.stubGlobal('fetch', fetch)
    expect(await readToolDetails('chat', 'run', signal)).toEqual([])
    setOwnerRuntime(true)
    expect(await readToolDetails('chat/invalid', 'run', signal)).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
    expect(await readToolDetails('chat', 'run', signal)).toEqual([parseToolDetail(frame)])
    expect(fetch).toHaveBeenCalledWith('/api/conversations/chat/runs/run/tool-details',
      expect.objectContaining({ credentials: 'include', cache: 'no-store', signal }))
    await expect(readToolDetails('chat', 'run', signal)).rejects.toThrow('Invalid tool history')
  })

  it('can open an older assistant turn with no recent run or remaining message body', () => {
    const retained = {
      id: 'm', role: 'assistant' as const, conversation_id: 'chat', content: null, blocks: [],
      sequence: 1, source: null, created_at: '', updated_at: '',
      stored_tool_run: { id: 'run', workflow_id: 'flow', status: 'succeeded' as const },
    }
    const [row] = mapStructuredMessages('chat', [retained], false)
    const closed = renderToStaticMarkup(<ProcessingTrace message={row} />)
    expect(closed).toContain('Tool calls')
    expect(closed).not.toContain('ledger_accounts')
    const call = parseToolDetail(frame)!
    const opened = processingTracePresentation(row, [call, { ...call, run_id: 'other' }])
    expect(opened?.steps.map(step => step.detail)).toEqual([call])
    expect(mapStructuredMessages('another', [retained], false)[0].storedToolRun).toBeUndefined()
    expect(mapStructuredMessages('chat', [{ ...retained, role: 'user' }], false)[0].storedToolRun).toBeUndefined()
  })

  it('keeps only matching older tool locators through decision and stream snapshots', () => {
    const rows = Array.from({ length: 23 }, (_, i) => ({
      id: `m${i}`, role: 'assistant' as const, conversation_id: 'chat', content: null, blocks: [],
      sequence: i + 1, source: null, created_at: '', updated_at: '',
    }))
    const stored = { id: 'old', workflow_id: null, status: 'succeeded' as const }
    const previous = mapStructuredMessages('chat', [{ ...rows[0], stored_tool_run: stored }], false)
    const current = { structured_messages: rows }
    const resolved = mapChatSnapshot('chat', current, false, previous)
    expect(resolved[0].storedToolRun).toEqual(previous[0].storedToolRun)
    expect(mapChatSnapshot('chat', current, false, resolved)[0].storedToolRun).toEqual(previous[0].storedToolRun)
    expect(resolved.slice(1).some(row => row.storedToolRun)).toBe(false)
    expect(mapChatSnapshot('chat', current, false)[0].storedToolRun).toBeUndefined()
    const foreign = { structured_messages: [{ ...rows[0], conversation_id: 'another' }] }
    expect(mapChatSnapshot('chat', foreign, false, previous)[0].storedToolRun).toBeUndefined()
    expect(mapChatSnapshot('another', foreign, false, previous)[0].storedToolRun).toBeUndefined()
    const replaced = { structured_messages: [{ ...rows[0], stored_tool_run: { ...stored, id: 'new' } }] }
    expect(mapChatSnapshot('chat', replaced, false, previous)[0].storedToolRun?.id).toBe('new')
  })
})
