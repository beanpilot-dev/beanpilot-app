import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { BookOpen, ChevronDown, ChevronRight, Clock, FilePenLine, FilePlus2, GitCommitHorizontal, TriangleAlert } from 'lucide-react'
import { getApprovalList } from '../api/approvals'
import type { ApprovalItem, ApprovalList, ApprovalSection, ApprovalSource } from '../api/contracts/approvals'
import { approvalPath } from '../app-navigation'
import type { ApprovalIndicator } from '../hooks/useApprovalSummary'
import { t } from '../i18n'
import { appPath } from '../runtime'
import { approvalHeading, RefreshApproval } from './ApprovalHeading'

type Filter = ApprovalSource | 'all'
const filters = ['all', 'mcp', 'chat'] as const

export function remainingTime(ms: number) {
  if (ms <= 0) return t('approvals.expired')
  if (ms < 60_000) return t('approvals.minute')
  if (ms < 3600_000) return t('approvals.minutes', { count: Math.ceil(ms / 60_000) })
  if (ms < 86400_000) return t('approvals.hours', { count: Math.floor(ms / 3600_000) })
  return t('approvals.days', { count: Math.floor(ms / 86400_000) })
}

function ApprovalRow({ item, now, open, duplicate }: {
  item: ApprovalItem; now: number; open: (path: string) => void; duplicate: boolean
}) {
  const path = approvalPath(item.source, item.id)
  const { title, description } = approvalHeading(item)
  const pending = item.state === 'active'
  const warning = item.state === 'reconciliation_required'
  const Icon = warning ? TriangleAlert : item.state === 'published' ? GitCommitHorizontal : item.kind === 'guide_change' ? BookOpen
    : item.counts?.insert && !item.counts.delete && !item.counts.replace ? FilePlus2 : FilePenLine
  const ms = Date.parse(item.expires_at) - now
  const shortId = item.id.slice(-7)
  function follow(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button || event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return
    event.preventDefault()
    open(path)
  }

  return <li>
    <a className="approval-row" href={appPath(path)} data-approval={path} onClick={follow}>
      <span className="approval-row__icon" data-warning={warning}><Icon size={18} aria-hidden="true" /></span>
      <span className="approval-row__main">
        <span className="approval-row__title"><strong>{title}</strong>{description && <span>{description}</span>}</span>
        <span className="approval-row__meta">
          {t(`approvals.${item.source}`)}
          {item.source_name && <>·<bdi title={item.source_name}>{item.source_name}</bdi></>}
          <time dateTime={item.created_at} title={t('approvals.created')}>
            {new Date(item.created_at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}
          </time>
          {duplicate && <code>#{shortId}</code>}
        </span>
      </span>
      <span className={'approval-row__state' + (warning || (pending && ms <= 300_000) ? ' approval-warning' : '')}>
        {pending ? <><Clock size={14} aria-hidden="true" />
          <time dateTime={item.expires_at} title={new Date(item.expires_at).toLocaleString()}>{remainingTime(ms)}</time></>
          : t(`approvals.${item.state}`)}
      </span>
      <ChevronRight className="approval-row__link" size={16} aria-hidden="true" />
    </a>
  </li>
}

interface SectionProps {
  section: ApprovalSection
  filter: Filter
  enabled: boolean
  approvals: ApprovalIndicator
  open: (path: string) => void
  children?: ReactNode
  toggle?: () => void
  expanded?: boolean
}

function ApprovalRows({ section, filter, enabled, approvals, open, children, toggle, expanded = true }: SectionProps) {
  // Retain a stack of cursors, not all previous pages. Re-entering a long
  // list refreshes just the visible page using the same stable cursor.
  const [pages, setPages] = useState<string[]>([])
  const [result, setLoaded] = useState<{ page: ApprovalList; offset: number; cursor: string | null } | null>()
  const [selected, setSelected] = useState(filter)
  // Reset the cursor and data without remounting the focused filter button.
  if (selected !== filter) {
    setSelected(filter)
    setPages([])
    setLoaded(undefined)
  }
  const [loading, setLoading] = useState(false)
  const [clock, setClock] = useState(() => Date.now())
  const cursor = pages[pages.length - 1] ?? null
  const loaded = approvals.visible && (!result || result.cursor === cursor) ? result : undefined
  const page = loaded?.page
  const active = enabled && approvals.visible && expanded
  useEffect(() => {
    if (!approvals.visible) setLoaded(undefined)
    if (!active) return
    const controller = new AbortController()
    setLoading(true)
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void getApprovalList(section, filter, cursor, controller.signal).then(result => {
        if (controller.signal.aborted) return
        if (approvals.acceptScope && !approvals.acceptScope(result.scope)) {
          setLoaded(null)
          return
        }
        if (!result.items.length && result.total !== null && cursor) {
          setPages(previous => previous.slice(0, -1))
          return
        }
        const now = Date.now()
        setLoaded({ page: result, offset: Date.parse(result.now) - now, cursor })
        setClock(now)
      }, () => {
        if (!controller.signal.aborted) setLoaded(null)
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    })
    return () => controller.abort()
  }, [active, section, filter, cursor, approvals.revision, approvals.visible, approvals.acceptScope])

  useEffect(() => {
    if (!active || section !== 'pending' || !loaded?.page.items.length) return
    const timer = window.setInterval(() => setClock(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [active, section, loaded])

  const partial = !!page?.unavailable_sources.length
  if (section === 'follow_up' && loaded !== null && !page?.items.length && !partial) return null
  const headingId = 'approval-' + section
  // Distinguish labels that would otherwise be identical to the minute. The
  // complete identity always stays in the destination URL.
  const labels = page?.items.map(item => JSON.stringify([item.source, item.source_name,
    item.kind, item.counts, Math.floor(Date.parse(item.created_at) / 60_000)])) ?? []
  return <section className="approval-section" aria-labelledby={headingId} aria-busy={loading}>
    <div className="approval-section__header">
      <h2 id={headingId} className={section === 'pending' ? 'visually-hidden' : undefined}>{toggle
        ? <button aria-expanded={expanded} className="approval-history" type="button" onClick={toggle}>
          {t('approvals.recent')}<ChevronDown size={16} aria-hidden="true" />
        </button>
        : t(`approvals.${section}`)}
        {page && expanded && <span title={page.total == null ? t('approvals.countUnknown') : undefined}>{page.total ?? '?'}</span>}
      </h2>
      {children}
    </div>
    {!expanded ? null : !loaded ? loaded === null
      ? <p className="approval-notice" role="alert">{t('approvals.unavailable')}
        <button type="button" className="link" onClick={approvals.refresh}>{t('mcpApproval.retry')}</button></p>
      : <p role="status">{t('app.loading')}</p>
      : <>
        {partial && !approvals.summary?.unavailable_sources.length &&
          <UnavailableSources sources={loaded.page.unavailable_sources} retry={approvals.refresh} />}
        {!loaded.page.items.length
          ? <p className="approval-empty">{partial ? t('approvals.emptySource')
            : section === 'recent' ? t('approvals.noRecent') : t('approvals.empty')}</p>
          : <ul className="approval-rows">
            {loaded.page.items.map((item, index) => <ApprovalRow key={item.source + '/' + item.id}
              duplicate={labels.indexOf(labels[index]) !== labels.lastIndexOf(labels[index])}
              item={item} now={clock + loaded.offset} open={open} />)}
          </ul>}
        {(cursor || loaded.page.next_cursor) && <div className="approval-pages">
          <button type="button" className="workspace-button" disabled={loading || !cursor}
            onClick={() => setPages(previous => previous.slice(0, -1))}>{t('approvals.previous')}</button>
          <button type="button" className="workspace-button" disabled={loading || !loaded.page.next_cursor}
            onClick={() => setPages(previous => [...previous, loaded.page.next_cursor!])}>{t('approvals.next')}</button>
        </div>}
      </>}
  </section>
}

function UnavailableSources({ sources, retry }: { sources: ApprovalSource[]; retry: () => void }) {
  return <p className="approval-notice" role="status">{t('approvals.partialSource')}
    <strong>{sources.map(source => t(`approvals.${source}`)).join(' · ')}</strong>
    <button className="link" type="button" onClick={retry}>{t('mcpApproval.retry')}</button>
  </p>
}

export function ApprovalInbox({ approvals, ledgerName, visible, onNavigate }: {
  approvals: ApprovalIndicator
  ledgerName?: string
  visible: boolean
  onNavigate: (path: string) => void
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const [recent, setRecent] = useState(true)
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLAnchorElement>()
  const top = useRef(0)
  const previous = useRef(visible)
  const previousTitle = useRef<HTMLHeadingElement>(null)
  const sources = approvals.summary?.sources
  const many = !sources || sources.length > 1
  const selection = many ? filter : 'all'

  function open(path: string) {
    top.current = container.current?.scrollTop ?? 0
    trigger.current = Array.from(container.current?.querySelectorAll<HTMLAnchorElement>('[data-approval]') ?? [])
      .find(row => row.dataset.approval === path)
    onNavigate(path)
  }
  useLayoutEffect(() => {
    if (visible && !previous.current && container.current) {
      container.current.scrollTop = top.current
      const target = trigger.current?.isConnected ? trigger.current : previousTitle.current
      target?.focus({ preventScroll: true })
      trigger.current = undefined
    }
    previous.current = visible
  }, [visible])

  const rows = { filter: selection, enabled: visible, approvals, open }
  return <div ref={container} className="workspace-home approval-inbox" hidden={!visible}>
    <main className="workspace-overview">
      <div className="workspace-overview__heading approval-page__heading">
        <h1 ref={previousTitle} tabIndex={-1}>{t('approvals.pending')}</h1>
        {ledgerName && <bdi>{ledgerName}</bdi>}
        <RefreshApproval updating={approvals.refreshing} onRefresh={approvals.refresh} />
      </div>
      {approvals.summary === null && <p className="approval-notice" role="status">{t('approvals.countUnknown')}</p>}
      {!!approvals.summary?.unavailable_sources.length &&
        <UnavailableSources sources={approvals.summary.unavailable_sources} retry={approvals.refresh} />}
      <ApprovalRows {...rows} section="pending">
        {many && <div role="group" aria-label={t('approvals.source')} className="approval-filters">
          {filters.map(source => <button key={source} type="button" aria-pressed={source === selection}
            onClick={() => setFilter(source)}>{t(`approvals.${source}`)}</button>)}
        </div>}
      </ApprovalRows>
      <ApprovalRows {...rows} section="follow_up" />
      <ApprovalRows {...rows} section="recent" expanded={recent} toggle={() => setRecent(value => !value)} />
    </main>
  </div>
}
