import type { Conversation } from '../api/contracts/chat'
import { getConversation, isPendingConversationTitle } from '../api/conversations'
import { ApiResponseError } from '../api/http'

// The title request runs independently and can outlive the chat stream.
// Give the SSE event a head start, then read just the new conversation.
const retryDelays = [1000, 1000, 2000, 4000, 8000, 12000, 16000]

export function createTitleRecovery() {
  const pending = new Map<string, () => void>()

  function watch(id: string, onReady: (conversation: Conversation) => void) {
    if (pending.has(id)) return
    const controller = new AbortController()
    let attempt = 0
    let timer = setTimeout(check, retryDelays[attempt])
    const deadline = setTimeout(stop, 60_000)

    function stop() {
      clearTimeout(timer)
      clearTimeout(deadline)
      controller.abort()
      pending.delete(id)
    }

    async function check() {
      let conversation: Conversation | undefined
      try {
        conversation = await getConversation(id, controller.signal)
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof ApiResponseError && error.status >= 400 && error.status < 500) {
          stop()
          return
        }
      }
      if (controller.signal.aborted) return
      if (conversation?.id === id && !isPendingConversationTitle(conversation)) {
        stop()
        onReady(conversation)
        return
      }
      attempt++
      if (attempt === retryDelays.length) stop()
      else timer = setTimeout(check, retryDelays[attempt])
    }

    pending.set(id, stop)
  }

  return {
    watch,
    stop(id: string) { pending.get(id)?.() },
    clear() { pending.forEach((stop) => stop()) },
  }
}
