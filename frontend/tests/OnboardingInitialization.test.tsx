import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OnboardingPreviewResult } from '../src/api/contracts/onboarding'
import { confirmOnboardingSetup, previewOnboardingSetup } from '../src/api/onboarding'
import { CleanRepositoryScreen, InitializePreviewScreen } from '../src/components/onboarding/SetupScreens'
import { FileOption } from '../src/components/onboarding/SetupPrimitives'

afterEach(() => vi.unstubAllGlobals())

const entry = 'data/main.beancount'
const preview: OnboardingPreviewResult = {
  operation: 'initialize_ledger', status: 'preview', preview_id: 'a'.repeat(64),
  repository: 'fixture/new', branch: 'books', head_sha: '',
  entry_path: entry, initial_files: { [entry]: 'option "title" "Books & More"\n' },
  changes: [{ action: 'create', path: entry }],
}

function renderPreview(data = preview, canInitialize = true) {
  return renderToStaticMarkup(<InitializePreviewScreen preview={data} canInitialize={canInitialize}
    repository={{ full_name: preview.repository, branch: preview.branch }}
    onConfirm={vi.fn()} onBack={vi.fn()} />)
}

describe('one-time ledger initialization', () => {
  it('asks only for a title and sends no locale-derived currency or sidecar', async () => {
    const form = renderToStaticMarkup(<CleanRepositoryScreen ledgerTitle="Books" busy={null}
      onLedgerTitleChange={vi.fn()} onChooseAnotherRepository={vi.fn()} onPreviewInitialize={vi.fn()} />)
    expect(form.match(/<input/g)).toHaveLength(1)
    expect(form).not.toMatch(/currency|USD|CNY/i)
    const send = vi.fn().mockResolvedValueOnce(Response.json(preview)).mockResolvedValueOnce(Response.json({}))
    vi.stubGlobal('fetch', send)
    await previewOnboardingSetup('csrf', 'binding', 'Books')
    await confirmOnboardingSetup('csrf', preview.preview_id)
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
      operation: 'initialize_ledger', access_id: 'binding', ledger_title: 'Books',
    })
    expect(JSON.parse(send.mock.calls[1][1].body)).toEqual({ preview_id: preview.preview_id })
  })

  it('renders the exact entry and the read-only outcome before approval', () => {
    const html = renderPreview()
    for (const text of ['fixture/new', 'books', entry, 'Books &amp; More', '1 new file', 'Not committed', 'read-only']) {
      expect(html).toContain(text)
    }
    expect(html).not.toMatch(/No changes|agent_inc|operating_currency|enable writes|USD/i)
    expect(renderPreview(preview, false)).toMatch(/<button[^>]*disabled="">(?:<svg.*?<\/svg>)?Commit entry file<\/button>/)
  })

  it('counts added lines from the exact entry and keeps the permission note next to confirmation', () => {
    const html = renderPreview({ ...preview, initial_files: { [entry]: 'one\ntwo\n' } })
    expect(html).toMatch(/<strong>\+2<\/strong>.*<code>one\ntwo\n<\/code>.*read-only.*Commit entry file/)
  })

  it('preserves the candidate path and distinguishes warnings from passing checks', () => {
    const render = (status: string) => renderToStaticMarkup(<FileOption selected recommended onSelect={vi.fn()}
      candidate={{ path: 'books/a&b.bean', validation: { status } }}/>)
    expect(render('valid')).toMatch(/type="radio".*checked="".*books\/a&amp;b.bean.*is-valid/)
    expect(render('balance_errors')).toMatch(/is-warning.*Balance assertions failed/)
    expect(render('balance_errors')).not.toContain('is-valid')
  })

  it('rejects a mismatched repository, branch, legacy two-file preview or missing entry before confirmation', () => {
    const sidecar = 'data/agent_inc/main.beancount'
    for (const invalid of [
      { ...preview, repository: 'fixture/other' },
      { ...preview, branch: 'other' },
      { ...preview, initial_files: { ...preview.initial_files, [sidecar]: 'legacy' } },
      { ...preview, sidecar_main_path: sidecar },
      { ...preview, initial_files: {} },
    ]) {
      const html = renderPreview(invalid)
      expect(html).not.toContain('Commit entry file')
      expect(html).not.toContain('Books &amp; More')
      expect(html).toContain('preview expired')
    }
  })
})
