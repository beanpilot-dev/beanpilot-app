import { Check, Paperclip, Send, X } from 'lucide-react'
import { KeyboardEvent, useEffect, useRef, useSyncExternalStore } from 'react'
import { uploadFile } from '../api/uploads'
import type { ChatDrafts } from '../hooks/useChatDrafts'
import { t } from '../i18n'

interface Props {
  onReady?: (input: HTMLTextAreaElement) => void
  canSend?: boolean
  drafts: ChatDrafts
  conversationId: string | null
  mode: 'input' | 'commit'
  onSend: (text: string, filePaths?: string[]) => void
  onCommit: () => void
  onRequestChanges: (text: string) => void
  onDiscard: () => void
  onPrepare?: () => void
  pendingProposalCount?: number
  pendingProposalActionType?: string | null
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

export function ChatInput({ onReady, drafts, conversationId, canSend = true, mode, onSend, onCommit, onRequestChanges, onDiscard, onPrepare, pendingProposalCount = 0, pendingProposalActionType = null, enableAttachments = false, textOnlyAttachments = false, disabled }: Props) {
  const read = () => drafts.read(conversationId)
  const { text, uploading, uploadFailed, pendingFiles } = useSyncExternalStore(drafts.subscribe, read, read)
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
  }, [text, canSend])

  useEffect(() => {
    if (mode === 'input' && !disabled && canSend && textareaRef.current) onReady?.(textareaRef.current)
  }, [mode, disabled, canSend, onReady])

  if (!canSend && mode !== 'commit') return null

  // Preserve old references across a model switch. Never silently send or
  // drop an image that was selected for a different provider.
  const incompatible = textOnlyAttachments && pendingFiles.some(file => !isTextFile(file))
  const attachHint = textOnlyAttachments ? t('chat.attachTextHint') : t('chat.attachFileHint')

  const submit = () => {
    const trimmed = text.trim()
    if (!trimmed || disabled || read().uploading || incompatible) return
    if (mode === 'commit') {
      onRequestChanges(text)
    } else {
      onSend(text, enableAttachments ? pendingFiles.map((f) => f.path) : [])
    }
    drafts.clear(conversationId)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() }
  }

  const onFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    if (!files.length || disabled || read().uploading) return
    e.target.value = ''
    await uploadDraftFiles(drafts, conversationId, files, textOnlyAttachments)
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
      {canSend && pendingFiles.length > 0 && (
        <div className="review-composer__files">
          {pendingFiles.map((f) => (
            <span key={f.path} className="review-composer__file-tag">
              {f.name}
              <button onClick={() => drafts.update(conversationId, {
                pendingFiles: read().pendingFiles.filter((x) => x.path !== f.path),
              })}>&times;</button>
            </span>
          ))}
        </div>
      )}
      {canSend && (uploadFailed || incompatible) && <div className="review-composer__error" role="alert">
        {textOnlyAttachments ? t('model.textOnly') : t('chat.uploadFailed')}
      </div>}
      {canSend && <div className="review-composer__row">
        {mode === 'input' && enableAttachments && (
          <button
            className="review-composer__attach"
            onClick={() => fileRef.current?.click()}
            disabled={uploading || disabled}
            title={attachHint}
            aria-label={attachHint}
          >
            <Paperclip size={16} />
          </button>
        )}
        {enableAttachments && <input type="file" accept={textOnlyAttachments ? TEXT_EXTENSIONS.join(',') : ACCEPTED_ATTACHMENT_ACCEPT}
          ref={fileRef} onChange={onFileChange} className="visually-hidden" multiple />}
        <textarea
          ref={textareaRef}
          className="review-composer__textarea"
          value={text}
          onChange={(e) => drafts.update(conversationId, { text: e.target.value })}
          onFocus={onPrepare}
          onKeyDown={onKeyDown}
          placeholder={mode === 'commit' ? t('chat.requestChange.placeholder') : t('chat.input.placeholder')}
          rows={1}
          disabled={disabled}
        />
        <button
          className="review-composer__send"
          onClick={submit}
          disabled={!text.trim() || disabled || uploading || incompatible}
          title={mode === 'commit' ? t('chat.requestChange.send') : t('chat.send')}
        >
          <Send size={16} />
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

function commitButtonLabel(count: number, actionType: string | null): string {
  if (count > 1 || actionType === 'change_set') return t('commit.confirmAll')
  const normalized = (actionType ?? '').toLowerCase()
  if (normalized.includes('close') && normalized.includes('account')) return t('commit.closeAccount')
  if (normalized.includes('open') || normalized.includes('account')) return t('commit.openAccount')
  if (normalized.includes('delete')) return t('commit.deleteTransaction')
  if (normalized.includes('transaction') || normalized.includes('commit')) return t('commit.commitTransaction')
  return t('commit.commitChange')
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
