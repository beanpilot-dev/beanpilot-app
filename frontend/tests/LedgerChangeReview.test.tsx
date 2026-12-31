import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { LedgerChangeReview } from '../src/components/LedgerChangeReview'
import { PendingActionArtifact } from '../src/components/timeline/PendingActionRenderer'

const operations = [
  { type: 'replace', kind: 'balance', old_directive: 'old assertion', new_directive: 'new assertion',
    review_reason: 'Owner confirmed <script>statement</script>', source_path: 'history.bean', source_start_line: 42, risk: 'high' },
  { type: 'delete', kind: 'note', old_directive: 'old note', review_reason: 'Wrong reference',
    source_path: 'notes.bean', source_start_line: 2, risk: 'high' },
  { type: 'insert', kind: 'event', diff: 'example event' },
]
const diff = '--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n'
const opening = { type: 'insert', kind: 'open', diff: '2026-03-26 open Expenses:Test EUR' }
const transaction = { type: 'insert', kind: 'transaction',
  diff: '2026-03-26 * "Example <tag>"\n  Assets:Wallet -14.00 EUR\n  Expenses:Test 14.00 EUR' }
const rows = [
  { account: 'Assets:Wallet', currency: 'EUR', before: '1260', delta: '-14', after: '1246' },
  { account: 'Expenses:Test', currency: 'EUR', before: '0', delta: '14', after: '14' },
]
const positions = { rows, total: 2, truncated: false }
const fileDiff = diff + '--- /dev/null\n+++ b/current.bean\n@@ -0,0 +1,4 @@\n+' +
  opening.diff + '\n+' + transaction.diff.replaceAll('\n', '\n+') + '\n'
const impact = {
  assertions: { total: 1, rows: [{ date: '2026-03-01', account: 'Assets:Test', currency: 'USD',
    before: { target: '12.30', actual: '10.91', tolerance: '0.005', passed: false },
    after: { target: '12.31', actual: '12.31', tolerance: '0.005', passed: true } }] },
  positions: { total: 150, truncated: true, rows: [{ account: 'Assets:Test', currency: 'STOCK', before: '4', after: '6',
    cost: { number: '13.52', currency: 'USD', label: 'example lot' }, delta: '2' }] },
  padding: { total: 1, rows: [{ date: '2026-02-01', account: 'Assets:Test', currency: 'USD', before: '40', after: '0.83', delta: '-39.17' }] },
}

