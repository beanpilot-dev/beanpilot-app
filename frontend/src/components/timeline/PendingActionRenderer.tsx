import { ChevronRight, CircleCheck, CircleMinus, CircleX, GitCommitHorizontal, History, RotateCcw } from 'lucide-react'
import { Fragment } from 'react'
import type { PendingActionSummary } from '../../api/contracts/chat'
import { t } from '../../i18n'
import { LedgerChangeReview } from '../LedgerChangeReview'
import { MarkdownText } from './MarkdownText'
import { ReviewLink } from './ReviewLink'
import { DiffBlock, isDiffContent, PlainPreviewBlock, ReviewFooter } from './ReviewArtifact'
import {
  changeSetPresentation,
  pendingActionPresentation,
  reconciliationPresentation,
  type ReconciliationPresentation,
} from './pending-action-presentation'

function ReconciliationDetails({ reconciliation, summary }: {
  reconciliation: ReconciliationPresentation
  summary?: string
}) {
  return (
    <div className="review-artifact__summary">
      {summary && <MarkdownText content={summary} />}
      <dl className="reconciliation-preview__facts">
        {reconciliation.facts.map(({ label, value }) => (
          <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>
        ))}
      </dl>
      {reconciliation.warning && <p className="reconciliation-preview__warning">{reconciliation.warning}</p>}
      {reconciliation.generatedStatements && (
        <pre className="code-block review-artifact__preview-code"><code>{reconciliation.generatedStatements}</code></pre>
      )}
    </div>
  )
}

function ReceiptBody({ action, text }: { action: PendingActionSummary; text: string }) {
  // Recognize only the host's fixed receipt format. Preserve older messages
  // verbatim if they carry additional information we cannot reconstruct.
  if (action.state === 'applied' || action.state === 'confirmed') {
    const body = text.replace(/^Review approved\.\nBeanPilot committed the reviewed change after bean-check passed\.(?:\n|$)/, '')
    const commit = /^Git commit: ([a-f0-9]{7,40})$/i.exec(body)
    if (commit) return <p className="approval-receipt__commit">
      <GitCommitHorizontal size={17} aria-hidden="true" />
      <span className="visually-hidden">{t('mcpApproval.commit')}</span><code>{commit[1]}</code>
    </p>
    if (!body) return <p>{t('agent.beanCheckPassed')}</p>
  }
  if (text === 'Preview discarded. No ledger change was committed.'
    || text === 'Could not apply this preview. No ledger change was committed.') {
    return <p>{t('approvalResolution.unchanged')}</p>
  }
  if (text === 'Expired. This preview can no longer be committed.'
    || text === 'Changes requested. This previous preview was superseded and cannot be committed.') {
    return <p>{t('approvalResolution.closed')}</p>
  }
  if (text === 'The prepared changes are stale or share ledger files. No change was published for this preview. Prepare and review a new change set.') {
    return <p>{t('approvalResolution.stale')}</p>
  }
  return <MarkdownText content={text} />
}

function PendingActionResolution({ action, text, link }: {
  action: PendingActionSummary; text?: string | null; link?: boolean
}) {
  const presentation = pendingActionPresentation(action)
  const Icon = presentation.state.tone === 'success'
    ? CircleCheck
    : presentation.state.tone === 'error'
      ? CircleX
      : action.state === 'discarded' ? CircleMinus : RotateCcw
  const resolved = action.resolved_at && new Date(action.resolved_at)
  const status = <strong>{presentation.state.label}</strong>
  return (
    <article className={`approval-receipt approval-receipt--${presentation.state.tone}`} role="status" tabIndex={-1}>
      <header className="approval-receipt__header">
        <Icon size={16} />
        {link ? <ReviewLink workflow={action.workflow_id} conversation={action.conversation_id} fallback={status}>
          {status}<ChevronRight size={14} aria-hidden="true" />
        </ReviewLink> : status}
      </header>
      {text && (
        <div className="approval-receipt__body">
          <ReceiptBody action={action} text={text} />
        </div>
      )}
      {resolved && Number.isFinite(resolved.getTime()) && <time dateTime={resolved.toISOString()} title={resolved.toLocaleString()}>
        {resolved.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}
      </time>}
    </article>
  )
}

