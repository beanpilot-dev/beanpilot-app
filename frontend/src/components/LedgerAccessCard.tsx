import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft, BookOpen, Cable, ChevronRight, ExternalLink, Eye, FilePlus2, FolderPen, HardDrive,
  Info, KeyRound, MessageSquare, ShieldCheck, SquarePen,
} from 'lucide-react'
import {
  canReadGuide, checkAccess, confirmAccess, disableAccess, getAccess, ledgerError, previewAccess,
  type LedgerStatus, type WritePreview,
} from '../api/ledger-access'
import { getModels, type ModelSettings } from '../api/models'
import { startWalkthrough } from '../api/onboarding'
import { getMcpConnections } from '../api/mcp'
import type { McpLedger } from '../api/contracts/mcp'
import { connectionMatches } from '../hooks/useMcpLedger'
import { conversationPath } from '../app-navigation'
import { t } from '../i18n'
import { LedgerAddition, LedgerCheck, LedgerFooter, LedgerIdentity, RecheckButton } from './LedgerSummary'
import { useGuideCache } from '../hooks/useGuideCache'
import { Dialog } from './Dialog'
import { GitHubDisconnect } from './GitHubDisconnect'

export type WorkspaceActions = {
  onNavigate: (path: string) => void
  canChat: boolean
  canConfigure: boolean
}

type Props = WorkspaceActions & {
  workspaceName?: string
  manageUrl?: string | null
  onGitHubRefresh?: () => Promise<void>
  ledger: LedgerStatus
  connections: boolean
  mcpLedger?: McpLedger
  justDisabled?: boolean
  onRefresh: (status?: LedgerStatus, disabled?: boolean) => void
}

type Modal = 'disable' | 'chat'
type Action = 'preview' | 'confirm' | 'disable' | 'check' | 'chat' | 'tour'

type ReviewedPlan = WritePreview & ({ kind: 'adopt' } | { kind: 'install'; file_header: string })

export function canReviewWritePreview(plan: WritePreview, target: Pick<LedgerStatus, 'repository' | 'branch' | 'entry_path'>): plan is ReviewedPlan {
  if (!plan.preview_id || !plan.head_sha || !plan.include_line || !plan.sidecar_write_dir || !plan.sidecar_main_path ||
    plan.entry_path !== target.entry_path || plan.branch !== target.branch || plan.repository !== target.repository ||
    !Array.isArray(plan.existing_files)) return false
  if (plan.kind === 'adopt') return plan.existing_files.length > 0
  return plan.kind === 'install' && !!plan.file_header && plan.existing_files.length === 0
}

function ScopePreview({ plan, manual }: { plan: ReviewedPlan; manual: boolean }) {
  return <>
    <div className="ledger-row">
      <FolderPen size={19} aria-hidden="true"/>
      <div><b>{t('access.directory')}</b><small><code>{plan.sidecar_write_dir}/</code></small></div>
    </div>
    {plan.kind === 'adopt' ? <div className="ledger-adoption">
      <h2>{t('access.found')}</h2>
      <p>{t('access.noCommit')} · {t('access.noChange')}</p>
      <code>{plan.include_line}</code>
      {plan.existing_files.length > 0 && <details>
        <summary>{t('access.reviewFiles')} ({plan.existing_files.length})</summary>
        {plan.existing_files.map(file => <div key={file}><code>{file}</code></div>)}
      </details>}
    </div> : <>
      <div className="ledger-row">
        <FilePlus2 size={19} aria-hidden="true"/>
        <div><b>{manual ? t('access.manualChanges') : t('access.installFiles')}</b><small>{t('access.oneOff')}</small></div>
      </div>
      <LedgerAddition file={plan.entry_path} content={plan.include_line} append/>
      <LedgerAddition file={plan.sidecar_main_path} content={plan.file_header}/>
    </>}
    <p className="ledger-note"><ShieldCheck size={17} aria-hidden="true"/>
      {manual ? t('access.manualCheck') : t('access.managedHint')}</p>
  </>
}

function ConnectionStatus({ ledger }: { ledger?: McpLedger }) {
  const [summary, setSummary] = useState<{ ledger: McpLedger; count: number; label?: string | null }>()
  useEffect(() => {
    if (ledger?.status !== 'ready' || !ledger.binding) return
    let current = true
    queueMicrotask(() => {
      if (!current) return
      void getMcpConnections().then(({ connections }) => {
        if (!current) return
        const matching = connections.filter(connection =>
          connection.branch === ledger.binding?.branch && connectionMatches(ledger, connection))
        setSummary({ ledger, count: matching.length, label: matching[0]?.label })
      }).catch(() => { /* The connection page handles failures and retries. */ })
    })
    return () => { current = false }
  }, [ledger])
  if (!summary || summary.ledger !== ledger || !summary.count) return <>{t('access.mcpDesc')}</>
  return summary.count === 1 && summary.label
    ? <><bdi>{summary.label}</bdi> · {t('access.connected')}</>
    : <>{t('access.connectionCount', { count: summary.count })}</>
}

