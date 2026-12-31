import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { McpProposalReview } from '../src/api/contracts/mcp'
import { ApprovalDetail } from '../src/components/ApprovalDetail'
import { canDecide, useApprovalDetail } from '../src/hooks/useApprovalDetail'
import { t } from '../src/i18n'

vi.mock('../src/hooks/useApprovalDetail', async importOriginal => ({
  ...await importOriginal<typeof import('../src/hooks/useApprovalDetail')>(), useApprovalDetail: vi.fn(),
}))

const target = { repository_id: 'source-12', branch: 'main', base_head_sha: 'a'.repeat(40), config_revision: 'c1' }
const guideReview = {
  guide: { action: 'replace', created: false, deleted: false, before: 'Old <b>text</b>', after: 'New <img>' },
  diff: '--- a/LEDGER.md\n+++ b/LEDGER.md\n-old\n+new\n', target_files: ['LEDGER.md'],
  validation: { status: 'CLEAN' }, operations: [{ kind: 'guide_change' }],
}
const ledgerReview = {
  branch: 'main', base_head_sha: target.base_head_sha, repository: 'sample/books',
  diff: '+example', validation: { status: 'validated' }, impact: {},
  operations: [{ kind: 'transaction', type: 'insert', diff: 'example' }],
}
type Options = { state?: string; guide?: boolean; keep?: boolean; embedded?: boolean; busy?: boolean; sourceId?: string }

function render(review: Record<string, unknown>, {
  state = 'active', guide = true, keep, embedded, busy = false, sourceId = target.repository_id,
}: Options = {}) {
  const proposal: McpProposalReview = {
    id: 'mcp-1', action_type: guide ? 'guide_change' : 'change_set', status: state,
    target: { ...target, repository_id: sourceId },
    schema_version: 'ledger.v1', digest: 'exact', failure_code: null, approval_url: '/approve/mcp-1',
    created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(),
    review: state === 'active' ? review : null, operation: state === 'succeeded'
      ? { id: 'op1', receipt: { commit_sha: 'b'.repeat(40) }, status: 'succeeded', failure_code: null } : null,
  }
  const detail = { source: 'mcp' as const, proposal, reviewed: keep ? [review] : undefined, csrf: 'sample', clockOffset: 0 }
  vi.mocked(useApprovalDetail).mockReturnValueOnce({
    state, detail, chat: undefined, proposal, busy, loading: false, visible: true, ready: canDecide(detail),
    undoError: false, lost: false, undoable: !!keep && guide && state === 'succeeded', resolve: vi.fn(), retry: vi.fn(),
  })
  return renderToStaticMarkup(<ApprovalDetail id={proposal.id} source="mcp" standalonePage={!embedded}
    ledgerName={embedded ? 'Current ledger' : undefined} repositoryId={embedded ? target.repository_id : undefined} />)
}

