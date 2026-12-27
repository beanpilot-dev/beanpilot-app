import type { ChatChunk } from '../api/contracts/chat'
import { isContentDelta } from './chat-stream-updates'

const CACHE_INTERVAL_MS = 500

// One buffer per request. Metadata and terminal events must observe all earlier
// text, including deltas received since the last animation frame.
export function createChatStreamBuffer(
  apply: (chunk: ChatChunk) => void,
  persist: () => void,
) {
  let pending: ChatChunk | undefined
  let frame: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function drain() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    if (!pending) return
    const chunk = pending
    pending = undefined
    apply(chunk)
  }

  function flush() {
    drain()
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
    persist()
  }

  function scheduleSave() {
    // A fixed interval avoids starving recovery during a continuous stream.
    timer ??= setTimeout(flush, CACHE_INTERVAL_MS)
  }

  function push(chunk: ChatChunk) {
    if (!isContentDelta(chunk)) {
      drain()
      apply(chunk)
      return
    }
    if (pending) pending.content += chunk.content
    else pending = { ...chunk }
    frame ??= requestAnimationFrame(drain)
    // A hidden tab may pause animation frames while still receiving data.
    scheduleSave()
  }

  return { push, drain, scheduleSave, flush }
}
