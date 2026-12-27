import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { LedgerDiff, OperationReview } from '../src/components/McpApprovalPage'
import { proposalCopy, proposalState, reviewOperations, reviewValue } from '../src/components/mcp-approval-review'
import type { McpProposalReview } from '../src/api/contracts/mcp'
vi.mock('../src/lib/auth-client', () => ({ useSession: vi.fn() }))
const proposal = { status: 'active', expires_at: '2026-10-02T10:00:00Z' } as McpProposalReview

describe('MCP approval review', () => {
  it('disables expired approvals and never treats queued or uncertain outcomes as success', () => {
    expect(proposalState(proposal, Date.parse('2026-10-02T10:00:00Z'))).toBe('expired')
    expect(proposalState(proposal, Date.parse('2026-10-02T09:00:00Z'))).toBe('active')
    for (const status of ['queued', 'dispatching', 'reconciliation_required', 'succeeded', 'rejected', 'revoked']) {
      expect(proposalState({ ...proposal, status })).toBe(status)
      expect(proposalCopy(status).title).toBeTruthy()
      expect(proposalCopy(status).body).toBeTruthy()
    }
    expect(proposalState({ ...proposal, status: 'future_state' })).toBe('unknown')
    const operation = { id: 'operation', status: 'dispatching', receipt: null, failure_code: null }
    expect(proposalState({ ...proposal, status: 'queued', operation })).toBe('dispatching')
  })
  it('distinguishes a lost preview from an uncertain publication and a confirmed refusal', () => {
    const changed = { ...proposal, status: 'invalidated', failure_code: 'PREVIEW_REQUIRED' }
    expect(proposalState(changed)).toBe('preview_required')
    expect(proposalState({ ...changed, failure_code: 'PROPOSAL_REVOKED' })).toBe('revoked')
    for (const [failure_code, expected] of [['HEAD_CONFLICT', 'conflict'], ['PUSH_REJECTED', 'push_rejected']]) {
      const operation = { id: 'operation', status: 'failed', receipt: null, failure_code }
      expect(proposalState({ ...changed, operation })).toBe(expected)
      expect(proposalCopy(expected).title).toBeTruthy()
      expect(proposalState({ ...changed, operation: { ...operation, status: 'reconciliation_required' } }))
        .toBe('reconciliation_required')
    }
    expect(proposalState({ ...proposal, expires_at: 'invalid' })).toBe('unknown')
  })
  it('renders every line of the complete file diff as escaped text', () => {
    const diff = '--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n\n--- a/second\n+++ b/second\n+<script>\n'
    const html = renderToStaticMarkup(<LedgerDiff diff={diff} />)
    expect(html).toContain('data-change="add"')
    expect(html).toContain('data-change="remove"')
    expect(html).not.toContain('<script>')
    expect(html.split('<pre>')[1].split('</pre>')[0].replace(/<[^>]+>/g, ''))
      .toEqual(diff.replace('<script>', '&lt;script&gt;'))
  })
  it('preserves every operation and both sides of an update', () => {
    const operations = reviewOperations({ operations: [{ kind: 'transaction_preview', diff: 'first entry' }, { kind: 'transaction_update_preview', old_directive: 'old entry', new_directive: 'new entry', diff: 'new entry' }, { kind: 'account_close_preview', diff: 'close entry', warning: 'Important warning' }] })
    expect(operations).toHaveLength(3)
    const html = operations.map((operation) => renderToStaticMarkup(<OperationReview operation={operation} />)).join('')
    for (const text of ['first entry', 'old entry', 'new entry', 'close entry', 'Important warning']) expect(html).toContain(text)
    expect(html.match(/new entry/g)).toHaveLength(1)
  })
  it('escapes untrusted diff content and omits owner metadata', () => {
    const html = renderToStaticMarkup(<OperationReview operation={{ kind: 'transaction_preview', owner: 'private-owner-id', diff: '<script>bad()</script>' }} />)
    expect(html).not.toContain('private-owner-id')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })
  it('handles unavailable and unfamiliar review shapes without JSON wrappers or lost fields', () => {
    expect(reviewOperations(null)).toEqual([])
    expect(reviewOperations({ operations: ['exact content'] })).toEqual([{ content: 'exact content' }])
    expect(reviewValue({ warnings: ['a', 'b'], count: 2 })).toBe('warnings: a\nb\ncount: 2')
  })
})
