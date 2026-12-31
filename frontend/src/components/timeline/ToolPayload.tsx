import { useState } from 'react'
import { ArrowUpRight, Braces } from 'lucide-react'
import type { ToolDetail } from '../../api/tool-details'
import { t } from '../../i18n'
import { ReviewLink } from './ReviewLink'

// Keep nested rows distinct. Render plain text in both modes, even for
// markdown, HTML, and provider-controlled field names in query results.
function Fields({ data, depth = 0 }: { data: object; depth?: number }) {
  if (depth >= 6 || !Object.keys(data).length) return <>{JSON.stringify(data)}</>
  return <dl>{Object.entries(data).map(([field, value]) => {
    const simple = Array.isArray(value) && value.length && value.every(item => typeof item === 'string')
    const nested = value !== null && typeof value === 'object' && !simple
    return <div key={field} className={nested ? 'tool-fields__group' : undefined}>
      <dt>{Array.isArray(data) ? `[${field}]` : field}</dt>
      <dd>{nested ? <Fields data={value} depth={depth + 1} />
        : simple ? value.join(', ') : value === '' ? '""' : String(value)}</dd>
    </div>
  })}</dl>
}

export function ToolPayload({ call, conversation }: { call: ToolDetail; conversation?: string }) {
  const [json, setJson] = useState(false)
  function content(data: Record<string, unknown>, empty: string) {
    if (json) return <pre>{JSON.stringify(data, null, 2)}</pre>
    return Object.keys(data).length ? <Fields data={data} /> : <span>{empty}</span>
  }
  return <div className="tool-payload">
    <button type="button" className="tool-payload__json" aria-pressed={json} onClick={() => setJson(!json)}>
      <Braces size={14} aria-hidden="true" />JSON
    </button>
    <div>
      <h3>{t('processing.arguments')}</h3>
      {content(call.arguments, t(call.truncated ? 'processing.noFields' : 'processing.noArguments'))}
    </div>
    <div>
      <h3>{t('processing.result')}</h3>
      {content(call.result, t('processing.noFields'))}
      {call.workflow_id && <ReviewLink workflow={call.workflow_id} conversation={conversation}>
        <ArrowUpRight size={14} aria-hidden="true" />{t('chat.approvals')}
      </ReviewLink>}
    </div>
    {call.truncated && <p>{t('processing.partial')}</p>}
  </div>
}
