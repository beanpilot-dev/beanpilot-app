import { Fragment } from 'react'
import { ChevronDown } from 'lucide-react'
import { getInitialLocale, t } from '../i18n'
import { asRecord } from './mcp-approval-review'

export function LedgerDiff({ diff }: { diff: string }) {
  // Render the exact bytes as text, including file headers and final newlines.
  const lines = diff.match(/[^\n]*\n|[^\n]+$/g) ?? []
  return <div className="mcp-review__diff">
    <pre>{lines.map((line, index) => {
      const kind = /^(--- |\+\+\+ |@@)/.test(line) ? 'header'
        : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : undefined
      return <span key={index} data-change={kind}>{line}</span>
    })}</pre>
  </div>
}

export function FileChanges({ diff, label, expanded }: { diff: string; label?: string; expanded: boolean }) {
  return <details className="ledger-changes__diff" open={expanded}>
    <summary>{label ?? t('approvals.diff')}<ChevronDown size={16} aria-hidden="true" /></summary>
    <LedgerDiff diff={diff} />
  </details>
}

type Row = Record<string, unknown>
const locale = getInitialLocale()
const day = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' })
const integer = new Intl.NumberFormat(locale)
const decimal = /^([+-]?)(\d+)(?:\.(\d+))?$/

function value(item: unknown) {
  return typeof item === 'string' || typeof item === 'number' ? String(item) : ''
}

function LedgerDate({ date }: { date: string }) {
  const instant = new Date(date)
  if (Number.isNaN(instant.getTime()) || instant.toISOString().slice(0, 10) !== date) return <>{date}</>
  return <time dateTime={date}>{day.formatToParts(instant).map(part => part.value).join(locale === 'zh-CN' ? ' ' : '')}</time>
}

// Core supplies exact decimal strings. Group only the integer part and keep every fractional digit.
function amount(input: unknown, signed = false) {
  const text = value(input)
  const parts = decimal.exec(text)
  // Decimal also serializes very small quantities in scientific notation.
  if (!parts && /^[+-]?\d+(?:\.\d+)?[Ee][+-]?\d+$/.test(text)) {
    if (text.startsWith('-')) return '−' + text.slice(1)
    return signed && !text.startsWith('+') ? '+' + text : text
  }
  if (!parts) return text || '—'
  const [, sign, units, fraction = ''] = parts
  const prefix = sign === '-' ? '−' : signed && /[1-9]/.test(text) ? '+' : ''
  return prefix + integer.format(BigInt(units)) + '.' + fraction.padEnd(2, '0')
}

function sameDecimal(input: unknown, expected: string) {
  const normalize = (text: string) => {
    const parts = decimal.exec(text)
    if (!parts) return null
    const [, sign, units, fraction = ''] = parts
    return (sign === '-' ? '-' : '') + BigInt(units).toString() + '.' + fraction.replace(/0+$/, '')
  }
  const actual = normalize(value(input))
  return actual !== null && actual === normalize(expected)
}

function impactPage(page: unknown) {
  const data = asRecord(page)
  const rows = Array.isArray(data?.rows) ? data.rows.map(item => asRecord(item) ?? {}) : []
  const total = typeof data?.total === 'number' ? data.total : rows.length
  return { rows, total, limited: data?.truncated === true || total > rows.length }
}

function Assertion({ check }: { check: unknown }) {
  const fact = asRecord(check)
  if (!fact) return <span>{t('changes.absent')}</span>
  return <span>
    {t('changes.target')} {value(fact.target)} ± {value(fact.tolerance)} · {t('changes.actual')} {value(fact.actual)} · {' '}
    <strong data-invalid={fact.passed === false}>{fact.passed ? t('changes.passed') : t('changes.failed')}</strong>
  </span>
}

function ImpactSection({ kind, page }: { kind: 'assertions' | 'padding'; page: unknown }) {
  const { rows, total, limited } = impactPage(page)
  if (!rows.length && !limited) return null
  return <details className="ledger-changes__impact" open>
    <summary>{kind === 'assertions' ? t('changes.assertions') : t('changes.padding')} · {total}
      {limited && <strong> · {t('changes.limited')} ({rows.length})</strong>}
    </summary>
    {kind === 'assertions' && <p>{t('changes.dayStart')}</p>}
    <ul>{rows.map((row, i) => <li key={i}>
      <code>{value(row.date)} {value(row.account)} · {value(row.currency)}</code>
      {kind === 'assertions'
        ? <>
          <div>{t('mcpApproval.before')} · <Assertion check={row.before} /></div>
          <div>{t('mcpApproval.after')} · <Assertion check={row.after} /></div>
        </>
        : <div>{value(row.before)} → {value(row.after)} · {t('changes.delta')} {amount(row.delta, true)}</div>}
    </li>)}</ul>
  </details>
}

