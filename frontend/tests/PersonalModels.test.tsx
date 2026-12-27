import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseAppRoute } from '../src/app-navigation'
import { getWorkspaceCapabilities } from '../src/api/app'
import { streamChat } from '../src/api/chat'
import { triggerCacheWarmup } from '../src/api/cache-warmup'
import { modelError, changeModel, getModels, modelSelection, type ModelChoice, type ModelSettings } from '../src/api/models'
import { ModelControls } from '../src/components/ModelControls'
import { ModelKeyForm } from '../src/components/ModelKeyForm'
import { ModelSettingsContent } from '../src/components/ModelSettingsPage'
import { loadMessages, saveMessages, savePendingRequest } from '../src/hooks/useChatCache'
import { setOwnerRuntime } from '../src/runtime'
import { DiffBlock } from '../src/components/timeline/ReviewArtifact'
import { TimelineMessage } from '../src/components/timeline/TimelineMessage'
import { mapStructuredMessages } from '../src/hooks/chat-utils'

const personal: ModelChoice = { id: 'one', provider: 'example', model: 'Example 1', source: 'personal', domain: 'model.invalid', available: true }
const builtin: ModelChoice = { ...personal, id: 'two', source: 'builtin', domain: 'builtin.invalid' }
const settings: ModelSettings = {
  catalog: [personal], csrf_token: 'csrf-fixture', personal: { ...personal, version: 'v1' },
  choices: [personal, builtin], default_id: builtin.id, selected: personal, revision: 'r1', can_manage: true,
}
const signal = new AbortController().signal

afterEach(() => {
  setOwnerRuntime(false)
  vi.unstubAllGlobals()
})

