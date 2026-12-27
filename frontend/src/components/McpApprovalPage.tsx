import { GuideReviewCard } from './GuideReviewCard'
import { asGuideChange } from '../api/guide'
import { Brand } from './Brand'
import { useEffect, useState } from 'react'
import { CheckCircle2, Clock, FileText } from 'lucide-react'
import { ApiResponseError } from '../api/http'
import { approveMcpProposal, getMcpProposal, rejectMcpProposal, undoMcpGuide } from '../api/mcp'
import type { McpProposalReview } from '../api/contracts/mcp'
import { t } from '../i18n'
import { asRecord, failureState, operationTitle, proposalCopy, proposalState, reviewOperations, reviewValue } from './mcp-approval-review'

export function OperationReview({ operation }: { operation: Record<string, unknown> }) {
  const before = typeof operation.old_directive === 'string' ? operation.old_directive : null
  const after = typeof operation.new_directive === 'string' ? operation.new_directive : null
  const diff = typeof operation.diff === 'string' ? operation.diff : null
  const omitted = new Set(['owner', 'repository', 'branch', 'base_head_sha', 'kind', 'title', 'summary', 'operations', 'validation', 'target_files', 'diff', 'old_directive', 'new_directive'])
  const extra = Object.entries(operation).filter(([key]) => !omitted.has(key))
  return <article className="mcp-review__operation">
    <h3><FileText size={17} aria-hidden="true" />{operationTitle(operation)}</h3>
    {before && <><p className="mcp-review__label">{t('mcpApproval.before')}</p><pre>{before}</pre></>}
    {after && <><p className="mcp-review__label">{t('mcpApproval.after')}</p><pre>{after}</pre></>}
    {diff && diff !== after && diff !== before && <pre aria-label={t('mcpApproval.exact')}>{diff}</pre>}
    {extra.length > 0 && <details open={Boolean(operation.warning || operation.risk)}><summary>{t('mcpApproval.additional')}</summary><dl>{extra.map(([key, value]) => <div key={key}><dt>{key.replace(/_/g, ' ')}</dt><dd className="mcp-review__value">{reviewValue(value)}</dd></div>)}</dl></details>}
  </article>
}

export function LedgerDiff({ diff }: { diff: string }) {
  // Render the exact bytes as text, including file headers and final newlines.
  const lines = diff.match(/[^\n]*\n|[^\n]+$/g) ?? []
  return <section className="mcp-review__diff">
    <h3>{t('mcpApproval.fullDiff')}</h3>
    <pre>{lines.map((line, index) => {
      const kind = /^(--- |\+\+\+ |@@)/.test(line) ? 'header'
        : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : undefined
      return <span key={index} data-change={kind}>{line}</span>
    })}</pre>
  </section>
}

function requestFailure(reason: unknown): string | null {
  if (!(reason instanceof ApiResponseError)) return null
  return failureState(asRecord(asRecord(reason.data)?.error)?.code)
    ?? (reason.status === 410 ? 'expired' : null)
}