export function PendingActionArtifact({
  action,
  fallback,
  displayOnly = false,
  collapseDisplayOnly = true,
  outcome,
  linkReceipt,
  controls,
}: {
  action: PendingActionSummary
  fallback?: string | null
  displayOnly?: boolean
  collapseDisplayOnly?: boolean
  outcome?: string
  linkReceipt?: boolean
  controls?: React.ReactNode
}) {
  const presentation = pendingActionPresentation(action)
  if (!displayOnly && !presentation.state.executable) {
    return <PendingActionResolution action={action} text={fallback || presentation.summary} link={linkReceipt} />
  }
  if (displayOnly && collapseDisplayOnly) {
    const state = outcome ?? action.state
    const reviewed = state === 'applied' || state === 'confirmed'
    const title = reviewed ? t('agent.reviewedChanges')
      : state === 'superseded' ? t('agent.previousPreview') : t('agent.changePreview')
    const label = <span className="previous-preview__summary-main"><History size={15} aria-hidden="true" />{title}</span>
    const display = action.display_summary
    if (!presentation.summary && !presentation.diff && !presentation.deletion && !presentation.reconciliation
      && !(display && typeof display === 'object' && (display.items?.length || display.review?.operations))) {
      const created = action.created_at && new Date(action.created_at)
      return <div className="previous-preview">
        <div className="previous-preview__closed">
          {reviewed ? <ReviewLink workflow={action.workflow_id} conversation={action.conversation_id}
            fallback={<>{label}<small>{t('approvalResolution.resolved')}</small></>}>
            {label}<ChevronRight size={14} aria-hidden="true" />
          </ReviewLink> : <>{label}<small>{t('approvalResolution.unavailable')}</small></>}
          {reviewed && created && Number.isFinite(created.getTime()) &&
            <time dateTime={created.toISOString()} title={created.toLocaleString()}>
              {created.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}
            </time>}
        </div>
      </div>
    }
    return (
      <details className="previous-preview">
        <summary>
          <span className="previous-preview__summary-main">
            <History size={15} />
            <span>{title}</span>
          </span>
          <small>
            {presentation.timestamp
              ? `${t('agent.previewNoLongerExecutable')} · ${presentation.timestamp}`
              : t('agent.previewNoLongerExecutable')}
          </small>
        </summary>
        <div className="previous-preview__body">
          {reviewed && <ReviewLink workflow={action.workflow_id} conversation={action.conversation_id}>
            {t('chat.approvals')}<ChevronRight size={14} aria-hidden="true" />
          </ReviewLink>}
          <PendingActionArtifact action={action} fallback={fallback} displayOnly collapseDisplayOnly={false} />
        </div>
      </details>
    )
  }

  const diff = presentation.diff || fallback || ''
  const footerNote = displayOnly ? t('agent.previewNoLongerExecutable') : null
  const display = action.display_summary
  if (display && typeof display === 'object' && display.kind === 'change_set_preview') {
    const operations = display.review?.operations ?? display.items
    const impact = display.review?.impact ?? display.impact
    const fullDiff = display.review?.diff ?? display.diff
    if (impact && Array.isArray(operations) && operations.length && typeof fullDiff === 'string' && fullDiff) {
      // Core's chat_preview emits a sealed items/diff projection only after
      // validation. Runtime reviews carry the validation record explicitly.
      const report = display.review?.validation
      const passed = !display.review || (report && typeof report === 'object'
        && 'status' in report && report.status === 'validated'
        && 'operation_count' in report && report.operation_count === operations.length)
      return <article className="change-set-card">
        <LedgerChangeReview operations={operations} impact={impact} diff={fullDiff} />
        <ReviewFooter validation={passed ? t('mcpApproval.validated') : presentation.validation}
          note={footerNote} controls={controls} />
      </article>
    }
  }
  if (display && typeof display === 'object' && display.kind === 'change_set_preview' && display.items?.length) {
    return (
      <article className="change-set-card">
        <header className="change-set-card__header"><strong>{presentation.summary}</strong></header>
        <div className="change-set-card__items">
          {display.items.map((item, index) => {
            const reconciliation = reconciliationPresentation(item)
            const title = reconciliation ? item.account || item.title || item.summary : item.summary
            return (
              <details className="change-set-card__item" key={index} open={index === 0}>
                <summary>{title || t('agent.proposalOrdinal', { index: index + 1 })}</summary>
                {reconciliation
                  ? <ReconciliationDetails reconciliation={reconciliation} summary={item.summary} />
                  : <div className="review-artifact__summary">
                      <pre className="code-block review-artifact__preview-code"><code>{item.diff || ''}</code></pre>
                    </div>}
              </details>
            )
          })}
        </div>
        <ReviewFooter validation={presentation.validation} note={footerNote} controls={controls} />
      </article>
    )
  }
  if (presentation.deletion) {
    const location = presentation.deletion.sourcePath
      ? `${presentation.deletion.sourcePath}:${presentation.deletion.sourceStartLine ?? '?'}–${presentation.deletion.sourceEndLine ?? '?'}`
      : null
    return (
      <article className="review-artifact review-artifact--deletion">
        <header className="review-artifact__header">
          <div>
            <span className="review-artifact__eyebrow">{t('agent.deletionPreview')}</span>
            <strong>{t('agent.deleteTransaction')}</strong>
          </div>
          {location && <code>{location}</code>}
        </header>
        <div className="review-artifact__summary">
          <p>{presentation.summary || t('agent.deletionSummary')}</p>
          <pre className="code-block deletion-preview__code"><code>{presentation.deletion.directive}</code></pre>
          {controls && <p>{t('agent.deletionRequiresApproval')}</p>}
        </div>
        <ReviewFooter validation={presentation.validation} note={footerNote || t('agent.deletionRequiresApproval')} controls={controls} />
      </article>
    )
  }
  if (presentation.reconciliation) {
    return (
      <article className="review-artifact reconciliation-preview">
        <header className="review-artifact__header">
          <div>
            <span className="review-artifact__eyebrow">{t('agent.previewReady')}</span>
            {presentation.title && <code>{presentation.title}</code>}
          </div>
        </header>
        <ReconciliationDetails reconciliation={presentation.reconciliation} summary={presentation.summary} />
        <ReviewFooter validation={presentation.validation} note={footerNote} controls={controls} />
      </article>
    )
  }
  if (diff && isDiffContent(diff)) {
    return <DiffBlock content={diff} title={presentation.title} validation={presentation.validation} footerNote={footerNote} controls={controls} />
  }
  if (diff) {
    return (
      <PlainPreviewBlock
        content={diff}
        summary={presentation.summary}
        title={presentation.title}
        validation={presentation.validation}
        footerNote={footerNote}
        controls={controls}
      />
    )
  }
  return (
    <article className="review-artifact">
      <header className="review-artifact__header">
        <div>
          <span className="review-artifact__eyebrow">{t('agent.previewReady')}</span>
          {presentation.title && <code>{presentation.title}</code>}
        </div>
      </header>
      <div className="review-artifact__summary">
        <MarkdownText content={presentation.summary || fallback || t('error.previewUnavailable')} />
      </div>
      <ReviewFooter validation={presentation.validation} note={footerNote} controls={controls} />
    </article>
  )
}

export function ChangeSetCard({ actions, controls }: { actions: PendingActionSummary[]; controls?: React.ReactNode }) {
  const presentation = changeSetPresentation(actions)
  return (
    <article className="change-set-card">
      <header className="change-set-card__header">
        <div>
          <span className="review-artifact__eyebrow">{t('agent.previewReady')}</span>
          <strong>{presentation.summary}</strong>
        </div>
      </header>
      <div className="change-set-card__items">
        {actions.map((action, index) => {
          const actionPresentation = pendingActionPresentation(action)
          return (
            <details className="change-set-card__item" key={action.id} open={index === 0}>
              <summary>
                <span>{actionPresentation.title ?? t('agent.proposalOrdinal', { index: index + 1 })}</span>
                <small>{actionPresentation.state.label}</small>
              </summary>
              <PendingActionArtifact action={action} />
            </details>
          )
        })}
      </div>
      {/* Legacy groups have per-member reports only. */}
      {presentation.executableCount > 0 && <footer className="review-artifact__footer">
        {controls ?? <span>{t('agent.confirmWillCommit')}</span>}
      </footer>}
    </article>
  )
}
