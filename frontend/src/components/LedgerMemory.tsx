import { Eye, FileText, GitCommitHorizontal, MessageSquare, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { clearGuide, fetchGuide, fetchGuideDocument, type GuideDocument } from '../api/guide'
import { useGuideCache } from '../hooks/useGuideCache'
import { t } from '../i18n'
import { Dialog } from './Dialog'

type Notice = 'stale' | 'unchanged' | 'cleared' | 'unknown' | 'error'

// Only v1 headings and list markers have presentation semantics. All content,
// including Markdown links and HTML in older documents, remains plain text.
export function GuideText({ text, raw }: { text: string; raw: boolean }) {
  if (raw) return <pre>{text}</pre>
  return <>{text.split(/\r?\n/).map((line, index) => {
    if (!line.trim()) return null
    const heading = /^#{1,6} (.+)/.exec(line)
    return heading ? <h3 key={index}><bdi>{heading[1]}</bdi></h3>
      : <p key={index}><bdi data-rule={line.startsWith('- ') || undefined}>{line.replace(/^- /, '')}</bdi></p>
  })}</>
}

export interface GuideChat {
  currentId: string | null
  canCreate: boolean
  open: (id: string | null) => void
}

export async function guideDestination(chat: GuideChat, binding: string, signal: AbortSignal) {
  const candidates: (string | null)[] = []
  if (chat.currentId) candidates.push(chat.currentId)
  if (chat.canCreate) candidates.push(null)
  for (const id of candidates) {
    if (signal.aborted) return
    const panel = await fetchGuide(id, signal).catch(() => undefined)
    if (panel?.state === 'available' && panel.binding === binding) return id
  }
}

function UpdateInChat({ chat, binding, disabled }: { chat: GuideChat; binding: string; disabled: boolean }) {
  const [id, setId] = useState<string | null>()
  useEffect(() => {
    const controller = new AbortController()
    void guideDestination(chat, binding, controller.signal).then(result => {
      if (!controller.signal.aborted) setId(result)
    })
    return () => controller.abort()
  }, [chat.currentId, chat.canCreate, binding])
  return id === undefined ? null : <button type="button" className="workspace-button workspace-button--primary"
    disabled={disabled} onClick={() => chat.open(id)}>
    <MessageSquare size={15} aria-hidden="true" />{t('guide.updateInChat')}
  </button>
}

interface GuideAccess {
  binding?: string
  csrf?: string
  readOnly?: boolean
}

export function useLedgerMemory({ binding, csrf, readOnly }: GuideAccess) {
  const cache = useGuideCache()
  const [doc, setDoc] = useState<GuideDocument | undefined>(() => cache?.read(binding, csrf))
  const [notice, setNotice] = useState<Notice>()
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(!doc)
  const request = useRef<AbortController | null>(null)

  async function load() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setConfirm(false)
    setBusy(true)
    setNotice(undefined)
    try {
      const current = cache ? await cache.load(binding, controller.signal) : await fetchGuideDocument(controller.signal)
      if (binding && current.binding !== binding) throw new Error('guide_unavailable')
      if (!controller.signal.aborted) setDoc(current)
    } catch {
      if (!controller.signal.aborted) {
        setDoc(undefined)
        setNotice('error')
      }
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    let active = true
    if (!doc) queueMicrotask(() => { if (active) void load() })
    return () => {
      active = false
      request.current?.abort()
      request.current = null
    }
  }, [])

  async function clear() {
    if (readOnly || request.current || !confirm || !doc?.editable || doc.state !== 'available') return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setNotice(undefined)
    cache?.clear()
    try {
      const outcome = await clearGuide(doc, controller.signal)
      if (controller.signal.aborted) return
      setConfirm(false)
      setDoc(undefined)
      if (outcome.status !== 'applied') {
        setNotice(outcome.status === 'discarded' ? 'unknown' : outcome.status)
        return
      }
      setNotice('cleared')
      const current = await (cache ? cache.load(doc.binding, controller.signal) : fetchGuideDocument(controller.signal))
        .catch(() => undefined)
      if (!controller.signal.aborted && current?.binding === doc.binding) setDoc(current)
    } catch {
      if (!controller.signal.aborted) {
        setConfirm(false)
        setDoc(undefined)
        setNotice('unknown')
      }
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  const editable = doc?.editable && doc.state !== 'rejected' && !readOnly
  return { doc, notice, confirm, setConfirm, busy, editable, load, clear }
}

export function LedgerMemory({ chat, binding, csrf, path = 'LEDGER.md', readOnly, help }: GuideAccess & {
  chat?: GuideChat
  path?: string
  help?: ReactNode
}) {
  const { doc, notice, confirm, setConfirm, busy, editable, load, clear } = useLedgerMemory({ binding, csrf, readOnly })
  const [raw, setRaw] = useState(false)
  const clearButton = useRef<HTMLButtonElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const frame = requestAnimationFrame(() => title.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [])

  const retry = !doc && !busy && <button className="model-link" type="button" onClick={() => void load()}>
    {t('guide.retry')}
  </button>
  return <section id="ledger-guide" className="ledger-memory" aria-labelledby="guide-title" aria-busy={busy}>
    <div className="ledger-memory__header">
      <h1 id="guide-title" tabIndex={-1} ref={title}>{t('guide.title')}</h1>
      {doc && <button type="button" className="icon-btn" aria-disabled={busy}
        onClick={() => { if (!busy) void load() }}
        aria-label={t('guide.refresh')} title={t('guide.refresh')}><RefreshCw size={17} aria-hidden="true" /></button>}
    </div>
    {doc && <div className="ledger-memory__meta">
      <span><FileText size={15} aria-hidden="true" /><code>{path}</code></span>
      <span title={doc.head_sha}><GitCommitHorizontal size={15} aria-hidden="true" />
        <code>{doc.head_sha.slice(0, 7)}</code>
      </span>
      {doc.state === 'available' && <button type="button" className="model-link"
        aria-pressed={raw} onClick={() => setRaw(!raw)}>{t(raw ? 'guide.back' : 'guide.raw')}</button>}
    </div>}
    {notice && <p role="status">{t(`guide.${notice}`)}</p>}
    <div className="ledger-memory__paper">
      {!doc && (busy ? <p role="status">{t('app.loading')}</p> : retry)}
      {doc?.state === 'rejected' && <p role="status">{t('guide.rejected')}</p>}
      {doc && doc.state !== 'rejected' && !editable && <p>{t('guide.readOnly')}</p>}
      {doc?.state === 'absent' && <p>{t('guide.empty')}</p>}
      {doc?.state === 'available' && <GuideText text={doc.text} raw={raw} />}
    </div>
    {doc && editable && <div className="ledger-memory__actions">
      {doc.state === 'available' && <button type="button" ref={clearButton} disabled={busy}
        className="model-link model-link--quiet" aria-haspopup="dialog" onClick={() => setConfirm(true)}>
        <Trash2 size={16} aria-hidden="true" />{t('guide.clear')}
      </button>}
      {chat && <UpdateInChat key={JSON.stringify([chat.currentId, chat.canCreate, doc.binding])}
        chat={chat} binding={doc.binding} disabled={busy} />}
    </div>}
    {doc && doc.state !== 'rejected' && <p className="ledger-memory__scope">
      <Eye size={16} aria-hidden="true" />{t('guide.readers')}
    </p>}
    {editable && help}
    {confirm && editable && <Dialog labelledBy="guide-clear-title" onClose={() => setConfirm(false)} busy={busy}
      restoreFocus={() => (clearButton.current ?? title.current)?.focus()}>
      <h2 id="guide-clear-title">{t('guide.clearSuggestion')}</h2>
      <p><code>{path}</code> · <code>{doc?.head_sha.slice(0, 7)}</code></p>
      <p>{t('guide.clearWarning')} {t('guide.deleted')}</p>
      <div className="ui-dialog__actions">
        <button type="button" className="workspace-button" disabled={busy}
          onClick={() => setConfirm(false)}>{t('conversation.cancel')}</button>
        <button type="button" className="workspace-button workspace-button--danger" disabled={busy}
          onClick={() => void clear()}>{t('guide.confirmClear')}</button>
      </div>
    </Dialog>}
  </section>
}
