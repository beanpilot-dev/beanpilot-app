import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseAppRoute } from '../src/app-navigation'
import { getWorkspaceCapabilities } from '../src/api/app'
import { streamChat } from '../src/api/chat'
import { triggerCacheWarmup } from '../src/api/cache-warmup'
import { modelError, changeModel, getModels, modelSelection, type ModelChoice, type ModelSettings } from '../src/api/models'
import { ModelControls } from '../src/components/ModelControls'
import { ModelKeyForm } from '../src/components/ModelKeyForm'
import { findModels, modelProviders } from '../src/components/ModelDirectory'
import { useModels } from '../src/hooks/useModels'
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
    expect(fetch.mock.calls[0][0]).toBe('/api/models?conversation_id=a%2Fb&view=chat')
    const input = { model: personal.model, provider: personal.provider, key: sample }
    const proof = await changeModel('verify', csrf_token, input, signal)
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual(input)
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

  it('only offers custom IDs with advertised providers, and retains an unlisted saved ID', () => {
    const form = (data: ModelSettings) => renderToStaticMarkup(<ModelKeyForm settings={data}
      attachments={false} onSaved={vi.fn()} onCancel={vi.fn()} />)
    const legacy = form({ ...settings, personal: null })
    expect(legacy).toContain('role="combobox"')
    expect(legacy).not.toContain('data-custom')
    const relay = { provider: 'compatible-fixture', domain: 'provider.invalid' }
    const expanded = {
      ...settings, catalog: [{ ...personal, model: 'one' }, { ...personal, model: 'two' }],
      custom_model_providers: [personal, relay],
    }
    const ordinary = form({ ...expanded, personal: null })
    expect(ordinary).toContain('Use a custom model ID')
    expect(ordinary).toContain('2 models')
    expect(ordinary).toContain('aria-expanded="true"')
    expect(ordinary).toContain('role="listbox"')
    expect(ordinary.match(/role="option"/g)).toHaveLength(3)
    expect(ordinary.match(/aria-selected="true"/g)).toHaveLength(1)
    expect(ordinary).toContain('value="one"')
    expect(ordinary).toContain('value="two"')
    expect(ordinary).not.toContain('id="model-id"')
    const custom = form({ ...expanded, personal: { ...settings.personal!, ...relay, model: 'org/model:2' } })
    expect(custom).toContain('provider.invalid')
    expect(custom).toContain('id="model-id"')
    expect(custom).toContain('value="org/model:2"')
    expect(custom).not.toContain('id="model-name"')
    expect(custom).not.toContain('type="url"')
    expect(form({ ...expanded, personal: { ...settings.personal!, model: 'unlisted' } }))
      .toContain('value="unlisted"')
  })

  it('lists every supplied model and keeps the original or saved selection independent of display order', () => {
    const models = Array.from({ length: 315 }, (_, i) => `org/model-${i}`)
    const catalog = { ...settings, catalog: [], custom_model_providers: [{ ...personal, models }] }
    const initial = renderToStaticMarkup(<ModelKeyForm settings={{ ...catalog, personal: null }}
      attachments={false} onSaved={vi.fn()} />)
    expect(initial).toContain('315 models')
    expect(initial.match(/role="option"/g)).toHaveLength(models.length + 1)
    expect(initial).toContain('value="org/model-314"')
    expect(initial).toMatch(/value="org\/model-0"[^>]*aria-selected="true"/)
    const saved = renderToStaticMarkup(<ModelKeyForm settings={{ ...catalog,
      personal: { ...settings.personal!, model: 'org/model-7' } }} attachments={false} onSaved={vi.fn()} />)
    expect(saved).toContain('aria-expanded="false"')
    expect(saved).toContain('value="org/model-7"')
  })

  it('opens the first-key form and groups only advertised destinations, with exact host labels', () => {
    const render = (hosts: string[]) => renderToStaticMarkup(<ModelSettingsContent
      settings={{ ...settings, personal: null, selected: builtin, choices: [builtin],
        custom_model_providers: [personal, ...hosts.map((domain, index) => ({ domain, provider: 'compatible-' + index }))],
      }} attachments={false} onChanged={vi.fn()} />)
    const initial = render([])
    expect(initial).toContain('id="model-provider"')
    expect(initial).toContain('id="model-key"')
    expect(initial).toContain('<optgroup label="Preset providers">')
    expect(initial).not.toMatch(/Configured on this instance|Kimi|MiniMax|SiliconFlow|Together AI/)
    const expanded = render(['api.moonshot.cn', 'api.minimax.io', 'api.siliconflow.cn', 'api.together.ai', 'api.moonshot.cn.example.org'])
    expect(expanded).toContain('<optgroup label="Configured on this instance">')
    expect(expanded.match(/<option value="compatible-/g)).toHaveLength(5)
    for (const label of ['Kimi · api.moonshot.cn', 'MiniMax · api.minimax.io', 'SiliconFlow · api.siliconflow.cn',
      'Together AI · api.together.ai', 'Custom · api.moonshot.cn.example.org']) expect(expanded).toContain(label)
  })

  it('searches only advertised destinations and model IDs with exact host disclosure', () => {
    const recipient_id = 'd'.repeat(43)
    const data: ModelSettings = {
      ...settings, catalog: [], personal: null, custom_model_providers: [
        { provider: 'lab', direct: true, name: 'Example (Lab)', domain: 'model.invalid', recipient_id, models: ['alpha', 'beta'] },
        { provider: 'gateway', direct: false, name: 'AI Router', domain: 'gateway.invalid', models: ['lab/alpha'] },
        { provider: 'compatible-fixture', domain: 'self.invalid', models: [] },
      ],
    }
    const list = [...modelProviders(data).values()]
    expect(findModels(list, 'lab beta')).toMatchObject([{ provider: { provider: 'lab', recipient_id }, model: 'beta' }])
    expect(findModels(list, 'ALPHA').map(m => m.model)).toEqual(['alpha', 'lab/alpha'])
    expect(findModels(list, 'router').map(m => m.provider.domain)).toEqual(['gateway.invalid'])
    expect(findModels(list, 'self.invalid').map(m => m.provider.domain)).toEqual(['self.invalid'])
    expect(findModels(list, 'external.invalid')).toHaveLength(0)
    const html = renderToStaticMarkup(<ModelKeyForm settings={data} attachments={false} onSaved={vi.fn()} />)
    expect(html).toContain('Model developers')
    expect(html).toContain('Hosting services and gateways')
    expect(html).toContain('Example (Lab) · model.invalid')
    expect(html).toContain('AI Router · gateway.invalid')
    expect(html).not.toContain(recipient_id)
    expect(html).toContain('value="alpha"')
    expect(html).toContain('value="beta"')
    expect(html).not.toContain('value="lab/alpha"')
  })

  it('requests the compact directory in settings only', async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json(settings)))
    vi.stubGlobal('fetch', fetch)
    await getModels('current', signal, 'chat')
    await getModels(null, signal, 'settings')
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/models?conversation_id=current&view=chat', '/api/models?view=settings',
    ])
  })

  it('can read old instances that reject view without dropping the conversation scope', async () => {
    const fetch = vi.fn().mockImplementation((url: string) => Promise.resolve(url.includes('view=')
      ? Response.json({ code: 'model_invalid' }, { status: 400 }) : Response.json(settings)))
    vi.stubGlobal('fetch', fetch)
    await expect(getModels('a/b', signal)).resolves.toEqual(settings)
    await expect(getModels(null, signal, 'settings')).resolves.toEqual(settings)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/models?conversation_id=a%2Fb&view=chat', '/api/models?conversation_id=a%2Fb',
      '/api/models?view=settings', '/api/models',
    ])
    for (const [, init] of fetch.mock.calls) {
      expect(init.signal).toBe(signal)
      expect(init.method ?? 'GET').toBe('GET')
    }
  })

  it('retries an invalid view only once and never repeats verification or other errors', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ code: 'model_invalid' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ code: 'model_unauthorized' }, { status: 400 }))
      .mockImplementation(() => Promise.resolve(Response.json({ code: 'model_invalid' }, { status: 400 })))
    vi.stubGlobal('fetch', fetch)
    await expect(getModels(null, signal)).rejects.toMatchObject({ status: 403 })
    await expect(getModels(null, signal)).rejects.toMatchObject({ code: 'model_unauthorized' })
    await expect(getModels(null, signal)).rejects.toMatchObject({ code: 'model_invalid' })
    await expect(changeModel('verify', settings.csrf_token, {
      provider: personal.provider, model: personal.model, key: 'fixture',
    }, signal)).rejects.toMatchObject({ code: 'model_invalid' })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/models?view=chat', '/api/models?view=chat', '/api/models?view=chat', '/api/models', '/api/models/verify',
    ])
  })

  it('keeps the saved key separate from the current default until explicit confirmation', () => {
    const html = renderToStaticMarkup(<ModelSettingsContent settings={{ ...settings, selected: builtin }}
      attachments={false} onChanged={vi.fn()} />)
    expect(html).toContain('data-model-action="default"')
    expect(html).toContain('data-model-action="replace"')
    expect(html).not.toMatch(/id="model-key"|data-model-action="confirm"/)
    expect(html.indexOf('builtin.invalid')).toBeLessThan(html.indexOf('model.invalid'))
  })

  it.each(['settings', 'chat'] as const)('refreshes %s without stale send authorization', async view => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('document', new EventTarget())
    vi.stubGlobal('window', Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} }))
    const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument: document })
    const root = createRoot(container as unknown as Element)
    let finish!: (value: Response) => void
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(settings))
      .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve })))
    let state!: ReturnType<typeof useModels>
    function Probe() { state = useModels(true, null, view); return null }
    try {
      await act(async () => root.render(<Probe />))
      expect(state.settings).toEqual(settings)
      await act(async () => state.refresh())
      expect(state.refreshing).toBe(view === 'settings')
      expect(state.settings).toEqual(view === 'settings' ? settings : null)
      await act(async () => finish(Response.json({ code: 'model_unauthorized' }, { status: 403 })))
      expect(state.settings).toBeNull()
      expect(state.refreshing).toBe(false)
      expect(state.error).toBeTruthy()
    } finally { act(() => root.unmount()) }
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
