import { CircleAlert, CircleCheck, FilePenLine, FilePlus2, FileText, GitBranch, GitCommitHorizontal, Github, RefreshCw, Terminal } from 'lucide-react'
import type { ReactNode } from 'react'
import { getInitialLocale, t } from '../i18n'

export function LedgerIdentity({ hosted, name, branch, entry, revision, children }: {
  hosted: boolean
  name: string
  branch?: string | null
  entry?: string | null
  revision?: string | null
  children?: ReactNode
}) {
  return <div className="workspace-github__header">
    <span className="workspace-github__icon" aria-hidden="true">{hosted ? <Github size={22}/> : <Terminal size={22}/>}</span>
    <div className="workspace-github__identity">
      <h2><bdi>{name}</bdi></h2>
      {(branch || entry || revision) && <div className="branch-line">
        {branch && <span><GitBranch size={14} aria-hidden="true"/><code>{branch}</code></span>}
        {entry && <span><FileText size={14} aria-hidden="true"/><code>{entry}</code></span>}
        {revision && <Revision sha={revision}/>}
      </div>}
    </div>
    {children}
  </div>
}

export function LedgerCheck({ passed, balance = false }: { passed: boolean; balance?: boolean }) {
  return <span className={passed ? 'ledger-status is-valid' : 'ledger-status is-warning'} role="status">
    {passed ? <CircleCheck size={15} aria-hidden="true"/> : <CircleAlert size={15} aria-hidden="true"/>}
    {passed ? t('access.checked') : balance ? t('access.balance') : t('access.unknown')}
  </span>
}

export function RecheckButton({ checking, onClick, disabled, label = t('access.retry') }: {
  checking: boolean
  onClick: () => void
  disabled?: boolean
  label?: string
}) {
  return <button type="button" className="icon-btn ledger-recheck" disabled={checking || disabled}
    aria-label={label} title={label} aria-busy={checking} onClick={onClick}>
    <RefreshCw size={17} aria-hidden="true"/>
  </button>
}

function Revision({ sha }: { sha: string }) {
  return <span className="ledger-revision" title={sha}>
    <GitCommitHorizontal size={15} aria-hidden="true"/><code>{sha.slice(0, 7)}</code>
  </span>
}

const locale = getInitialLocale()
const clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const relativeDay = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })

export function LedgerTime({ value }: { value: string }) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const now = new Date()
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  const day = date.toDateString() === now.toDateString() ? relativeDay.format(0, 'day')
    : date.toDateString() === yesterday.toDateString() ? relativeDay.format(-1, 'day')
    : date.toLocaleDateString(locale, {
      month: 'short', day: 'numeric', year: now.getFullYear() === date.getFullYear() ? undefined : 'numeric',
    })
  return <time dateTime={value} title={date.toLocaleString(locale)}>{day} {clock.format(date)}</time>
}

export function LedgerFooter({ revision, checkedAt }: { revision?: string | null; checkedAt?: string | null }) {
  if (!revision && !checkedAt) return null
  return <div className="ledger-foot">
    {revision && <Revision sha={revision}/>}
    {checkedAt && <span>{t('access.checkDate')} <LedgerTime value={checkedAt}/></span>}
  </div>
}

export function LedgerAddition({ file, content, append = false }: { file: string; content: string; append?: boolean }) {
  const lines = content.replace(/\n$/, '').split('\n').length
  const Icon = append ? FilePenLine : FilePlus2
  return <div className="ledger-addition">
    <div><Icon size={15} aria-hidden="true"/>
      <span className="visually-hidden">{append ? t('access.modify') : t('access.create')}</span>
      <code>{file}</code><strong>+{lines}</strong>
    </div>
    <pre><span aria-hidden="true">+</span><code>{content}</code></pre>
  </div>
}
