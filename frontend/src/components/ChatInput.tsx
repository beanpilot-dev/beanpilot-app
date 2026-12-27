import { Check, Paperclip, Send, X } from 'lucide-react'
import { KeyboardEvent, useEffect, useRef, useState } from 'react'
import { uploadFile } from '../api/uploads'
import { t } from '../i18n'

interface Props {
  mode: 'input' | 'commit'
  onSend: (text: string, filePaths?: string[]) => void
  onCommit: () => void
  onRequestChanges: (text: string) => void
  onDiscard: () => void
  onPrepare?: () => void
  pendingProposalCount?: number
  pendingProposalActionType?: string | null
  enableAttachments?: boolean
  disabled: boolean
}

export const ACCEPTED_ATTACHMENT_EXTENSIONS = [
  '.txt',
  '.csv',
  '.md',
  '.json',
  '.xml',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
] as const

export const ACCEPTED_ATTACHMENT_ACCEPT = ACCEPTED_ATTACHMENT_EXTENSIONS.join(',')
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024

export function isSupportedAttachmentFile(file: Pick<File, 'name' | 'size'>): boolean {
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

export function ChatInput({ mode, onSend, onCommit, onRequestChanges, onDiscard, onPrepare, pendingProposalCount = 0, pendingProposalActionType = null, enableAttachments = false, disabled }: Props) {
  const [text, setText] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadFailed, setUploadFailed] = useState(false)
  const uploadingRef = useRef(false)
  const [pendingFiles, setPendingFiles] = useState<{ name: string; path: string }[]>([])
  const fileRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    const maxHeight = Number.parseFloat(window.getComputedStyle(textarea).maxHeight)
    const boundedHeight = Number.isFinite(maxHeight)
      ? Math.min(textarea.scrollHeight, maxHeight)
      : textarea.scrollHeight
    textarea.style.height = `${boundedHeight}px`
    textarea.style.overflowY = Number.isFinite(maxHeight) && textarea.scrollHeight > maxHeight ? 'auto' : 'hidden'
  }, [text])

  const submit = () => {
    const trimmed = text.trim()
    if (!trimmed || disabled || uploadingRef.current) return
    if (mode === 'commit') {
      onRequestChanges(text)
    } else {
      onSend(text, pendingFiles.map((f) => f.path))
    }
    setText('')
    setPendingFiles([])
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() }
  }

  const onFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    if (!files.length || disabled || uploadingRef.current) return
    uploadingRef.current = true
    setUploading(true)
    setUploadFailed(false)
    try {
      const results = await settleAttachmentUploads(files)
      setPendingFiles((prev) => [...prev, ...results.files])
      setUploadFailed(results.failed)
    } finally {
      uploadingRef.current = false
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  return (
    <div className={`review-composer ${mode === 'commit' ? 'review-composer--commit' : ''}`}>
      {mode === 'commit' && (
        <div className="review-composer__status">
          <span>{t('commit.status')}</span>
          <div className="review-composer__actions">
            <button className="review-composer__commit" onClick={onCommit} disabled={disabled}>
              <Check size={15} />
              {commitButtonLabel(pendingProposalCount, pendingProposalActionType)}
            </button>
            <button className="review-composer__edit" onClick={onDiscard} disabled={disabled} title={t('commit.discard')}>
              <X size={15} />
            </button>
          </div>
        </div>
      )}
      {pendingFiles.length > 0 && (
        <div className="review-composer__files">
          {pendingFiles.map((f) => (
            <span key={f.path} className="review-composer__file-tag">
              {f.name}
              <button onClick={() => setPendingFiles((p) => p.filter((x) => x.path !== f.path))}>&times;</button>
            </span>
          ))}
        </div>
      )}
      {uploadFailed && <div className="review-composer__error" role="alert">{t('chat.uploadFailed')}</div>}
      <div className="review-composer__row">
        {mode === 'input' && enableAttachments && (
          <button
            className="review-composer__attach"
            onClick={() => fileRef.current?.click()}
            disabled={uploading || disabled}
            title={t('chat.attachFileHint')}
            aria-label={t('chat.attachFileHint')}
          >
            <Paperclip size={16} />
          </button>
        )}
        {enableAttachments && <input type="file" accept={ACCEPTED_ATTACHMENT_ACCEPT} ref={fileRef} onChange={onFileChange} className="visually-hidden" multiple />}
        <textarea
          ref={textareaRef}
          className="review-composer__textarea"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={onPrepare}
          onKeyDown={onKeyDown}
          placeholder={mode === 'commit' ? t('chat.requestChange.placeholder') : t('chat.input.placeholder')}
          rows={1}
          disabled={disabled}
        />
        <button
          className="review-composer__send"
          onClick={submit}
          disabled={!text.trim() || disabled || uploading}
          title={mode === 'commit' ? t('chat.requestChange.send') : t('chat.send')}
        >
          <Send size={16} />
        </button>
      </div>
    </div>
  )
}

function commitButtonLabel(count: number, actionType: string | null): string {
  if (count > 1 || actionType === 'change_set') return t('commit.confirmAll')
  const normalized = (actionType ?? '').toLowerCase()
  if (normalized.includes('close') && normalized.includes('account')) return t('commit.closeAccount')
  if (normalized.includes('open') || normalized.includes('account')) return t('commit.openAccount')
  if (normalized.includes('delete')) return t('commit.deleteTransaction')
  if (normalized.includes('transaction') || normalized.includes('commit')) return t('commit.commitTransaction')
  return t('commit.commitChange')
}

export async function settleAttachmentUploads(files: File[]): Promise<{ files: { name: string; path: string }[]; failed: boolean }> {
  const supportedFiles = files.filter((file) => isSupportedAttachmentFile(file))
  const hadUnsupported = supportedFiles.length !== files.length
  const results = await Promise.allSettled(supportedFiles.map((file) => uploadFile(file)))
  return {
    files: results.flatMap((result) => result.status === 'fulfilled'
      ? [{ name: result.value.filename, path: result.value.path }]
      : []),
    failed: hadUnsupported || results.some((result) => result.status === 'rejected'),
  }
}
