import type { ChatChunk } from './contracts/chat'
import { apiFetch, BASE, readErrorDetail } from './http'

export function streamChat(
  message: string,
  contextId: string | null,
  filePaths: string[],
  clientRequestId: string,
  onChunk: (chunk: ChatChunk) => void,
  onErrorChunk: (chunk: ChatChunk) => void,
  onDone: () => void,
  onError: (err: Error, streamStarted: boolean) => void,
): AbortController {
  const ctrl = new AbortController()
  let streamStarted = false

  apiFetch(`${BASE}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      context_id: contextId || undefined,
      file_paths: filePaths,
      client_request_id: clientRequestId,
      history_mode: 'incremental',
    }),
    signal: ctrl.signal,
    credentials: 'include',
  })
    .then(async (res) => {
      if (!res.ok || !res.body) {
        const detail = await readErrorDetail(res)
        throw new Error(detail)
      }
      streamStarted = true
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          const data = line.slice(6).trim()
          if (data === '[DONE]') { onDone(); return }
          try {
            const parsed = JSON.parse(data)
            if (parsed.type === 'fatal') {
              onErrorChunk(parsed)
              continue
            }
            if (parsed.type === 'error') {
              onErrorChunk(parsed)
              continue
            }
            onChunk(parsed)
          } catch { /* skip malformed */ }
        }
      }
      onDone()
    })
    .catch((err) => { if (!ctrl.signal.aborted) onError(err, streamStarted) })

  return ctrl
}
