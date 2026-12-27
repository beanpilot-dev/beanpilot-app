import { BookOpen, ChevronDown, Trash2, Undo2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { decideGuide, fetchGuideDocument, forgetGuide, type GuideDocument } from '../api/guide'
import { t } from '../i18n'
import { Dialog } from './Dialog'

type Notice = 'applied' | 'stale' | 'unchanged' | 'cleared' | 'undone' | 'unknown' | 'error'
type Action = { action: 'remove'; before: string } | { action: 'clear' } | { action: 'undo'; id: string }

// Only load the current owner's document after they open the section.
// Unmounting it drops the plain text and any temporary undo handle.
function MemoryDetails() {
  const [doc, setDoc] = useState<GuideDocument>()
  const [notice, setNotice] = useState<Notice>()
  const [undo, setUndo] = useState<string>()
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)

  async function load() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setNotice(undefined)
    setUndo(undefined)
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
    void load()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [])

  async function update(edit: Action) {
    if (request.current || !doc) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setNotice(undefined)
    setUndo(undefined)
    try {
      const outcome = edit.action === 'undo'
        ? await decideGuide(doc.csrf_token, edit.id, 'undo', controller.signal)
        : await forgetGuide(doc, edit, controller.signal)
      if (controller.signal.aborted) return
      setConfirm(false)
      setDoc(undefined)
      if (outcome.status !== 'applied') {
        setNotice(outcome.status === 'discarded' ? 'unknown' : outcome.status)
        return
      }
      setNotice(edit.action === 'clear' ? 'cleared' : edit.action === 'undo' ? 'undone' : 'applied')
      if (edit.action === 'remove') setUndo(outcome.review_id)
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

  return <div className="ledger-memory__body" aria-busy={busy}>
    {notice && <div className="guide-result" role="status">{t(`guide.${notice}`)}
      {undo && doc && <button className="model-link" type="button" disabled={busy}
        onClick={() => void update({ action: 'undo', id: undo })}>
        <Undo2 size={14} aria-hidden="true" />{t('guide.undoNow')}
      </button>}
    </div>}
    {!doc && (busy ? <p role="status">{t('app.loading')}</p> :
      <button className="model-link" type="button" onClick={() => void load()}>{t('model.refresh')}</button>)}
    {doc?.state === 'absent' && <p>{t('guide.empty')}</p>}
    {doc?.state === 'available' && <>
      <p>{t('guide.automatic')} {t('guide.readers')}</p>
      <ul>{doc.text.split(/\r?\n/).map((line, index) => {
        if (!line.trim() || line === '# Ledger preferences') return null
        if (!line.startsWith('- ')) return <li key={index}><strong><bdi>{line.replace(/^#{1,6} /, '')}</bdi></strong></li>
        const before = line.slice(2)
        return <li key={index}><bdi>{before}</bdi>
          <button type="button" className="model-link" disabled={busy} aria-label={t('guide.remove') + ' ' + before}
            onClick={() => void update({ action: 'remove', before })}>
            <Trash2 size={15} aria-hidden="true" />{t('guide.forgetOne')}
          </button>
        </li>
      })}</ul>
      <button type="button" className="model-link" disabled={busy} onClick={() => setConfirm(true)}>
        {t('guide.clear')}
      </button>
      {confirm && <Dialog labelledBy="guide-clear-title" onClose={() => setConfirm(false)} busy={busy}>
        <h2 id="guide-clear-title">{t('guide.clear')}</h2>
        <p>{t('guide.clearWarning')} {t('guide.deleted')}</p>
        <div className="ui-dialog__actions">
          <button type="button" className="workspace-button" disabled={busy}
            onClick={() => setConfirm(false)}>{t('conversation.cancel')}</button>
          <button type="button" className="workspace-button workspace-button--danger" disabled={busy}
            onClick={() => void update({ action: 'clear' })}>{t('guide.confirmClear')}</button>
        </div>
      </Dialog>}
    </>}
  </div>
}

export function LedgerMemory() {
  const [open, setOpen] = useState(false)
  return <section className="ledger-memory">
    <button type="button" className="ledger-memory__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <BookOpen size={17} aria-hidden="true" />{t('guide.title')}<ChevronDown size={16} aria-hidden="true" />
    </button>
    {open && <MemoryDetails />}
  </section>
}
