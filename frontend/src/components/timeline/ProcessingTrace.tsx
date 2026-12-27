import { ChevronDown, Circle, CircleCheck, CircleX, Loader2 } from 'lucide-react'
import type { Message } from '../../hooks/chat-state'
import { t } from '../../i18n'
import {
  ActivityGroupPresentation,
  processingTracePresentation,
  ProcessingStatusPresentation,
} from './processing-presentation'

function ProcessingStatusIcon({ presentation }: { presentation: ProcessingStatusPresentation }) {
  if (presentation.icon === 'failed') return <CircleX size={15} />
  if (presentation.icon === 'complete') return <CircleCheck size={15} />
  if (presentation.icon === 'waiting') return <Circle size={15} />
  return <Loader2 className="spin" size={15} />
}

function ActivityDetails({ groups }: { groups: ActivityGroupPresentation[] }) {
  return (
    <div className="processing-trace__details">
      {groups.map((group) => (
        <div className="processing-trace__detail-group" key={group.key}>
          <strong>{group.label}</strong>
          {group.activities.map((activity) => (
            <p key={activity.key}>
              {activity.label}
              {activity.count > 1 ? ` ${t('processing.detailRepeatCount', { count: activity.count })}` : ''}
            </p>
          ))}
        </div>
      ))}
    </div>
  )
}

export function ProcessingTrace({ message }: { message: Message }) {
  const presentation = processingTracePresentation(message)
  if (!presentation) return null

  if (presentation.kind === 'technical') {
    return (
      <section className="processing-trace processing-trace--technical">
        <details>
          <summary>
            <span className="processing-trace__summary-main">
              <Circle size={15} />
              <span>{t('processing.viewDetails')}</span>
            </span>
            <span className="processing-trace__summary-meta">
              {t('processing.technicalDetails')}
              <ChevronDown size={15} />
            </span>
          </summary>
          <div className="processing-trace__body">
            <ActivityDetails groups={presentation.detailGroups} />
          </div>
        </details>
      </section>
    )
  }

  const hasTechnicalDetails = presentation.detailGroups.length > 0
  return (
    <section className={`processing-trace ${presentation.isComplete ? 'processing-trace--complete' : 'processing-trace--active'} ${presentation.failed ? 'processing-trace--failed' : ''}`}>
      <div className="processing-trace__summary">
        <span className="processing-trace__summary-main">
          <ProcessingStatusIcon presentation={presentation} />
          <span>{presentation.label}</span>
        </span>
        {hasTechnicalDetails && (
          <span className="processing-trace__summary-meta">
            {t('processing.viewDetails')}
          </span>
        )}
      </div>
      {presentation.mutationDetail && <p className="processing-trace__mutation">{presentation.mutationDetail}</p>}
      {hasTechnicalDetails && (
        <details className="processing-trace__technical">
          <summary>
            <span>{t('processing.technicalDetails')}</span>
            <ChevronDown size={15} />
          </summary>
          <div className="processing-trace__body">
            <ActivityDetails groups={presentation.detailGroups} />
          </div>
        </details>
      )}
    </section>
  )
}