export function McpApprovalPage({ proposalId }: { proposalId: string }) {
  const [proposal, setProposal] = useState<McpProposalReview | null>(null)
  const [csrfToken, setCsrfToken] = useState('')
  const [undoable, setUndoable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadState, setLoadState] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    setProposal(null); setCsrfToken(''); setError(null); setLoadState(null)
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      void getMcpProposal(proposalId).then((result) => {
        if (!cancelled) { setProposal(result.proposal); setCsrfToken(result.csrf_token) }
      }).catch((reason: unknown) => {
        if (cancelled) return
        const failure = requestFailure(reason)
        if (failure) setLoadState(failure)
        else setError(t('mcpApproval.loadError'))
      })
    })
    return () => { cancelled = true }
  }, [proposalId, refresh])
  useEffect(() => {
    // When a click straddles the deadline, only the server can decide its outcome.
    if (!proposal || busy) return
    if (proposal.status === 'active') {
      const expiresAt = Date.parse(proposal.expires_at)
      if (!Number.isFinite(expiresAt)) return
      const timer = window.setTimeout(() => {
        setCsrfToken('')
        setProposal(null)
        setLoadState('expired')
      }, Math.max(0, expiresAt - Date.now() + 1))
      return () => window.clearTimeout(timer)
    }
    if (!['queued', 'dispatching'].includes(proposal.status)) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      getMcpProposal(proposalId).then((result) => {
        if (!cancelled) { setProposal(result.proposal); setCsrfToken(result.csrf_token); setError(null) }
      }).catch(() => { if (!cancelled) setError(t('mcpApproval.loadError')) })
    }, 2500)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [proposal, proposalId, busy])
  const state = proposal ? proposalState(proposal) : loadState
  const memory = proposal?.action_type === 'guide_change'
  const change = memory && asGuideChange(proposal?.review?.guide)
  const copy = memory && state === 'active' ? { title: t('guide.review'), body: t('guide.reviewBody') }
    : state ? proposalCopy(state) : null
  const operations = reviewOperations(proposal?.review ?? null)
  const diff = proposal?.review?.diff
  const sha = proposal?.operation?.receipt?.commit_sha
  const validated = asRecord(proposal?.review?.validation)?.status === 'validated'
  const files = Array.isArray(proposal?.review?.target_files) ? proposal.review.target_files.filter((file): file is string => typeof file === 'string') : []
  const undo = async () => {
    if (!proposal || !csrfToken || busy || !undoable || state !== 'succeeded') return
    setBusy(true)
    setUndoable(false)
    try {
      const result = await undoMcpGuide(proposal.id, csrfToken)
      if (!/^[a-zA-Z0-9_-]+$/.test(result.proposal.id)) throw new Error()
      window.location.assign('/approve/' + result.proposal.id)
    } catch { setError(t('guide.undoError')) }
    finally { setBusy(false) }
  }
  const resolve = async (kind: 'approve' | 'reject') => {
    if (!proposal || !csrfToken || busy || proposalState(proposal) !== 'active') return
    setBusy(true); setError(null)
    try {
      const result = kind === 'approve' ? await approveMcpProposal(proposal.id, csrfToken) : await rejectMcpProposal(proposal.id, csrfToken)
      setLoadState(null)
      setUndoable(kind === 'approve' && !!change && change.action !== 'clear')
      setProposal(result.proposal)
    } catch (reason) {
      // A lost response may follow a successful publish. Only retry the status read.
      setProposal(null)
      setCsrfToken('')
      const failure = requestFailure(reason)
      setLoadState(failure)
      if (!failure) setError(t('mcpApproval.actionError'))
    } finally { setBusy(false) }
  }
  return <div className="mcp-review">
    <header className="page-header"><Brand href="/" /></header>
    <main className="mcp-review__content">
      <h1>{copy?.title ?? t('mcpApproval.title')}</h1>
      {copy && <p className="mcp-review__intro" role="status">{copy.body}</p>}
      {!proposal && !error && !loadState && <p role="status">{t('mcpApproval.loading')}</p>}
      {error && <div className="mcp-review__error" role="alert"><p>{error}</p><button className="workspace-button" onClick={() => setRefresh((value) => value + 1)} disabled={busy}>{t('mcpApproval.retry')}</button></div>}
      {proposal && <>
        {state === 'succeeded' && typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha) &&
          <p className="mcp-review__receipt"><CheckCircle2 size={16} aria-hidden="true" />
            {t('mcpApproval.commit')} <code>{sha}</code>
          </p>}
        {memory && state === 'succeeded' && undoable &&
          <button type="button" className="workspace-button" disabled={busy || !csrfToken} onClick={() => void undo()}>
            {t('guide.undo')}
          </button>}
        {memory && state === 'active' && (change && typeof diff === 'string' && diff
          ? <GuideReviewCard change={change} busy={busy || !csrfToken} canApprove={asRecord(proposal.review?.validation)?.status === 'CLEAN'}
              onDecide={approve => void resolve(approve ? 'approve' : 'reject')}>
              <details className="guide-diff" open={change.action === 'clear'}><summary>{t('mcpApproval.fullDiff')}</summary><LedgerDiff diff={diff} /></details>
            </GuideReviewCard>
          : <p role="alert">{t('mcpApproval.noReview')}</p>)}
        {!memory && proposal.review && <div className="mcp-review__section-heading"><h2>{t('mcpApproval.changes')} <span>{operations.length || '—'}</span></h2>
          <span className={`mcp-review__validation${validated ? ' mcp-review__validation--passed' : ''}`}>{validated ? <CheckCircle2 size={15} aria-hidden="true" /> : <Clock size={15} aria-hidden="true" />}{validated ? t('mcpApproval.validated') : t('mcpApproval.validationUnknown')}</span>
        </div>}
        {!memory && (operations.length ? operations.map((operation, index) => <OperationReview key={index} operation={operation} />) : <p>{t('mcpApproval.noReview')}</p>)}
        {!memory && typeof diff === 'string' && diff && Array.isArray(proposal.review?.operations) && <LedgerDiff diff={diff} />}
        <details className="mcp-review__details"><summary>{t('mcpApproval.details')}</summary><dl>
          <div><dt>{t('mcpApproval.branch')}</dt><dd>{proposal.target.branch}</dd></div>
          <div><dt>{t('mcpApproval.revision')}</dt><dd><code>{proposal.target.base_head_sha}</code></dd></div>
          <div><dt>{t('mcpApproval.expires')}</dt><dd>{new Date(proposal.expires_at).toLocaleString()}</dd></div>
          {files.length > 0 && <div><dt>{t('mcpApproval.files')}</dt><dd>{files.map((file) => <code key={file}>{file}<br /></code>)}</dd></div>}
        </dl></details>
        {!memory && state === 'active' && <><div className="mcp-review__actions">
          <button className="workspace-button workspace-button--primary" disabled={busy || !csrfToken || !operations.length} onClick={() => void resolve('approve')}>{busy ? t('auth.pleaseWait') : t('mcpApproval.approve')}</button>
          <button className="workspace-button" disabled={busy || !csrfToken} onClick={() => void resolve('reject')}>{t('mcpApproval.reject')}</button>
        </div><p className="mcp-review__note">{t('mcpApproval.applyNote')}</p></>}
      </>}
    </main>
  </div>
}