export function LedgerAccessCard({
  ledger, workspaceName, manageUrl, onGitHubRefresh, connections, mcpLedger,
  canChat, canConfigure, onNavigate, onRefresh, justDisabled,
}: Props) {
  const [dialog, setDialog] = useState<Modal>()
  const [plan, setPlan] = useState<ReviewedPlan>()
  const [manual, setManual] = useState(false)
  const [model, setModel] = useState<ModelSettings>()
  const [pending, setPending] = useState<Action>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const active = useRef(true)
  const enable = useRef<HTMLButtonElement>(null)
  const previewTitle = useRef<HTMLHeadingElement>(null)
  const chatTrigger = useRef<HTMLButtonElement>(null)
  const restoreEnable = useRef(false)
  const guideCache = useGuideCache()
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  useEffect(() => {
    if (pending) return
    if (plan) {
      previewTitle.current?.focus({ preventScroll: true })
      previewTitle.current?.closest('.workspace-home')?.scrollTo(0, 0)
      restoreEnable.current = true
    } else if (restoreEnable.current) {
      enable.current?.focus()
      restoreEnable.current = false
    }
  }, [plan, manual, pending])

  const busy = !!pending
  const hosted = ledger.kind === 'github'
  const ssh = ledger.kind === 'ssh'
  const enabled = ledger.management_enabled
  const allowed = ledger.write_access !== 'read'
  const adopt = plan?.kind === 'adopt'
  const checkPassed = ledger.validation === 'CLEAN'
  const showGuide = canReadGuide(ledger)
  const showChatRow = canChat ? !hosted : canConfigure
  const sourceAccess = hosted
    ? ledger.installation_access === 'write' ? t('access.contentsWrite') : t('access.contentsRead')
    : !allowed ? t('access.mountRead') : ssh ? t('access.remoteWrite') : t('access.localWrite')
  const description = hosted ? t('access.originHint') : ssh ? t('access.sshHint') : t('access.localHint')
  const name = ledger.repository ?? (ssh ? t('access.sshLedger') : hosted ? t('access.sourceLabel') : t('access.localLedger'))

  function open(next?: Modal) {
    if (busy) return
    setDialog(next)
    setError('')
    setNotice('')
  }

  async function act(action: Action) {
    if (busy) return
    setPending(action)
    setError('')
    setNotice('')
    const csrf = ledger.csrf_token
    try {
      if (action === 'chat') {
        const settings = await getModels(null, new AbortController().signal)
        if (!active.current) return
        setModel(settings)
        setDialog('chat')
      } else if (action === 'tour' && model?.selected) {
        const { welcome_conversation } = await startWalkthrough(model.csrf_token, model.selected.id, ledger.access_id)
        if (!welcome_conversation) throw new Error()
        if (active.current) onNavigate(conversationPath(welcome_conversation.id))
      } else if (action === 'preview') {
        const preview = await previewAccess(csrf, ledger.access_id)
        if (!active.current) return
        if (!canReviewWritePreview(preview, ledger)) {
          setPlan(undefined)
          setError(t('access.stale'))
          return
        }
        setManual(false)
        setPlan(preview)
      } else if (action === 'check') {
        guideCache?.clear()
        const updated = await checkAccess(csrf)
        if (!active.current) return
        setNotice(t('access.checkOk'))
        onRefresh(updated)
      } else if (action === 'disable' || (action === 'confirm' && plan && !manual)) {
        guideCache?.clear()
        if (action === 'disable') await disableAccess(csrf, ledger.access_id)
        else await confirmAccess(csrf, plan!.preview_id)
        if (!active.current) return
        // A refresh failure must never resubmit a completed action.
        const current = await getAccess().catch(() => undefined)
        if (!active.current) return
        setDialog(undefined)
        setPlan(undefined)
        onRefresh(current, action === 'disable')
      }
    } catch (reason) {
      if (!active.current) return
      if (action === 'confirm' || action === 'preview') {
        setPlan(undefined)
        setDialog(undefined)
      }
      setError(action === 'chat' || action === 'tour' ? t('model.error') : ledgerError(reason, action === 'confirm' && !adopt))
      if (action === 'check') onRefresh({ ...ledger, validation: 'UNCHECKED' })
    } finally { if (active.current) setPending(undefined) }
  }

  const recheck = <RecheckButton checking={pending === 'check'} disabled={busy} onClick={() => void act('check')}/>
  const problem = error && <p className="access-error" role="alert">{error}</p>
  if (plan) {
    return <div className="ledger-preview" aria-busy={busy} onKeyDown={event => {
      if (event.key === 'Escape' && !busy) setPlan(undefined)
    }}>
      <button className="link" type="button" disabled={busy} onClick={() => setPlan(undefined)}>
        <ArrowLeft size={17} aria-hidden="true"/>{t('overview.navOverview')}
      </button>
      <div className="workspace-overview__heading">
        <h1 ref={previewTitle} tabIndex={-1}>{manual ? t('access.manualTitle') : adopt ? t('access.adoptTitle') : t('access.enableTitle')}</h1>
      </div>
      <LedgerIdentity hosted={hosted} name={plan.repository ?? name} branch={plan.branch} entry={plan.entry_path} revision={plan.head_sha}/>
      <ScopePreview plan={plan} manual={manual}/>
      {ssh && <p className="ledger-note">{description}</p>}
      {busy && <p role="status">{t('access.working')}</p>}
      <div className="ledger-actions">
        {!manual && !adopt && <button className="link" disabled={busy} onClick={() => setManual(true)}>{t('access.manual')}</button>}
        <button className="link quiet" disabled={busy} onClick={() => manual ? setManual(false) : setPlan(undefined)}>
          {manual ? t('setup.back') : t('conversation.cancel')}</button>
        <button className="workspace-button workspace-button--primary" disabled={busy}
          onClick={() => void act(manual ? 'preview' : 'confirm')}>
          {manual ? t('access.retry') : adopt ? t('access.adopt') : t('access.commit')}</button>
      </div>
    </div>
  }

  return <>
    <div className="workspace-overview__heading ledger-title">
      <h1>{workspaceName || name}</h1>
      {!hosted ? recheck : canChat && <button type="button" className="workspace-button workspace-button--primary"
        ref={chatTrigger} disabled={busy} onClick={() => void act('chat')}>
        <SquarePen size={17} aria-hidden="true"/>{t('nav.newConversation')}
      </button>}
    </div>
    <article className="workspace-github ledger-card" aria-busy={busy}>
      <LedgerIdentity hosted={hosted} name={name} branch={ledger.branch} entry={ledger.entry_path}>
        <div className="ledger-result">
          <LedgerCheck passed={checkPassed} balance={ledger.validation === 'BALANCE_ERRORS'}/>
          {hosted && recheck}
        </div>
      </LedgerIdentity>
      {ledger.validation === 'BALANCE_ERRORS' && <p className="access-error">{t('access.balanceHint')}</p>}
      {hosted ? <details className="github-access-options">
        <summary className="ledger-row">
          <ShieldCheck size={19} aria-hidden="true"/>
          <span><b>{t('access.origin')}</b><small>{sourceAccess}</small></span>
          <span className="link"><Info size={16} aria-hidden="true"/>{t('access.editAuth')}</span>
        </summary>
        <div className="ledger-permissions">
          <p>{description}</p>
          {manageUrl && <a className="link" href={manageUrl} target="_blank" rel="noopener noreferrer">
            {t('overview.github.manageInstallation')} <ExternalLink size={14} aria-hidden="true"/>
          </a>}
          {onGitHubRefresh && <GitHubDisconnect accessId={ledger.access_id} csrfToken={ledger.csrf_token}
            repository={ledger.repository} disabled={busy} onRefresh={onGitHubRefresh}/>}
        </div>
      </details> : <details>
        <summary className="ledger-row">
          <HardDrive size={19} aria-hidden="true"/>
          <span><b>{t('access.source')}</b>
            <small>{ssh ? t('access.ssh') : t('access.local')}{(allowed || enabled) && <> · {sourceAccess}</>}</small>
          </span>
          <span className="link" title={t('access.details')}><Info size={16} aria-hidden="true"/>
            <span className="visually-hidden">{t('access.details')}</span>
          </span>
        </summary>
        <div className="ledger-permissions"><p>{description}</p></div>
      </details>}
      <div className="ledger-row">
        {enabled ? <FolderPen size={19} aria-hidden="true"/> : <Eye size={19} aria-hidden="true"/>}
        <div>
          <b>{enabled ? t('access.managedOnly') : !hosted && !allowed ? t('access.readOnly') : t('access.write')}</b>
          <small>{enabled ? <code>{ledger.sidecar_write_dir}/</code> : justDisabled ? t('access.closedHint')
            : !hosted && !allowed ? sourceAccess : t('access.readonlyHint')}</small>
          {!allowed && hosted && <small>{t('access.denied')}</small>}
          {allowed && !enabled && !checkPassed && <small>{t('access.checkRequired')}</small>}
        </div>
        {enabled ? <button className="link" disabled={busy} onClick={() => open('disable')}>{t('access.disable')}</button>
          : (hosted || allowed) && <button ref={enable} className="workspace-button" disabled={busy || !allowed || !checkPassed}
              onClick={() => void act('preview')}>{t('access.enable')}</button>}
      </div>
      {!dialog && problem}
      {!dialog && (busy || notice) && <p role="status" className={pending && pending !== 'check' ? 'ledger-note' : 'visually-hidden'}>
        {pending === 'preview' ? t('access.preview') : busy ? t('access.working') : notice}
      </p>}
      <LedgerFooter revision={ledger.head_sha} checkedAt={ledger.checked_at}/>
    </article>
    {(connections || showGuide || showChatRow) && <section className="begin-section">
      <h2>{t('access.use')}</h2>
      {connections && <button className="ledger-row start-item" onClick={() => onNavigate('/mcp')}>
        <Cable size={19} aria-hidden="true"/>
        <span><b>{t('access.mcp')}</b><small><ConnectionStatus ledger={mcpLedger}/></small></span>
        <span className="link">{t('access.manageConnections')}<ChevronRight size={16} aria-hidden="true"/></span>
      </button>}
      {showGuide && <button className="ledger-row start-item" onClick={() => onNavigate('/ledger-guide')}>
        <BookOpen size={19} aria-hidden="true"/>
        <span><b>{t('guide.title')}</b><small><code>LEDGER.md</code></small></span>
        <span className="link">{t('access.viewGuide')}<ChevronRight size={16} aria-hidden="true"/></span>
      </button>}
      {showChatRow && <button className="ledger-row start-item" disabled={busy} ref={chatTrigger}
        onClick={() => canChat ? void act('chat') : onNavigate('/models')}>
        {canChat ? <MessageSquare size={19} aria-hidden="true"/> : <KeyRound size={19} aria-hidden="true"/>}
        <span><b>{t('access.builtIn')}</b><small>{canChat ? t('access.chatDesc') : t('access.chatOff')}</small></span>
        <span className="link">{canChat ? t('nav.newConversation') : t('access.configure')}<ChevronRight size={16} aria-hidden="true"/></span>
      </button>}
    </section>}
    {dialog && <Dialog labelledBy="access-dialog-title" busy={busy} onClose={() => open()} className="access-modal"
      restoreFocus={dialog === 'chat' ? () => chatTrigger.current?.focus() : undefined}>
      <h2 id="access-dialog-title">{dialog === 'disable' ? t('access.disableTitle') : t('access.chat')}</h2>
      <LedgerIdentity hosted={hosted} name={name} branch={ledger.branch} entry={ledger.entry_path} revision={ledger.head_sha}/>
      {dialog === 'disable' && <><p>{t('access.disableEffect')}</p><p>{t('access.disableKeep')}</p></>}
      {dialog === 'chat' && (model?.selected?.available && model.selected.domain
        ? <><p><strong>{model.selected.model}</strong> · {model.selected.domain}</p><p>{t('access.recipient')}</p>
          {model.walkthrough && <p>{t('access.guideHint')}</p>}</>
        : <p>{t('access.chatOff')}</p>)}
      {problem}
      {busy && <p role="status">{t('access.working')}</p>}
      <div className="ui-dialog__actions">
        <button autoFocus className="link quiet" disabled={busy} onClick={() => open()}>{t('conversation.cancel')}</button>
        {dialog === 'disable' && <button className="workspace-button workspace-button--danger" disabled={busy}
          onClick={() => void act('disable')}>{t('access.disableConfirm')}</button>}
        {dialog === 'chat' && (model?.selected?.available && model.selected.domain ? <>
          {model.walkthrough && <button className="workspace-button" disabled={busy} onClick={() => void act('tour')}>{t('access.guide')}</button>}
          <button className="workspace-button workspace-button--primary" disabled={busy} onClick={() => onNavigate('/playground')}>{t('access.openChat')}</button>
        </> : canConfigure && <button className="workspace-button workspace-button--primary" onClick={() => onNavigate('/models')}>{t('access.configure')}</button>)}
      </div>
    </Dialog>}
  </>
}
