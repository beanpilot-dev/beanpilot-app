import { Activity, Check, ChevronDown, CircleAlert, Copy, HelpCircle, RotateCw, Shield } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Brand } from '../components/Brand'
import { t } from '../i18n'
import { getLandingUrl, useAppOrigins } from '../lib/host'
import { appPath } from '../runtime'
import type { AdminDailyUsage, AdminHealth, AdminRunSummary, AdminUsageEvent, AdminUserSummary } from '../api/contracts/admin'
import { getAdminAvailability, getAdminFailures, getAdminHealth, getAdminRuns, getAdminUsage, getAdminUsers } from '../api/admin'

const tabs = ['users', 'usage', 'runs', 'failures', 'health'] as const
type AdminTab = typeof tabs[number]

interface AdminData {
  users: AdminUserSummary[]
  usageEvents: AdminUsageEvent[]
  dailyUsage: AdminDailyUsage[]
  runs: AdminRunSummary[]
  failures: AdminRunSummary[]
  health: AdminHealth | null
}

const initialData: AdminData = {
  users: [],
  usageEvents: [],
  dailyUsage: [],
  runs: [],
  failures: [],
  health: null,
}

export function AdminView() {
  const [available, setAvailable] = useState<boolean | null>(null)
  const [activeTab, setActiveTab] = useState<AdminTab>('users')
  const [data, setData] = useState<AdminData>(initialData)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const origins = useAppOrigins()
  const guide = getLandingUrl(window.location.origin, '/guide', origins)

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      try {
        const availability = await getAdminAvailability()
        if (cancelled) return
        if (!availability.available) {
          setAvailable(false)
          setData(initialData)
          return
        }
        const [users, usage, runs, failures, health] = await Promise.all([
          getAdminUsers(),
          getAdminUsage(),
          getAdminRuns(),
          getAdminFailures(),
          getAdminHealth(),
        ])
        if (cancelled) return
        setAvailable(true)
        setData({
          users: users.users,
          usageEvents: usage.recent_events,
          dailyUsage: usage.daily,
          runs: runs.runs,
          failures: failures.failures,
          health,
        })
      } catch {
        if (!cancelled) {
          setAvailable(false)
          setData(initialData)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [revision])

  const totalTokens = useMemo(
    () => data.users.reduce((sum, user) => sum + user.usage.tokens, 0),
    [data.users],
  )
  const failedRuns = data.failures.length

  function refresh() {
    if (loading) return
    setLoading(true)
    setRevision(value => value + 1)
  }

  return <div className="admin-shell">
    <header className="admin-header">
      <Brand href={appPath('/')} />
      {guide && <a href={guide} target="_blank" rel="noopener noreferrer">
        <HelpCircle size={16} aria-hidden="true" />{t('setup.help')}
      </a>}
    </header>
    <main className="workspace-overview" aria-busy={loading}>
      <div className="workspace-overview__heading">
        <h1>{t('admin.title')}</h1>
        <button type="button" className="icon-btn admin-refresh" disabled={loading} onClick={refresh}
          aria-label={t('admin.refresh')} title={t('admin.refresh')}>
          <RotateCw size={18} aria-hidden="true" />
        </button>
      </div>
      {available === null ? <p role="status">{t('app.loading')}</p> : !available ?
        <p className="admin-empty" role="status"><Shield size={20} aria-hidden="true" />{t('admin.unavailable')}</p>
        : <>
          <dl className="admin-metrics">
            <div><dt>{t('admin.users')}</dt><dd>{formatNumber(data.users.length)}</dd></div>
            <div><dt>{t('admin.tokens')}</dt><dd>{formatNumber(totalTokens)}</dd></div>
            <div><dt>{t('admin.failures')}</dt><dd data-danger={failedRuns > 0}>{formatNumber(failedRuns)}</dd></div>
          </dl>
          <nav className="admin-tabs" aria-label={t('admin.title')}>
            {tabs.map(tab => <button type="button" key={tab} aria-pressed={activeTab === tab}
              onClick={() => setActiveTab(tab)}>{t(`admin.${tab}`)}</button>)}
          </nav>
          <section aria-label={t(`admin.${activeTab}`)} className="admin-main" key={activeTab}>
            {activeTab === 'users' && <UsersTable users={data.users} />}
            {activeTab === 'usage' && <UsageView events={data.usageEvents} daily={data.dailyUsage} />}
            {activeTab === 'runs' && <RunsTable runs={data.runs} />}
            {activeTab === 'failures' && <RunsTable runs={data.failures} failed />}
            {activeTab === 'health' && <HealthView health={data.health} />}
          </section>
        </>}
    </main>
    {guide && <footer className="admin-footer">
      <a href={getLandingUrl(window.location.origin, '/privacy', origins)}>{t('setup.privacy')}</a>
      <a href={getLandingUrl(window.location.origin, '/security', origins)}>{t('setup.security')}</a>
      <a href={guide}>{t('setup.documentation')}</a>
    </footer>}
  </div>
}

function UsersTable({ users }: { users: AdminUserSummary[] }) {
  if (!users.length) return <p className="admin-empty">{t('admin.empty')}</p>
  return (
    <div className="admin-table-wrap" role="region" tabIndex={0} aria-label={t('admin.users')}>
      <table className="admin-table">
        <thead>
          <tr>
            <th scope="col">{t('admin.user')}</th>
            <th scope="col">{t('admin.locale')}</th>
            <th scope="col">{t('admin.workspace')}</th>
            <th scope="col">{t('admin.activation')}</th>
            <th scope="col">{t('admin.tokens')}</th>
            <th scope="col">{t('admin.lastSession')}</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
            <tr key={user.id}>
              <td>
                <strong>{user.name}</strong>
                <span>{user.email}</span>
              </td>
              <td>{user.locale ?? '—'}</td>
              <td>
                <strong>{user.workspace?.integration_status ?? '—'}</strong>
                <span>{user.workspace?.name ?? ''}</span>
              </td>
              <td>{user.activation_state}</td>
              <td>{formatNumber(user.usage.tokens)}{user.usage.unknown_token_events ? ' + ' + t('admin.unknown') : ''}</td>
              <td>{formatDate(user.latest_session_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function UsageView({ events, daily }: { events: AdminUsageEvent[]; daily: AdminDailyUsage[] }) {
  return (
    <div className="admin-split">
      <section>
        <h2>{t('admin.daily')}</h2>
        {!daily.length && <p className="admin-empty">{t('admin.empty')}</p>}
        <div className="admin-list">
          {daily.map((row) => (
            <div className="admin-list-row" key={`${row.day}:${row.event_type}:${row.unit}`}>
              <strong>{row.day}</strong>
              <span>{row.event_type}</span>
              <span>{formatNumber(row.quantity)} {row.unit}</span>
            </div>
          ))}
        </div>
      </section>
      <section>
        <h2>{t('admin.recent')}</h2>
        {!events.length && <p className="admin-empty">{t('admin.empty')}</p>}
        <div className="admin-list">
          {events.map((event) => (
            <div className="admin-list-row" key={event.id}>
              <strong>{event.event_type}</strong>
              <span>{event.status}</span>
              <span>{event.quantity ?? t('admin.unknown')} {event.unit}</span>
              <span>{formatDate(event.created_at)}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}

function RunRow({ run, failed }: { run: AdminRunSummary; failed: boolean }) {
  const [copy, setCopy] = useState<'copied' | 'manual'>()
  const runId = useRef<HTMLElement>(null)

  async function copyId() {
    try {
      await navigator.clipboard.writeText(run.id)
      setCopy('copied')
    } catch {
      const selection = window.getSelection()
      if (runId.current && selection) selection.selectAllChildren(runId.current)
      setCopy('manual')
    }
  }

  return <li className="admin-run">
    {failed ? <CircleAlert size={18} aria-hidden="true" /> : <Activity size={18} aria-hidden="true" />}
    <details>
      <summary>
        <strong>{run.failure_code ?? run.status} <ChevronDown size={14} aria-hidden="true" /></strong>
        <span><time dateTime={run.created_at}>{formatDate(run.created_at)}</time> · <code ref={runId}>{run.id}</code></span>
      </summary>
      <dl>
        <div><dt>{t('admin.user')}</dt><dd><code>{run.user_id}</code></dd></div>
        <div><dt>{t('admin.status')}</dt><dd>{run.status}{run.phase && ' / ' + run.phase}</dd></div>
        {run.request_id && <div><dt>{t('admin.request')}</dt><dd><code>{run.request_id}</code></dd></div>}
      </dl>
    </details>
    <button className="icon-btn" type="button" onClick={copyId} aria-label={t('admin.copyRun') + ' ' + run.id}
      title={t('admin.copyRun')}>
      {copy === 'copied' ? <Check size={17} aria-hidden="true" /> : <Copy size={17} aria-hidden="true" />}
    </button>
    {copy && <span role="status" className={copy === 'copied' ? 'visually-hidden' : 'admin-manual'}>{t(`admin.${copy}`)}</span>}
  </li>
}

function RunsTable({ runs, failed = false }: { runs: AdminRunSummary[]; failed?: boolean }) {
  if (!runs.length) return <p className="admin-empty">{t(failed ? 'admin.noFailures' : 'admin.empty')}</p>
  return <ul>{runs.map(run => <RunRow key={run.id} run={run} failed={failed} />)}</ul>
}

function HealthView({ health }: { health: AdminHealth | null }) {
  if (!health) return <p className="admin-empty">{t('admin.empty')}</p>
  const core = health.agent_core
  return <dl className="admin-health">
    <div><dt>{t('admin.database')}</dt><dd>{health.database.status} · {formatNumber(health.database.duration_ms)} ms</dd></div>
    <div><dt>Agent Core</dt><dd>
      {typeof core.status === 'string' ? core.status : '—'}
      {typeof core.status_code === 'number' && ' · ' + core.status_code}
      {typeof core.version === 'string' && ' · ' + core.version}
    </dd></div>
    <div><dt>{t('admin.migration')}</dt><dd><code>{health.migrations.latest_required_at}</code></dd></div>
    {Object.entries(health.feature_flags).map(([name, enabled]) =>
      <div key={name}><dt><code>{name}</code></dt><dd>{t(enabled ? 'admin.enabled' : 'admin.disabled')}</dd></div>)}
  </dl>
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value)
}

function formatDate(value: string | null): string {
  if (!value) return ''
  return new Date(value).toLocaleString()
}