describe('model settings', () => {
  it('stops sends and identifies uncertain publication without blocking key management', () => {
    const state = { ...settings, publication_pending: true }
    expect(modelSelection(state, 'a')).toBeUndefined()
    expect(modelSelection(state, null)).toBeUndefined()
    const html = renderToStaticMarkup(<ModelControls conversationId="a" settings={state}
      busy={false} attachments={false} onRefresh={vi.fn()} onManage={vi.fn()} />)
    expect(html).toContain('Check Git history')
    expect(html).toContain('Models &amp; keys')
    expect(modelError('model_text_attachments_only')).toContain('Remove images')
  })

  it('labels each changed file and keeps Git metadata separate from edits', () => {
    const diff = [
      'diff --git a/new.bean b/new.bean', 'new file mode 100644', '--- /dev/null', '+++ b/new.bean',
      '@@ -0,0 +1 @@', '+; file content',
      'diff --git a/main.bean b/main.bean', '--- a/main.bean', '+++ b/main.bean',
      '@@ -1 +1 @@', '-old', '+changed',
    ].join('\n')
    const html = renderToStaticMarkup(<DiffBlock content={diff} />)
    expect(html).toContain('<summary>new.bean</summary>')
    expect(html).toContain('<summary>main.bean</summary>')
    expect(html).toContain('--- /dev/null')
    expect(html.match(/diff-line--add/g)).toHaveLength(2)
    expect(html.match(/diff-line--remove/g)).toHaveLength(1)
  })

  it('joins live change sets to matching preview references without copying the diff into history', () => {
    const ref = { id: 'action', action_type: 'change_set', state: 'active', display_summary: {} }
    const live = { ...ref, display_summary: { kind: 'change_set_preview', diff: '@@ -1 +1 @@\n-previous\n+reviewed' } }
    const item = {
      id: 'message', conversation_id: 'a', sequence: 1, role: 'assistant' as const, content: 'Preview',
      blocks: [{ id: 'block', type: 'pending_action_summary' as const, text: 'Review ledger change set', pending_action: ref }],
      source: 'agent' as const, created_at: '2026-01-01', updated_at: '2026-01-01',
    }
    const render = (active: boolean) => {
      const [message] = mapStructuredMessages('a', [item], active, [], active ? [live] : [])
      return renderToStaticMarkup(<TimelineMessage message={message} />)
    }
    expect(render(true)).toContain('reviewed')
    expect(render(true)).toContain('diff-line--add')
    expect(ref.display_summary).toEqual({})
    expect(render(false)).not.toContain('diff-line--add')
  })

  it('maps private stream failures to the same recovery advice as validation', () => {
    expect(modelError('MODEL_AUTH_FAILED')).toBe(modelError('model_unauthorized'))
    expect(modelError('MODEL_RATE_LIMITED')).toBe(modelError('model_quota'))
    expect(modelError('MODEL_TIMEOUT')).toBe(modelError('model_timeout'))
    expect(modelError('MODEL_UNAVAILABLE')).toBe(modelError('model_unavailable'))
  })
  it('keeps new chats separate from existing and revoked selections', () => {
    expect(parseAppRoute('/models')).toEqual({ kind: 'models' })
    expect(modelSelection(settings, null)).toEqual({ id: 'two', revision: 'r1' })
    expect(modelSelection(settings, 'a')).toEqual({ id: 'one', revision: 'r1' })
    expect(modelSelection({ ...settings, selected: null }, 'a')).toBeUndefined()
    expect(modelSelection({ ...settings, selected: { ...personal, available: false } }, 'a')).toBeUndefined()
    expect(modelSelection({ ...settings, default_id: null }, null)).toBeUndefined()
    expect(modelSelection(null, 'a')).toBeUndefined()
  })

  it('uses the owner capability without exposing hosted cache, attachments or inspector', async () => {
    const data = {
      hasModelSettings: true, canManageModels: true, canCreateConversation: true, canReadConversations: true,
      hasBuiltinModel: false, canManageConnections: true, canApprove: true, enableChatAttachments: true, showContextInspector: true,
    }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(data))
      .mockResolvedValueOnce(Response.json({ ...data, canCreateConversation: false }))
      .mockResolvedValueOnce(Response.json({ ...data, hasModelSettings: 'false' }))
    const storage = { getItem: vi.fn(), setItem: vi.fn() }
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('fetch', fetch)
    expect(await getWorkspaceCapabilities(true, signal)).toEqual({ ...data, enableChatAttachments: false, showContextInspector: false })
    expect(await getWorkspaceCapabilities(true, signal)).toMatchObject({ canReadConversations: true, canCreateConversation: false })
    await expect(getWorkspaceCapabilities(true, signal)).rejects.toThrow()
    setOwnerRuntime(true)
    triggerCacheWarmup()
    saveMessages('a', [])
    savePendingRequest('a', 'r')
    expect(loadMessages('a')).toEqual([])
    expect(storage.setItem).not.toHaveBeenCalled()
    expect(storage.getItem).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('uses scoped metadata, a one-time proof and version guards without showing model service errors', async () => {
    const sample = 'test-fixture'
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(settings))
      .mockResolvedValueOnce(Response.json({ proof: 'proof' }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ code: 'model_conflict', message: sample }, { status: 409 }))
    vi.stubGlobal('fetch', fetch)
    const { csrf_token } = await getModels('a/b', signal)
    expect(fetch.mock.calls[0][0]).toBe('/api/models?conversation_id=a%2Fb')
    const input = { model: personal.model, provider: personal.provider, key: sample }
    const proof = await changeModel('verify', csrf_token, input, signal)
    await changeModel('save', csrf_token, { ...input, proof, version: 'v1' }, signal)
    const [, options] = fetch.mock.calls[2]
    expect(options).toMatchObject({
      method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store', signal,
      headers: { 'X-CSRF-Token': csrf_token },
    })
    expect(JSON.parse(options.body)).toEqual({ ...input, proof: 'proof', version: 'v1' })
    await expect(changeModel('switch', csrf_token, {
      conversation_id: 'a', confirm: true, id: 'one', revision: 'r1',
    }, signal)).rejects.toThrow('The model selection changed')
    expect(fetch.mock.calls.map(([url]) => url).join('')).not.toContain(sample)
  })

  it('discloses each selected destination with the right attachment scope before verification', () => {
    for (const attachments of [true, false]) {
      const html = renderToStaticMarkup(<ModelKeyForm settings={settings} attachments={attachments}
        onSaved={vi.fn()} onCancel={vi.fn()} />)
      expect(html).toContain('type="password"')
      expect(html).toContain('autoComplete="new-password"')
      expect(html).toContain('model.invalid')
      expect(html).toContain('no ledger data')
      expect(html).toContain('Title generation')
      expect(html).toContain('first message')
      expect(html).toContain('ledger accounts, balances, income, expenses and recent activity')
      expect(html).toContain('saved bookkeeping preferences')
      expect(html).toContain('tool results')
      expect(html.includes('selected attachments')).toBe(attachments)
      expect(html).not.toMatch(/data-model-action="save"|csrf-fixture/)
    }
  })

  it('allows removal but prevents adding or replacing during a relay outage', () => {
    const html = renderToStaticMarkup(<ModelSettingsContent
      settings={{ ...settings, can_manage: false, choices: [builtin], default_id: personal.id }}
      attachments={false} onChanged={vi.fn()} />)
    expect(html).toContain('data-model-action="remove"')
    expect(html).toContain('data-model-action="restore"')
    expect(html).not.toMatch(/data-model-action="(replace|add|verify)"/)
  })

  it('shows a paused selection and disables switching during a turn', () => {
    const html = renderToStaticMarkup(<ModelControls conversationId="chat" settings={{
      ...settings, selected: { ...personal, available: false },
    }} busy attachments={false} onRefresh={vi.fn()} />)
    expect(html).toMatch(/data-model-action="pick" disabled/)
    expect(html).toContain('model.invalid')
    expect(html).toContain('review changes')
    expect(html).not.toContain('builtin.invalid')
  })

  it('sends only the selected binding and reports an interrupted turn without sending again', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('data: {"content":"partial"}\n'))
    vi.stubGlobal('fetch', fetch)
    const started = await new Promise<boolean>((resolve, reject) => {
      streamChat('fixture', 'a', [], 'r', vi.fn(), vi.fn(), () => reject(new Error('unexpected completion')),
        (_, streaming) => resolve(streaming), modelSelection(settings, 'a'))
    })
    expect(started).toBe(true)
    expect(fetch).toHaveBeenCalledOnce()
    const { model_choice } = JSON.parse(fetch.mock.calls[0][1].body)
    expect(model_choice).toEqual({ id: 'one', revision: 'r1' })
  })
})