describe('native change review', () => {
  it('uses the same escaped owner review in hosted chat, standalone chat and MCP', () => {
    const review = { operations, impact, diff, owner: 'private-owner-id' }
    const shared = renderToStaticMarkup(<LedgerChangeReview {...review} />)
    for (const display of [{ items: operations, impact, diff }, { review, diff }]) {
      const html = renderToStaticMarkup(<PendingActionArtifact action={{
        id: 'preview', action_type: 'change_set', display_summary: { kind: 'change_set_preview', ...display },
      }} />)
      expect(html).toContain(shared)
      expect(html).not.toContain('private-owner-id')
    }
    for (const text of ['old assertion', 'new assertion', 'history.bean:42', 'old note', 'Wrong reference',
      'example event', '12.30', '10.91', '12.31', '± 0.005', '13.52 USD', 'example lot', '4.00', '6.00', '1/150',
      'High risk', 'Closing positions by lot', 'Partial impact list', '2026-02-01', '40 → 0.83', '−39.17',
      '&lt;script&gt;', 'data-change="remove"', 'data-change="add"']) {
      expect(shared).toContain(text)
    }
    expect(shared).not.toContain('<script>')
  })
  it('shows a single compact summary and puts the exact multi-file source only in file changes', () => {
    const html = renderToStaticMarkup(<LedgerChangeReview
      operations={[opening, transaction]} impact={{ positions }} diff={fileDiff} />)
    const body = html.split('<details')[0]
    expect(body).toContain('ledger-posting__amount">14.00 <span>EUR</span>')
    expect(body).toContain('<time dateTime="2026-03-26">March 26, 2026</time>')
    expect(body).toContain('Example &lt;tag&gt;')
    for (const word of ['Closing balances · EUR', 'Before', 'Change', 'After', '1,260.00', '−14.00',
      '1,246.00', '0.00', '+14.00', 'Expenses:Test</bdi></code><span class="ledger-balances__opened">New']) {
      expect(body).toContain(word)
    }
    expect(body.match(/Assets:Wallet/g)).toHaveLength(1)
    expect(body.match(/Expenses:Test/g)).toHaveLength(1)
    expect(body).not.toContain('→')
    expect(body).not.toContain('Open an account')
    expect(html.match(/<pre>/g)).toHaveLength(1)
    expect(html.match(/<details/g)).toHaveLength(1)
    expect(html.split('<pre>')[1].split('</pre>')[0].replace(/<[^>]+>/g, ''))
      .toEqual(fileDiff.replace('<tag>', '&lt;tag&gt;').replaceAll('"', '&quot;'))
    expect(html).not.toContain('<img')
  })

  it('keeps individual signed postings without a complete result, including across multiple transfers', () => {
    for (const [changes, data] of [
      [[transaction], {}],
      [[transaction, transaction], { positions }],
      [[transaction], { positions: { ...positions, rows: [rows[0]] } }],
      [[transaction], { positions: { rows: [rows[0], { ...rows[1], delta: '0.01' }] } }],
    ] as const) {
      const html = renderToStaticMarkup(<LedgerChangeReview
        operations={[...changes]} impact={data} diff={diff} expandDiff />)
      expect(html.match(/ledger-changes__leg/g)).toHaveLength(changes.length * 2)
      expect(html).toContain('Assets:Wallet</code><code>−14.00 EUR')
      expect(html).toContain('Expenses:Test</code><code>+14.00 EUR')
      expect(html).toContain('class="ledger-changes__diff" open=""')
    }
  })

  it.each([
    [[opening], positions],
    [[opening, opening, transaction], positions],
    [[{ ...opening, warning: 'Check the booking' }, transaction], positions],
    [[{ ...opening, diff: opening.diff + ' "FIFO"' }, transaction], positions],
    [[{ ...opening, diff: opening.diff.replace('26', '25') }, transaction], positions],
    [[{ ...opening, diff: opening.diff.replace('EUR', 'GBP') }, transaction], positions],
    [[opening, transaction], { ...positions, truncated: true }],
    [[opening, transaction], { ...positions, rows: [rows[0], { ...rows[1], before: '1' }] }],
    [[opening, transaction], { ...positions, rows: [rows[0], { ...rows[1], cost: { number: '1', currency: 'USD' } }] }],
  ])('does not fold an ambiguous or standalone open (%#)', (changes, page) => {
    const html = renderToStaticMarkup(<LedgerChangeReview operations={changes} impact={{ positions: page }} diff={diff} />)
    expect(html).not.toContain('ledger-balances__opened')
    expect(html).toContain('Open an account')
    expect(html).toContain('Expenses:Test')
    expect(html).not.toContain(' open Expenses:Test')
  })

  it('keeps separate currencies and cost lots, with the full source decimal precision', () => {
    const quantity = '9007199254740993.0012345678901234567890'
    const asset = { ...rows[1], currency: 'STOCK', delta: quantity, after: quantity }
    const lots = ['first', 'second'].map(label => ({ ...asset, cost: { label, date: '2026-03-26', number: '3', currency: 'USD' } }))
    const hugeEntry = { ...transaction, diff: transaction.diff.replaceAll('14.00', quantity) }
    const html = renderToStaticMarkup(<LedgerChangeReview operations={[hugeEntry]}
      impact={{ positions: { rows: [...rows, ...lots] }, padding: { rows: [], total: 4, truncated: true } }} diff={diff} />)
    expect(html.match(/<table/g)).toHaveLength(2)
    expect(html.match(/<th scope="row"/g)).toHaveLength(4)
    expect(html.match(/<tr data-wide="true"/g)).toHaveLength(2)
    expect(html).toContain('Closing positions by lot · STOCK')
    expect(html).toContain('Lot cost 3 USD 2026-03-26 first')
    expect(html).toContain('Lot cost 3 USD 2026-03-26 second')
    expect(html).toContain('Partial impact list (0)')
    expect(html).toContain('ledger-posting__amount">9,007,199,254,740,993.0012345678901234567890')
    expect(html).toContain('+9,007,199,254,740,993.0012345678901234567890')
  })

  it('only treats decimal strings with equal values as matched, and signs tiny changes without rounding', () => {
    const mixed = { ...transaction, diff: transaction.diff.replace('-14.00', '-14') }
    const exact = renderToStaticMarkup(<LedgerChangeReview operations={[opening, mixed]}
      impact={{ positions: { rows: [rows[0], { ...rows[1], delta: '14.0000' }] } }} diff={fileDiff} />)
    expect(exact).toContain('ledger-balances__opened')
    expect(exact).toContain('+14.0000')
    const tiny = renderToStaticMarkup(<LedgerChangeReview operations={[opening, mixed]}
      impact={{ positions: { rows: [{ ...rows[0], delta: '-1.000E-9' }, { ...rows[1], delta: '1.000E-9' }] } }}
      diff={diff} />)
    expect(tiny).not.toContain('ledger-balances__opened')
    expect(tiny).toContain('+1.000E-9')
    expect(tiny).toContain('−1.000E-9')
  })

  it('keeps specific warnings and both sides of historical edits outside collapsed batches', () => {
    const batch = Array.from({ length: 5 }, () => ({ type: 'insert', kind: 'note', diff: '2026-03-26 note Assets:Wallet "memo"' }))
    const entries = [...batch, { ...operations[0], warning: 'Extra <warning>' },
      { type: 'insert', kind: 'pad', diff: '2026-03-26 pad Assets:Wallet Equity:Opening' }, ...batch]
    const html = renderToStaticMarkup(<LedgerChangeReview operations={entries} impact={{}} diff={fileDiff} />)
    const exposed = html.replace(/<details[\s\S]*?<\/details>/g, '')
    for (const text of ['Extra &lt;warning&gt;', 'High risk', 'old assertion', 'new assertion', 'history.bean:42',
      'Balance checks include', 'Earlier entries can change', 'Assets:Wallet Equity:Opening']) {
      expect(exposed).toContain(text)
    }
    expect(exposed).not.toContain('memo')
  })

  it.each([
    '  Assets:Wallet -14.00 USD',
    '  Assets:Wallet -14.00 EUR @ 1.07 USD',
    '  Assets:Wallet -14.00 EUR {1 USD}',
    '  Assets:Wallet -14.00 EUR\n  Assets:Cash 0 EUR',
    '  Assets:Wallet -15.00 EUR',
    '  Assets:Wallet',
  ])('does not simplify a complex or incomplete posting (%s)', posting => {
    const entry = '2026-03-26 * "Example"\n  Expenses:Test 14.00 EUR\n' + posting
    const html = renderToStaticMarkup(<LedgerChangeReview
      operations={[{ type: 'insert', kind: 'transaction', diff: entry }]}
      impact={{}} diff={diff} />)
    expect(html).not.toContain('ledger-posting__amount')
    expect(html).toContain('Assets:Wallet')
    expect(html).toContain('Expenses:Test')
    if (posting.includes('@')) expect(html).toContain('@ 1.07 USD')
    if (posting.includes('{')) expect(html).toContain('{1 USD}')
    if (posting.includes('Cash')) expect(html).toContain('Assets:Cash')
    expect(html).toContain('ledger-changes__operation')
  })

  it('keeps every operation and the full diff in a long preview', () => {
    const edits = Array.from({ length: 64 }, (_, i) => ({ type: 'insert', kind: 'event', diff: 'example ' + i }))
    const html = renderToStaticMarkup(<LedgerChangeReview operations={edits} impact={{}} diff={diff} />)
    expect(html.match(/ledger-changes__operation/g)).toHaveLength(64)
    expect(html).toContain('× 64')
    expect(html).toContain('example 63')
    expect(html).toContain('+++ b/file')
    expect(html).not.toContain('Partial impact list')
  })
})