function Positions({ page, opened, entryCurrency }: {
  page: ReturnType<typeof impactPage>
  opened: Set<Row>
  entryCurrency?: string
}) {
  const currencies = new Map<string, Row[]>()
  for (const row of page.rows) {
    const currency = value(row.currency)
    if (!currencies.has(currency)) currencies.set(currency, [])
    currencies.get(currency)!.push(row)
  }
  return <>
    {page.limited && <p className="ledger-changes__warning">{t('changes.limited')} ({page.rows.length}/{page.total})</p>}
    {Array.from(currencies, ([currency, rows]) => {
      const title = rows.some(row => row.cost) ? t('changes.positions') : t('changes.balances')
      return <table className="ledger-balances" key={currency}>
        <caption className="visually-hidden">{title} · {currency}</caption>
        <thead><tr>
          <th scope="col">{title} · {currency}</th>
          <th scope="col">{t('mcpApproval.before')}</th>
          <th scope="col">{t('changes.delta')}</th>
          <th scope="col">{t('mcpApproval.after')}</th>
        </tr></thead>
        <tbody>{rows.map((row, i) => {
          const cost = asRecord(row.cost)
          const before = amount(row.before)
          const delta = amount(row.delta, true)
          const after = amount(row.after)
          return <tr key={i} data-wide={Math.max(before.length, delta.length, after.length) > 9 || undefined}>
            <th scope="row">
              <code><bdi>{value(row.account)}</bdi></code>
              {currency !== entryCurrency && <span className="ledger-balances__currency"> · {currency}</span>}
              {opened.has(row) && <span className="ledger-balances__opened">{t('changes.opened')}</span>}
              {cost && <small>{t('changes.lot')} {value(cost.number)} {value(cost.currency)} {value(cost.date)} {value(cost.label)}</small>}
            </th>
            <td data-field={t('mcpApproval.before')}>{before}</td>
            <td data-field={t('changes.delta')}><b data-sign={delta[0]}>{delta}</b></td>
            <td data-field={t('mcpApproval.after')}>{after}</td>
          </tr>
        })}</tbody>
      </table>
    })}
  </>
}

function insertedText(operation: Row) {
  return value(operation.new_directive) || value(operation.diff)
}

// Only shorten a literal two-posting transfer that can be shown losslessly.
// No inference of payee, counter-account, signs, currencies, costs or totals.
function simplePostings(operation: Row) {
  if (operation.type !== 'insert' || operation.kind !== 'transaction' || operation.warning || operation.risk || operation.old_directive) return null
  const lines = insertedText(operation).trimEnd().split(/\r?\n/)
  if (lines.length !== 3) return null
  const heading = /^(\d{4}-\d{2}-\d{2})\s+\*\s+"([^"\\]+)"$/.exec(lines[0])
  if (!heading) return null
  const posting = /^\s+([^\s:]+(?::[^\s:]+)+)\s+(-?\d+(?:\.\d+)?)\s+([A-Z][A-Z0-9._-]*)\s*$/
  const a = posting.exec(lines[1])
  const b = posting.exec(lines[2])
  if (!a || !b || a[3] !== b[3]) return null
  const [debit, credit] = a[2].startsWith('-') ? [b, a] : [a, b]
  if (!sameDecimal(credit[2], '-' + debit[2])) return null
  return { date: heading[1], text: heading[2], from: credit[1], to: debit[1], number: debit[2], currency: debit[3] }
}

// A final position is not a posting. Only suppress individual legs when the entire
// change consists of one exact transfer, optionally opening those same accounts.
function matchTransfer(operations: Row[], page: ReturnType<typeof impactPage>) {
  const transactions = operations.filter(op => op.kind === 'transaction')
  if (transactions.length !== 1 || page.limited || page.rows.length !== 2 || page.total !== 2) return
  const pair = simplePostings(transactions[0])
  if (!pair || pair.from === pair.to) return
  const covers = (account: string, delta: string) => page.rows.some(row =>
    row.account === account && row.currency === pair.currency && !row.cost &&
    decimal.test(value(row.before)) && decimal.test(value(row.after)) && sameDecimal(row.delta, delta))
  if (!covers(pair.from, '-' + pair.number) || !covers(pair.to, pair.number)) return

  const opened = new Set<Row>()
  for (const op of operations) {
    if (op === transactions[0]) continue
    if (op.type !== 'insert' || op.kind !== 'open' || op.warning || op.risk || op.old_directive) return
    const open = /^(\d{4}-\d{2}-\d{2})\s+open\s+(\S+)\s+(\S+)$/.exec(insertedText(op).trimEnd())
    if (!open || open[1] !== pair.date || open[3] !== pair.currency) return
    const row = page.rows.find(position => position.account === open[2])
    if (!row || opened.has(row) || !sameDecimal(row.before, '0') || !sameDecimal(row.after, value(row.delta))) return
    opened.add(row)
  }
  return { operation: transactions[0], opened, currency: pair.currency }
}

function DirectiveSummary({ text, kind }: { text: string; kind: unknown }) {
  const [first, ...lines] = text.trimEnd().split(/\r?\n/)
  const header = /^(\d{4}-\d{2}-\d{2})\s+(\S+)\s+(.+)$/.exec(first)
  return <div className="ledger-changes__summary">
    {header
      ? <div><LedgerDate date={header[1]} /> <code>{header[2] !== kind && header[2] + ' '}{header[3]}</code></div>
      : <code>{first}</code>}
    {lines.map((line, index) => {
      const parts = /^(\S+)\s+(.+)$/.exec(line.trim())
      return <div className="ledger-changes__leg" key={index}>
        <code>{parts?.[1] ?? line.trim()}</code>{parts && <code>{parts[2]}</code>}
      </div>
    })}
  </div>
}

