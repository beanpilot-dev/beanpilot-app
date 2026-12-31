import { Paperclip, PencilLine, Send, X } from 'lucide-react'
import { KeyboardEvent, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { uploadFile } from '../api/uploads'
import { revisionDraft, type ChatDrafts } from '../hooks/useChatDrafts'
import { t } from '../i18n'

interface Props {
  onReady?: (input: HTMLTextAreaElement) => void
  canSend?: boolean
  drafts: ChatDrafts
  conversationId: string | null
  mode: 'input' | 'commit'
  onSend: (text: string, filePaths?: string[], revision?: string) => void
  onRequestChanges: (text: string) => void
  onPrepare?: () => void
  selectedReview?: { id: string; label: string; locate: () => void }
  enableAttachments?: boolean
  textOnlyAttachments?: boolean
  disabled: boolean
}

const TEXT_EXTENSIONS = [
  '.txt',
  '.csv',
  '.md',
  '.json',
  '.xml',
] as const
export const ACCEPTED_ATTACHMENT_EXTENSIONS = [
  ...TEXT_EXTENSIONS,
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
] as const

export const ACCEPTED_ATTACHMENT_ACCEPT = ACCEPTED_ATTACHMENT_EXTENSIONS.join(',')
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024

function isTextFile(file: { name: string }): boolean {
  return TEXT_EXTENSIONS.some(extension => file.name.toLowerCase().endsWith(extension))
}

export function isSupportedAttachmentFile(file: Pick<File, 'name' | 'size'>, textOnly = false): boolean {
  if (textOnly && !isTextFile(file)) return false
  const dotIndex = file.name.lastIndexOf('.')
  const extension = dotIndex >= 0 ? file.name.slice(dotIndex).toLowerCase() : ''
  if (!ACCEPTED_ATTACHMENT_EXTENSIONS.includes(extension as (typeof ACCEPTED_ATTACHMENT_EXTENSIONS)[number])) {
    return false
  }
  if (typeof file.size === 'number' && file.size > MAX_ATTACHMENT_BYTES) {
    return false
  }
  return true
}

function fitDraft(textarea: HTMLTextAreaElement) {
  textarea.style.height = 'auto'
  const max = Number.parseFloat(window.getComputedStyle(textarea).maxHeight)
  const content = textarea.scrollHeight
  const height = Number.isFinite(max) ? Math.min(content, max) : content
  textarea.style.height = `${height}px`
  textarea.style.overflowY = content > height ? 'auto' : 'hidden'
}

export function ChatInput({ onReady, drafts, conversationId, canSend = true, mode, onSend, onRequestChanges, onPrepare, selectedReview, enableAttachments = false, textOnlyAttachments = false, disabled }: Props) {
  // Keep the normal chat draft and each independent request for changes
  // separate. Switching A to B must not send instructions intended for A.
  const [editing, setEditing] = useState<string>()
  const recover = () => drafts.recover(conversationId)
  const revisions = useSyncExternalStore(drafts.subscribe, recover, recover)
  const hasPreviousDraft = useSyncExternalStore(drafts.subscribe, drafts.hasPreviousDraft, drafts.hasPreviousDraft)
  const restored = mode === 'input' ? revisions.find(item => item.workflow === editing)?.workflow : undefined
  const workflow = selectedReview?.id ?? restored
  const draftId = workflow ? revisionDraft(conversationId, workflow) : conversationId
  const statusId = useId()
  const reviewDescription = selectedReview ? statusId : undefined
  const read = () => drafts.read(draftId)
  const { text, uploading, uploadFailed, pendingFiles, reattach } = useSyncExternalStore(drafts.subscribe, read, read)
  const fileRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (textareaRef.current) fitDraft(textareaRef.current)
  }, [text, canSend, restored])

  // Pinning the inspector or changing the viewport can rewrap a saved draft.
  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea || typeof ResizeObserver === 'undefined') return
    let width = textarea.offsetWidth
    let frame: number
    const observer = new ResizeObserver(() => {
      if (width === textarea.offsetWidth) return
      width = textarea.offsetWidth
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => fitDraft(textarea))
    })
    observer.observe(textarea)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [canSend, restored])

  useEffect(() => {
    if (mode === 'input' && !disabled && canSend && textareaRef.current) onReady?.(textareaRef.current)
  }, [mode, disabled, canSend, onReady])

  if (!canSend && (mode === 'commit' || !revisions.length)) return null

  // Preserve old references across a model switch. Never silently send or
  // drop an image that was selected for a different provider.
  const incompatible = textOnlyAttachments && pendingFiles.some(file => !isTextFile(file))
  const attachHint = textOnlyAttachments ? t('chat.attachTextHint') : t('chat.attachFileHint')

  const submit = () => {
    const trimmed = text.trim()
    if (!canSend || !trimmed || disabled || read().uploading || incompatible) return
    if (mode === 'commit') {
      onRequestChanges(text)
    } else {
      onSend(text, enableAttachments ? pendingFiles.map((f) => f.path) : [], restored)
    }
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() }
  }

  const onFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    if (!files.length || disabled || read().uploading) return
    e.target.value = ''
    await uploadDraftFiles(drafts, draftId, files, textOnlyAttachments)
  }

  return (
    <div className={`review-composer ${mode === 'commit' ? 'review-composer--commit' : ''}`}>
      {!conversationId && canSend && mode === 'input' && !disabled && hasPreviousDraft && (
        <div className="inline-review">
          <button type="button" className="link inline-review__select" onClick={() => {
            drafts.restorePreviousDraft()
            textareaRef.current?.focus()
          }}>{t('chat.restorePreviousDraft')}</button>
          <button type="button" className="link inline-review__select" onClick={drafts.discardPreviousDraft}>
            {t('approvals.discardDraft')}
          </button>
        </div>
      )}
      {mode === 'input' && conversationId && !disabled && revisions.map(item =>
        <div key={item.workflow} className="inline-review" role="status">
          <span>{t('approvals.savedRevision')} <code>#{item.workflow.slice(-7)}</code></span>
          <button type="button" className="link inline-review__select" onClick={() => setEditing(restored === item.workflow ? undefined : item.workflow)}>
            {t(restored === item.workflow ? 'approvals.keepDraft' : 'approvals.editDraft')}
          </button>
          <button type="button" className="link inline-review__select" onClick={() => drafts.discardRevision(conversationId, item.workflow)}>
            {t('approvals.discardDraft')}
          </button>
        </div>)}
      {canSend && pendingFiles.length > 0 && (
        <div className="review-composer__files">
          {pendingFiles.map((f) => (
            <span key={f.path} className="review-composer__file-tag">
              {f.name}
              <button type="button" aria-label={t('chat.removeFile') + ' · ' + f.name} onClick={() => drafts.update(draftId, {
                pendingFiles: read().pendingFiles.filter((x) => x.path !== f.path),
              })}><X size={14} aria-hidden="true" /></button>
            </span>
          ))}
        </div>
      )}
      {canSend && (uploadFailed || incompatible) && <div className="review-composer__error" role="alert">
        {textOnlyAttachments ? t('model.textOnly') : t('chat.uploadFailed')}
      </div>}
      {canSend && reattach && !uploadFailed && !uploading && !pendingFiles.length &&
        <div className="review-composer__error" role="status">{t('chat.conflictReattach')}</div>}
      {(canSend || restored) && <div className="review-composer__row">
        {selectedReview && <button className="review-composer__locate" type="button"
          onClick={selectedReview.locate} data-review-target={selectedReview.id}
          title={t('approvals.locate') + ' ' + selectedReview.label}>
          <PencilLine size={16} aria-hidden="true" />
          <span id={statusId} className="visually-hidden">
            {t('approvals.locate')} {selectedReview.label} · {t('commit.status')}
          </span>
        </button>}
        {mode === 'input' && enableAttachments && !restored && (
          <button
            className="review-composer__attach"
            onClick={() => fileRef.current?.click()}
            disabled={uploading || disabled}
            title={attachHint}
            aria-label={attachHint}
          >
            <Paperclip size={17} aria-hidden="true" />
          </button>
        )}
        {enableAttachments && !workflow && <input type="file" accept={textOnlyAttachments ? TEXT_EXTENSIONS.join(',') : ACCEPTED_ATTACHMENT_ACCEPT}
          ref={fileRef} onChange={onFileChange} hidden multiple />}
        <textarea
          ref={textareaRef}
          className="review-composer__textarea"
          value={text}
          onChange={(e) => drafts.update(draftId, { text: e.target.value })}
          onFocus={onPrepare}
          onKeyDown={onKeyDown}
          aria-describedby={reviewDescription}
          aria-label={mode === 'commit' || restored ? t('chat.requestChange.placeholder') : t('chat.input.placeholder')}
          placeholder={mode === 'commit' || restored ? t('chat.requestChange.placeholder') : t('chat.input.placeholder')}
          rows={1}
          disabled={disabled}
        />
        <button
          className="review-composer__send"
          onClick={submit}
          aria-describedby={reviewDescription}
          disabled={!canSend || !text.trim() || disabled || uploading || incompatible}
          aria-label={mode === 'commit' ? t('chat.requestChange.send') : t('chat.send')}
          title={mode === 'commit' ? t('chat.requestChange.send') : t('chat.send')}
        >
          <Send size={17} aria-hidden="true" />
        </button>
      </div>}
    </div>
  )
}

// Never retain File objects in the draft. A late response belongs to the
// workspace and conversation that started the upload, even after navigation.
export async function uploadDraftFiles(drafts: ChatDrafts, conversationId: string | null, files: File[], textOnly = false) {
  drafts.update(conversationId, { uploading: true, uploadFailed: false })
  const results = await settleAttachmentUploads(files, textOnly)
  drafts.update(conversationId, {
    pendingFiles: [...drafts.read(conversationId).pendingFiles, ...results.files],
    uploading: false,
    uploadFailed: results.failed,
  })
}

export async function settleAttachmentUploads(files: File[], textOnly = false): Promise<{ files: { name: string; path: string }[]; failed: boolean }> {
  const supportedFiles = files.filter((file) => isSupportedAttachmentFile(file, textOnly))
  const hadUnsupported = supportedFiles.length !== files.length
  const results = await Promise.allSettled(supportedFiles.map((file) => uploadFile(file)))
  return {
    files: results.flatMap((result) => result.status === 'fulfilled'
      ? [{ name: result.value.filename, path: result.value.path }]
      : []),
    failed: hadUnsupported || results.some((result) => result.status === 'rejected'),
  }
}
