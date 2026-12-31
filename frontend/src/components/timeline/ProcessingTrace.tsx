import { useState } from 'react'
import { Check, ChevronDown, ChevronRight, Circle, CircleAlert, ClipboardCheck, ListChecks, LoaderCircle } from 'lucide-react'
import type { Message } from '../../hooks/chat-state'
import { useToolDetails } from '../../hooks/chat-tool-details'
import { getInitialLocale, t } from '../../i18n'
import { processingTracePresentation, type ToolStep } from './processing-presentation'
import { ToolPayload } from './ToolPayload'

function ToolRow({ step, conversation }: { step: ToolStep; conversation?: string }) {
  const [expanded, setExpanded] = useState(false)
  const { name, state, detail } = step
  const [Icon, status] = step.review ? [ClipboardCheck, t('processing.prepared')]
    : detail?.outcome === 'guide_suggestion' ? [Check, t('processing.suggested')]
      : state === 'completed' ? [Check, t('trace.completed')]
        : state === 'failed' ? [CircleAlert, t('status.failed')]
          : state === 'started' ? [LoaderCircle, t('trace.inProgress')]
            : [Circle, t('processing.unreported')]
  const label = <>
    <span>{name ? t(`tool.${name}`) : t('processing.tool')}</span>
    {name && <code>{name}</code>}
    <small><Icon size={15} aria-hidden="true" />{status}</small>
  </>
  return <li data-state={state}>
    {detail ? <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="tool-step"><ChevronRight size={15} aria-hidden="true" />{label}</summary>
      {expanded && <ToolPayload call={detail} conversation={conversation} />}
    </details> : <div className="tool-step">{label}</div>}
  </li>
}

export function ProcessingTrace({ message }: { message: Message }) {
  if (!message.trace && !message.processing && !message.storedToolRun) return null
  return <Trace message={message} />
}

function Trace({ message }: { message: Message }) {
  const [open, setOpen] = useState(false)
  const details = useToolDetails(message, open)
  const trace = processingTracePresentation(
    details.trace === message.trace ? message : { ...message, trace: details.trace }, details.calls,
  )
  if (!trace) return null
  const { title, active, failed, waiting, steps, count, milestones, mutation } = trace
  const Icon = failed ? CircleAlert : waiting ? Circle : active ? LoaderCircle : ListChecks
  const heading = <>
    <Icon size={17} aria-hidden="true" className={active && !waiting ? 'spin' : undefined} />
    <span role="status">{title}</span>
    {count !== undefined && <span className="processing-trace__count">{t('processing.detailRepeatCount', { count })}</span>}
  </>
  const hasDetails = steps.length > 0 || milestones.length > 0 || !!message.storedToolRun
  const conversation = (message.trace ?? message.storedToolRun)?.conversation_id
  const readOnly = message.processing?.ledgerMutationState === 'read_only' && !failed
  return (
    <section lang={getInitialLocale()} className={`processing-trace processing-trace--${failed ? 'failed' : active ? 'active' : 'complete'}`}>
      {hasDetails ? <details onToggle={event => setOpen(event.currentTarget.open)}>
        <summary>{heading}<ChevronDown size={15} aria-hidden="true" /></summary>
        {!!steps.length && <ol className="processing-trace__steps" aria-label={t('processing.toolDetails')}>
          {steps.map(step => <ToolRow key={step.key} step={step} conversation={conversation} />)}
        </ol>}
        {details.loading && <p role="status">{t('processing.loading')}</p>}
        {details.error && <p role="status">{t('processing.loadError')}{' '}
          <button type="button" className="link" onClick={details.retry}>{t('guide.retry')}</button>
        </p>}
        {!!milestones.length && !steps.length && <ul className="processing-trace__milestones">
          {milestones.map((text, index) => <li key={index}>{text}</li>)}
        </ul>}
        {readOnly && <p className="processing-trace__mutation">{mutation}</p>}
      </details> : <div className="processing-trace__summary">{heading}</div>}
      {mutation && (!readOnly || !hasDetails) && <p className="processing-trace__mutation">{mutation}</p>}
    </section>
  )
}
