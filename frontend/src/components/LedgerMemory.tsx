import { BookOpen, FileText, Info, MessageSquare, MoreHorizontal, Trash2, Users } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { clearGuide, fetchGuide, fetchGuideDocument, type GuideDocument } from '../api/guide'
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
      : <p key={index}><bdi>{line.replace(/^- /, '')}</bdi></p>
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

function UpdateInChat({ chat, binding }: { chat: GuideChat; binding: string }) {
  const [id, setId] = useState<string | null>()
  useEffect(() => {
    const controller = new AbortController()
    void guideDestination(chat, binding, controller.signal).then(result => {
      if (!controller.signal.aborted) setId(result)
    })
    return () => controller.abort()
  }, [chat.currentId, chat.canCreate, binding])
  return id === undefined ? null : <button type="button" className="workspace-button" onClick={() => chat.open(id)}>
    <MessageSquare size={15} aria-hidden="true" />{t('guide.updateInChat')}
  </button>
}

export function LedgerMemory({ chat }: { chat?: GuideChat }) {
  const [doc, setDoc] = useState<GuideDocument>()
  const [notice, setNotice] = useState<Notice>()
  const [raw, setRaw] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(true)
  const request = useRef<AbortController | null>(null)
  const menu = useRef<HTMLDetailsElement>(null)
  const title = useRef<HTMLHeadingElement>(null)

  async function load() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setNotice(undefined)
    try {
      const current = await fetchGuideDocument(controller.signal)
      if (!controller.signal.aborted) setDoc(current)
    } catch {
      if (!controller.signal.aborted) setNotice('error')
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    let active = true
    queueMicrotask(() => { if (active) void load() })
    return () => {
      active = false
      request.current?.abort()
      request.current = null
    }
  }, [])

  async function clear() {
    if (request.current || !confirm || !doc?.editable || doc.state !== 'available') return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setNotice(undefined)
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
      const current = await fetchGuideDocument(controller.signal).catch(() => undefined)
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

  function closeMenu() {
    if (menu.current) menu.current.open = false
    menu.current?.querySelector('summary')?.focus()
  }

  return <section className="ledger-memory" aria-labelledby="guide-title" aria-busy={busy}>
    <div className="ledger-memory__paper">
      <div className="ledger-memory__header">
        <h2 id="guide-title" tabIndex={-1} ref={title}>
          <BookOpen size={20} aria-hidden="true" />{raw ? 'LEDGER.md' : t('guide.title')}
        </h2>
        {raw ? <button type="button" className="workspace-button" onClick={() => {
          setRaw(false)
          title.current?.focus()
        }}>{t('guide.back')}</button> : <>
          {chat && doc?.editable && <UpdateInChat key={JSON.stringify([chat.currentId, chat.canCreate, doc.binding])}
            chat={chat} binding={doc.binding} />}
          {doc?.state === 'available' && <details className="mcp-management__menu" ref={menu}
            onKeyDown={event => { if (event.key === 'Escape') closeMenu() }}
            onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false }}>
            <summary aria-label={t('guide.more')}><MoreHorizontal size={18} aria-hidden="true" /></summary>
            <div className="mcp-management__menu-items">
              <button type="button" className="workspace-button" onClick={() => {
                setRaw(true)
                title.current?.focus()
              }}><FileText size={15} aria-hidden="true" />{t('guide.raw')}</button>
              {doc.editable && <button type="button" className="workspace-button mcp-management__revoke"
                onClick={() => { closeMenu(); setConfirm(true) }}>
                <Trash2 size={15} aria-hidden="true" />{t('guide.clear')}
              </button>}
            </div>
          </details>}
        </>}
      </div>
      <div className="ledger-memory__body">
        {notice && <p role="status">{t(`guide.${notice}`)}</p>}
        {!doc && (busy ? <p role="status">{t('app.loading')}</p> :
          <button className="model-link" type="button" onClick={() => void load()}>{t('model.refresh')}</button>)}
        {doc?.state === 'rejected' && <p role="status">{t('guide.rejected')}</p>}
        {doc && doc.state !== 'rejected' && !doc.editable && <p className="guide-danger">{t('guide.readOnly')}</p>}
        {doc?.state === 'absent' && <p>{t('guide.empty')}</p>}
        {doc?.state === 'available' && <GuideText text={doc.text} raw={raw} />}
      </div>
      {doc && doc.state !== 'rejected' && <p className="ledger-memory__note">
        <Info size={15} aria-hidden="true" />{t('guide.automatic')}
      </p>}
    </div>
    <p className="ledger-memory__scope"><Users size={15} aria-hidden="true" />{t('guide.readers')}</p>
    {confirm && <Dialog labelledBy="guide-clear-title" onClose={() => setConfirm(false)} busy={busy}
      restoreFocus={() => (menu.current?.querySelector('summary') ?? title.current)?.focus()}>
      <h2 id="guide-clear-title">{t('guide.clear')}</h2>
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
