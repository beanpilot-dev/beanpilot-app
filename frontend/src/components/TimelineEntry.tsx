import { memo } from 'react'
import type { Message } from '../hooks/chat-state'
import { ProcessingTrace } from './timeline/ProcessingTrace'
import { TimelineMessage } from './timeline/TimelineMessage'

interface Props {
  message: Message
}

export const TimelineEntry = memo(function TimelineEntry({ message }: Props) {
  const isPending = message.requireUserInput && !message.isStreaming
  const isError = message.role === 'agent'
    && (message.content.startsWith('Error: ') || message.content.startsWith('错误：'))
  const entryClass = ['tl-entry']
  if (message.role === 'user') entryClass.push('tl-entry--user')
  if (message.role === 'system') entryClass.push('tl-entry--system')
  if (isError) entryClass.push('tl-entry--error')
  if (isPending) entryClass.push('tl-entry--pending')

  return (
    <div className={entryClass.join(' ')}>
      <div className="tl-entry__body">
        <ProcessingTrace message={message} />
        <TimelineMessage message={message} />
      </div>
    </div>
  )
})