describe('MCP browser review', () => {
  it('keeps the complete standalone source fingerprint available without displacing the branch', () => {
    const sourceId = 'sha256:' + 'a'.repeat(60) + 'b123'
    const html = render(guideReview, { sourceId })
    expect(html).toContain('<code>aaaaaaaa…b123</code>')
    expect(html).toContain(`<bdi>main</bdi>`)
    expect(html).toContain(`</summary><code>${sourceId}</code></details>`)
    expect(render(guideReview)).not.toContain('approval-source-id')
  })

  it.each([false, true])('shows one guide comparison and one diff in either entry point (embedded=%s)', embedded => {
    const html = render(guideReview, { embedded })
    expect(html).toContain('approval-guide')
    expect(html).toContain(t('guide.replace'))
    expect(html).toContain('Old &lt;b&gt;text&lt;/b&gt;')
    expect(html).toContain('New &lt;img&gt;')
    expect(html).toContain(t('guide.readers'))
    expect(html.split(t('mcpApproval.fullDiff'))).toHaveLength(2)
    expect(html).toContain('class="ledger-changes__diff"><summary>')
    expect(html).toContain(t('guide.validated'))
    expect(html).not.toContain('bean-check')
    expect(html).toContain(t('mcpApproval.reject'))
    expect(html).toContain(t('guide.save'))
  })

  it('distinguishes a new guide, a new paragraph, removal and removing the final paragraph', () => {
    const add = { action: 'add', created: true, deleted: false, after: 'Example' }
    expect(render({ ...guideReview, guide: add })).toContain(t('guide.first'))
    expect(render({ ...guideReview, guide: { ...add, created: false } })).toContain(t('guide.add'))
    const remove = { action: 'remove', created: false, deleted: false, before: 'Example' }
    const one = render({ ...guideReview, guide: remove })
    expect(one).toContain(t('guide.confirmRemove'))
    expect(one).toContain('workspace-button--danger')
    expect(one).not.toContain(t('guide.clearWarning'))
    for (const guide of [{ ...remove, deleted: true }, { ...remove, action: 'clear', deleted: true, before: null }]) {
      const html = render({ ...guideReview, guide })
      expect(html).toContain(t('guide.clearWarning'))
      expect(html).toContain(t('guide.confirmClear'))
      expect(html).toContain('class="ledger-changes__diff" open=')
      expect(html).not.toContain(t('guide.readers'))
    }
  })

  it('only enables guide actions for a current, validated and complete preview', () => {
    for (const invalid of [{ validation: { status: 'validated' } }, { guide: {} }, { diff: ' ' }]) {
      const html = render({ ...guideReview, ...invalid })
      expect(html).toContain(t('mcpApproval.noReview'))
      expect(html).not.toContain(t('guide.validated'))
      expect(html).not.toContain('bean-check')
      expect(html).not.toContain('approval-buttons')
    }
    expect(render(guideReview, { busy: true })).toContain('approval-reject" disabled=')
  })

  it('keeps the original guide during a decision and only offers undo on an eligible receipt', () => {
    for (const state of ['queued', 'dispatching', 'rejected', 'succeeded']) {
      const html = render(guideReview, { state, keep: true })
      expect(html).toContain(t('approvals.reviewed'))
      expect(html).toContain('Old &lt;b&gt;text&lt;/b&gt;')
      expect(html).toContain(`data-state="${state}"`)
      expect(html).not.toContain('approval-buttons')
      expect(html.includes('b'.repeat(40))).toBe(state === 'succeeded')
      expect(html.includes(t('guide.undo'))).toBe(state === 'succeeded')
    }
    const reopened = render(guideReview, { state: 'succeeded' })
    expect(reopened).toContain('b'.repeat(40))
    expect(reopened).not.toContain('approval-guide')
    expect(reopened).not.toContain(t('guide.undo'))
  })

  it('uses the verified target and exact operation types on a direct transaction link', () => {
    const options = { guide: false }
    const html = render(ledgerReview, options)
    expect(html).toContain('sample/books')
    expect(html).toContain(t('mcpApproval.validated'))
    expect(html).toContain(t('mcpApproval.transaction_preview'))
    const update = { kind: 'transaction', type: 'replace', old_directive: 'old', new_directive: 'new' }
    const revised = { ...ledgerReview, operations: [update, update] }
    expect(render(revised, options)).toContain(t('approvals.updatedTransactions', { count: 2 }))
    const mixed = { ...ledgerReview, operations: [update, { kind: 'open', type: 'insert' }] }
    expect(render(mixed, options)).toContain(t('mcpApproval.changes'))
    for (const stale of [{ branch: 'other' }, { base_head_sha: 'other' }, { repository: 'untrusted' }]) {
      const fallback = render({ ...ledgerReview, ...stale }, options)
      expect(fallback).not.toContain('sample/books')
      expect(fallback).toContain('>source-12</bdi>')
    }
    expect(render(revised, { ...options, embedded: true })).toContain('Current ledger')
  })

  it('deduplicates byte-identical legacy content without losing warnings, custom fields or other operations', () => {
    const update = { kind: 'transaction_update_preview', old_directive: 'before entry', new_directive: 'after entry',
      warning: 'Check the date', diff: 'after entry', reason: 'Correct the category' }
    const old = { ...ledgerReview, impact: undefined, risk: 'Check the source', operations: [update], diff: update.diff }
    const html = render(old, { guide: false })
    for (const text of ['before entry', 'after entry', 'Check the date', 'Correct the category', 'Check the source']) {
      expect(html.split(text)).toHaveLength(2)
    }
    const same = { ...old, operations: [{ kind: 'other', summary: 'same content', diff: 'same content' }], diff: 'same content' }
    expect(render(same, { guide: false }).split('same content')).toHaveLength(2)
    const single = render({ ...same, operations: undefined, kind: 'other' }, { guide: false })
    expect(single).toContain('same content')
    expect(single).toContain('Check the source')
    const separate = render({ ...old, operations: [update, { kind: 'other', diff: 'next entry' }], diff: 'whole file' }, { guide: false })
    for (const text of ['before entry', 'after entry', 'next entry', 'whole file']) expect(separate).toContain(text)
  })
})
