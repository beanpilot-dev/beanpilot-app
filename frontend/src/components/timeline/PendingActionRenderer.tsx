import { CheckCircle2, CircleCheck, CircleX, History, RotateCcw } from 'lucide-react'
import { Fragment } from 'react'
import type { PendingActionSummary } from '../../api/contracts/chat'
import { t } from '../../i18n'
import { MarkdownText } from './MarkdownText'
import { DiffBlock, isDiffContent, PlainPreviewBlock } from './ReviewArtifact'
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

function PendingActionResolution({ action, text }: { action: PendingActionSummary; text?: string | null }) {
  const presentation = pendingActionPresentation(action)
  const Icon = presentation.state.tone === 'success'
    ? CircleCheck
    : presentation.state.tone === 'error'
      ? CircleX
      : RotateCcw
  return (
    <article className={`approval-receipt approval-receipt--${presentation.state.tone}`}>
      <header className="approval-receipt__header">
        <Icon size={16} />
        <strong>{presentation.state.label}</strong>
      </header>
      {text && (
        <div className="approval-receipt__body">
          <MarkdownText content={text} />
        </div>
      )}
    </article>
  )
}

export function PendingActionArtifact({
  action,
  fallback,
  displayOnly = false,
  collapseDisplayOnly = true,
}: {
  action: PendingActionSummary
  fallback?: string | null
  displayOnly?: boolean
  collapseDisplayOnly?: boolean
}) {
  const presentation = pendingActionPresentation(action)
  if (!displayOnly && !presentation.state.executable) {
    return <PendingActionResolution action={action} text={fallback || presentation.summary} />
  }
  if (displayOnly && collapseDisplayOnly) {
    return (
      <details className="previous-preview">
        <summary>
          <span className="previous-preview__summary-main">
            <History size={15} />
            <span>{t('agent.previousPreview')}</span>
          </span>
          <small>
            {presentation.timestamp
              ? `${t('agent.previewNoLongerExecutable')} · ${presentation.timestamp}`
              : t('agent.previewNoLongerExecutable')}
          </small>
        </summary>
        <div className="previous-preview__body">
          <PendingActionArtifact action={action} fallback={fallback} displayOnly collapseDisplayOnly={false} />
        </div>
      </details>
    )
  }

  const diff = presentation.diff || fallback || ''
  const footerNote = displayOnly ? t('agent.previewNoLongerExecutable') : null
  const display = action.display_summary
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
        <footer className="review-artifact__footer">
          <span><CheckCircle2 size={15} />{presentation.validation || t('agent.beanCheckPassed')}</span>
          <span>{footerNote || t('agent.confirmWillCommit')}</span>
        </footer>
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
        </div>
        <footer className="review-artifact__footer">
          <span><CheckCircle2 size={15} />{presentation.validation || t('agent.beanCheckPassed')}</span>
          <span>{footerNote || t('agent.deletionRequiresApproval')}</span>
        </footer>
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
        <footer className="review-artifact__footer">
          <span><CheckCircle2 size={15} />{presentation.validation || t('agent.beanCheckPassed')}</span>
          <span>{footerNote || t('agent.confirmWillCommit')}</span>
        </footer>
      </article>
    )
  }
  if (diff && isDiffContent(diff)) {
    return <DiffBlock content={diff} title={presentation.title} validation={presentation.validation} footerNote={footerNote} />
  }
  if (diff) {
    return (
      <PlainPreviewBlock
        content={diff}
        summary={presentation.summary}
        title={presentation.title}
        validation={presentation.validation}
        footerNote={footerNote}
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
      <footer className="review-artifact__footer">
        <span><CheckCircle2 size={15} />{presentation.validation || t('agent.beanCheckPassed')}</span>
        <span>{footerNote || t('agent.confirmWillCommit')}</span>
      </footer>
    </article>
  )
}

export function ChangeSetCard({ actions }: { actions: PendingActionSummary[] }) {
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
      {presentation.executableCount > 0 && (
        <footer className="review-artifact__footer">
          <span><CheckCircle2 size={15} />{t('agent.beanCheckPassed')}</span>
          <span>{t('agent.confirmWillCommit')}</span>
        </footer>
      )}
    </article>
  )
}
