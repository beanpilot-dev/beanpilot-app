import { Activity, AlertTriangle, Database, Shield, Users } from 'lucide-react'
import type { ReactNode } from 'react'
import { useEffect, useMemo, useState } from 'react'
import type { AdminDailyUsage, AdminHealth, AdminRunSummary, AdminUsageEvent, AdminUserSummary } from '../api/contracts/admin'
import { getAdminAvailability, getAdminFailures, getAdminHealth, getAdminRuns, getAdminUsage, getAdminUsers } from '../api/admin'

type AdminTab = 'users' | 'usage' | 'runs' | 'failures' | 'health'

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
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      try {
        const availability = await getAdminAvailability()
        if (cancelled) return
        setAvailable(availability.available)
        if (!availability.available) {
          setLoading(false)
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
          setError('Admin panel is unavailable from this request context.')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [])

  const totalTokens = useMemo(
    () => data.users.reduce((sum, user) => sum + user.usage.tokens, 0),
    [data.users],
  )
  const failedRuns = data.failures.length

  if (loading) {
    return <div className="admin-shell"><div className="admin-empty">Loading admin data</div></div>
  }

  if (!available) {
    return (
      <div className="admin-shell">
        <div className="admin-empty">
          <Shield size={26} />
          <span>{error ?? 'Admin panel is unavailable.'}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="admin-shell">
      <header className="admin-header">
        <div>
          <h1>Local Admin</h1>
          <p>Metadata-only operator view</p>
        </div>
        <div className="admin-metrics">
          <Metric label="Users" value={String(data.users.length)} />
          <Metric label="Tokens" value={formatNumber(totalTokens)} />
          <Metric label="Failures" value={String(failedRuns)} tone={failedRuns ? 'danger' : 'default'} />
        </div>
      </header>

      <nav className="admin-tabs" aria-label="Admin views">
        <TabButton tab="users" activeTab={activeTab} onSelect={setActiveTab} icon={<Users size={16} />} />
        <TabButton tab="usage" activeTab={activeTab} onSelect={setActiveTab} icon={<Activity size={16} />} />
        <TabButton tab="runs" activeTab={activeTab} onSelect={setActiveTab} icon={<Database size={16} />} />
        <TabButton tab="failures" activeTab={activeTab} onSelect={setActiveTab} icon={<AlertTriangle size={16} />} />
        <TabButton tab="health" activeTab={activeTab} onSelect={setActiveTab} icon={<Shield size={16} />} />
      </nav>

      <main className="admin-main">
        {activeTab === 'users' && <UsersTable users={data.users} />}
        {activeTab === 'usage' && <UsageView events={data.usageEvents} daily={data.dailyUsage} />}
        {activeTab === 'runs' && <RunsTable runs={data.runs} />}
        {activeTab === 'failures' && <RunsTable runs={data.failures} />}
        {activeTab === 'health' && <HealthView health={data.health} />}
      </main>
    </div>
  )
}

function Metric({ label, value, tone = 'default' }: { label: string; value: string; tone?: 'default' | 'danger' }) {
  return (
    <div className={`admin-metric admin-metric--${tone}`}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

function TabButton({
  tab,
  activeTab,
  onSelect,
  icon,
}: {
  tab: AdminTab
  activeTab: AdminTab
  onSelect: (tab: AdminTab) => void
  icon: ReactNode
}) {
  return (
    <button className={activeTab === tab ? 'admin-tab admin-tab--active' : 'admin-tab'} onClick={() => onSelect(tab)}>
      {icon}
      <span>{tab}</span>
    </button>
  )
}

function UsersTable({ users }: { users: AdminUserSummary[] }) {
  return (
    <div className="admin-table-wrap">
      <table className="admin-table">
        <thead>
          <tr>
            <th>User</th>
            <th>Locale</th>
            <th>Workspace</th>
            <th>Activation</th>
            <th>Tokens</th>
            <th>Last session</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
            <tr key={user.id}>
              <td>
                <strong>{user.name}</strong>
                <span>{user.email}</span>
              </td>
              <td>{user.locale ?? 'unset'}</td>
              <td>
                <strong>{user.workspace?.integration_status ?? 'none'}</strong>
                <span>{user.workspace?.name ?? ''}</span>
              </td>
              <td>{user.activation_state}</td>
              <td>{formatNumber(user.usage.tokens)}{user.usage.unknown_token_events ? ' + unknown' : ''}</td>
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
        <h2>Daily aggregates</h2>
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
        <h2>Recent events</h2>
        <div className="admin-list">
          {events.map((event) => (
            <div className="admin-list-row" key={event.id}>
              <strong>{event.event_type}</strong>
              <span>{event.status}</span>
              <span>{event.quantity ?? 'unknown'} {event.unit}</span>
              <span>{formatDate(event.created_at)}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}

function RunsTable({ runs }: { runs: AdminRunSummary[] }) {
  return (
    <div className="admin-table-wrap">
      <table className="admin-table">
        <thead>
          <tr>
            <th>Run</th>
            <th>User</th>
            <th>Status</th>
            <th>Failure</th>
            <th>Request</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.id}>
              <td className="code-data">{run.id}</td>
              <td className="code-data">{run.user_id}</td>
              <td>{run.status}{run.phase ? ` / ${run.phase}` : ''}</td>
              <td>{run.failure_code ?? ''}</td>
              <td className="code-data">{run.request_id ?? ''}</td>
              <td>{formatDate(run.created_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function HealthView({ health }: { health: AdminHealth | null }) {
  if (!health) return <div className="admin-empty">No health data</div>
  return (
    <div className="admin-health">
      <pre>{JSON.stringify(health, null, 2)}</pre>
    </div>
  )
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value)
}

function formatDate(value: string | null): string {
  if (!value) return ''
  return new Date(value).toLocaleString()
}