function DirectiveChange({ operation, covered }: { operation: Row; covered: boolean }) {
  const { type, kind } = operation
  const historical = type === 'replace' || type === 'delete'
  const pair = simplePostings(operation)
  if (pair) return <section className="ledger-changes__operation">
    <div className="ledger-posting">
      <div><h2><bdi>{pair.text}</bdi></h2><LedgerDate date={pair.date} /></div>
      <strong className="ledger-posting__amount">{amount(pair.number)} <span>{pair.currency}</span></strong>
    </div>
    {!covered && <>
      <div className="ledger-changes__leg"><code>{pair.from}</code><code>{amount('-' + pair.number)} {pair.currency}</code></div>
      <div className="ledger-changes__leg"><code>{pair.to}</code><code>{amount(pair.number, true)} {pair.currency}</code></div>
    </>}
  </section>
  const label = type === 'delete' ? t('changes.delete') : type === 'replace' ? t('changes.replace') : t('changes.insert')
  const before = value(operation.old_directive) || (type === 'delete' ? value(operation.diff) : '')
  const after = type === 'delete' ? '' : insertedText(operation)
  // Localize Core's standard warning but never replace a specific warning from the review.
  const warning = value(operation.warning)
  const standard = kind === 'balance' ? t('changes.dayStart') : kind === 'pad' ? t('changes.pad') : ''
  const localized = (kind === 'balance' && warning === 'Checks the account subtree at the start of the given date.')
    || (kind === 'pad' && warning === 'Padding can change when earlier postings change.')
  return <section className="ledger-changes__operation ledger-directive">
    <strong>
      {!historical && kind === 'open' ? t('mcpApproval.account_open_preview')
        : !historical && kind === 'close' ? t('mcpApproval.account_close_preview')
        : <>{label} <code>{value(kind)}</code></>}
      {historical && <span className="ledger-changes__warning"> · {t('changes.historical')}</span>}
      {!!operation.risk && <span className="ledger-changes__warning"> · {operation.risk === 'high' ? t('changes.highRisk') : value(operation.risk)}</span>}
    </strong>
    {historical && <>
      <code>{value(operation.source_path)}:{value(operation.source_start_line)}</code>
      <p>{t('changes.reason')} · {value(operation.review_reason)}</p>
    </>}
    {standard && <p className="ledger-changes__warning">{standard}</p>}
    {warning && !localized && warning !== standard && <p className="ledger-changes__warning">{warning}</p>}
    {before && <><span>{t('mcpApproval.before')}</span><DirectiveSummary text={before} kind={kind} /></>}
    {after && <>{historical && <span>{t('mcpApproval.after')}</span>}<DirectiveSummary text={after} kind={kind} /></>}
  </section>
}

/** Keep source order, but never bury a historical edit below dozens of folded rows. */
function DirectiveChanges({ operations, covered }: { operations: Row[]; covered: boolean }) {
  const groups: Row[][] = []
  const batchable = (row: Row) => row.type === 'insert' && !row.warning && !row.risk
    && !['close', 'balance', 'pad'].includes(value(row.kind))
  for (const row of operations) {
    const previous = groups[groups.length - 1]
    if (batchable(row) && previous && batchable(previous[0]) && previous[0].kind === row.kind) {
      previous.push(row)
    } else {
      groups.push([row])
    }
  }
  return <>{groups.map((group, i) => {
    const rows = group.map((row, j) => <DirectiveChange key={j} operation={row} covered={covered} />)
    if (group.length <= 4) return <Fragment key={i}>{rows}</Fragment>
    return <details key={i} className="ledger-changes__batch">
      <summary>{t('changes.insert')} <code>{value(group[0].kind)}</code> × {group.length}</summary>
      {rows}
    </details>
  })}</>
}

/** Shared by the chat preview and the authenticated browser. Never parse ledger text as Markdown. */
export function LedgerChangeReview({ operations, impact, diff, diffLabel, expandDiff = false }: {
  operations: unknown[]
  impact: unknown
  diff: string
  diffLabel?: string
  expandDiff?: boolean
}) {
  const changes = asRecord(impact)
  const items = operations.map(item => asRecord(item) ?? {})
  const positions = impactPage(changes?.positions)
  const transfer = matchTransfer(items, positions)
  return <div className="ledger-changes">
    <ImpactSection kind="assertions" page={changes?.assertions} />
    <ImpactSection kind="padding" page={changes?.padding} />
    <DirectiveChanges operations={transfer ? [transfer.operation] : items} covered={!!transfer} />
    <Positions page={positions} opened={transfer?.opened ?? new Set()} entryCurrency={transfer?.currency} />
    <FileChanges diff={diff} label={diffLabel} expanded={expandDiff} />
  </div>
}
