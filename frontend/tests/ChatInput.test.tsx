import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { uploadFile } from '../src/api/uploads'
import { OpenApproval, TimelineEntry } from '../src/components/TimelineEntry'
import type { Message } from '../src/hooks/chat-state'
import { createChatDrafts } from '../src/hooks/useChatDrafts'
import {
  ACCEPTED_ATTACHMENT_ACCEPT,
  ChatInput,
  MAX_ATTACHMENT_BYTES,
  isSupportedAttachmentFile,
  settleAttachmentUploads,
  uploadDraftFiles,
} from '../src/components/ChatInput'

vi.mock('../src/api/uploads', () => ({ uploadFile: vi.fn() }))
const upload = vi.mocked(uploadFile)
const files = [{ name: 'first.txt' }, { name: 'second.txt' }] as File[]

beforeEach(() => { upload.mockReset() })

describe('workspace composer drafts', () => {
  it('only asks for a fresh attachment when the previous upload has been consumed', () => {
    const drafts = createChatDrafts()
    const render = () => renderToStaticMarkup(
      <ChatInput mode="input" drafts={drafts} conversationId="chat" disabled={false}
        enableAttachments onSend={vi.fn()} onRequestChanges={vi.fn()} />,
    )
    drafts.update('chat', { text: 'message', pendingFiles: [{ name: 'first.txt', path: 'expired' }] })
    drafts.submit('chat')?.('textOnly')
    expect(render()).toContain('Attach your files again')
    expect(render()).not.toContain('first.txt')
    drafts.update('chat', { pendingFiles: [{ name: 'second.txt', path: 'fresh' }] })
    expect(render()).not.toContain('Attach your files again')
    expect(render()).toContain('second.txt')
  })

  it('keeps only the rejected first draft recoverable in the empty composer', () => {
    const drafts = createChatDrafts()
    const pendingFiles = [{ name: 'first.txt', path: '/only/first' }]
    const render = (conversationId: string | null) => renderToStaticMarkup(
      <ChatInput mode="input" drafts={drafts} conversationId={conversationId} disabled={false}
        enableAttachments onSend={vi.fn()} onRequestChanges={vi.fn()} />,
    )
    drafts.update(null, { text: 'first', pendingFiles })
    drafts.setAsideRejected()
    expect(drafts.read(null).text).toBe('first')
    drafts.update(null, { rejected: true })
    drafts.setAsideRejected()
    expect(render(null)).toContain('Restore last draft')
    expect(render(null)).not.toMatch(/first|only\/first/)
    expect(render('other')).not.toContain('Restore last draft')
    expect(createChatDrafts().hasPreviousDraft()).toBe(false)
    drafts.update(null, { text: 'newer' })
    drafts.restorePreviousDraft()
    expect(drafts.read(null).text).toBe('newer')
    expect(render(null)).not.toContain('Restore last draft')
    drafts.clear(null)
    drafts.restorePreviousDraft()
    expect(drafts.read(null)).toMatchObject({ text: 'first', pendingFiles })
    expect(drafts.hasPreviousDraft()).toBe(false)
    drafts.setAsideRejected()
    drafts.discardPreviousDraft()
    drafts.restorePreviousDraft()
    expect(drafts.read(null)).toMatchObject({ text: '', pendingFiles: [] })
  })

  it('does not reassign an unsent revision when a different review is selected', () => {
    const drafts = createChatDrafts()
    drafts.update('chat', { text: 'Normal draft' })
    drafts.update(JSON.stringify(['chat', 'first']), { text: 'Revision for the first review' })
    const render = (id?: string) => renderToStaticMarkup(
      <ChatInput mode={id ? 'commit' : 'input'} drafts={drafts} conversationId="chat" disabled={false}
        selectedReview={id ? { id, label: '#' + id, locate: vi.fn() } : undefined}
        onSend={vi.fn()} onRequestChanges={vi.fn()} />,
    )
    expect(render('first')).toContain('Revision for the first review')
    expect(render('second')).not.toContain('Revision for the first review')
    expect(render('second')).not.toContain('Normal draft')
    expect(render()).toContain('Normal draft')
  })

  it('hides the composer for history-only sessions even while a review is selected', () => {
    for (const mode of ['input', 'commit'] as const) {
      expect(renderToStaticMarkup(
        <ChatInput canSend={false} drafts={createChatDrafts()} conversationId="a" mode={mode}
          disabled={false} enableAttachments onSend={vi.fn()} onRequestChanges={vi.fn()} />,
      )).toBe('')
    }
  })

  it('restores text and late upload references only to the requesting conversation', async () => {
    const drafts = createChatDrafts()
    const send = vi.fn()
    const render = (conversationId: string | null) => renderToStaticMarkup(
      <ChatInput drafts={drafts} conversationId={conversationId} mode="input" disabled={false}
        enableAttachments onSend={send} onRequestChanges={vi.fn()} />,
    )
    let finish!: (value: Awaited<ReturnType<typeof uploadFile>>) => void
    upload.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    drafts.update('a', { text: 'saved text' })
    const pending = uploadDraftFiles(drafts, 'a', [files[0]])
    expect(drafts.read('a').uploading).toBe(true)
    drafts.update('b', { text: 'another draft' })
    expect(render('b')).not.toContain('saved text')
    finish({ filename: 'first.txt', path: '/generated/first' })
    await pending
    expect(render('b')).not.toContain('first.txt')
    expect(render(null)).not.toContain('first.txt')
    expect(render('a')).toContain('saved text')
    expect(render('a')).toContain('first.txt')
    expect(render('a')).not.toContain('/generated/first')
    expect(drafts.read('a').pendingFiles).toEqual([{ name: 'first.txt', path: '/generated/first' }])
    expect(send).not.toHaveBeenCalled()
    drafts.clear('a')
    expect(render('a')).not.toContain('first.txt')
    expect(render('b')).toContain('another draft')
    expect(upload).toHaveBeenCalledOnce()
  })

  it('moves a new draft once and never restores submitted text to the next conversation', () => {
    const drafts = createChatDrafts()
    drafts.update(null, { text: 'follow-up' })
    drafts.assignConversation('created')
    expect(drafts.read(null).text).toBe('')
    expect(drafts.read('created').text).toBe('follow-up')
    drafts.clear('created')
    drafts.update(null, { text: 'submitted' })
    drafts.clear(null)
    drafts.assignConversation('second')
    expect(drafts.read('second').text).toBe('')
    expect(drafts.read(null).text).toBe('')
  })
})

describe('attachment upload settlement', () => {
  it('keeps images on built-in models and blocks them before personal upload or dispatch', async () => {
    const image = { name: 'receipt.PNG', size: 100 } as File
    expect(isSupportedAttachmentFile(image)).toBe(true)
    expect(isSupportedAttachmentFile(image, true)).toBe(false)
    expect(await settleAttachmentUploads([image], true)).toEqual({ files: [], failed: true })
    expect(upload).not.toHaveBeenCalled()
    const drafts = createChatDrafts()
    drafts.update('a', { text: 'fixture', pendingFiles: [{ name: image.name, path: 'opaque' }] })
    const html = renderToStaticMarkup(<ChatInput drafts={drafts} conversationId="a" mode="input"
      disabled={false} enableAttachments textOnlyAttachments onSend={vi.fn()}
      onRequestChanges={vi.fn()} />)
    expect(html).toContain('accept=".txt,.csv,.md,.json,.xml"')
    expect(html).toContain('Remove images')
    expect(html).toMatch(/class="review-composer__send" disabled/)
    expect(drafts.read('a').pendingFiles).toHaveLength(1)
  })

  it('accepts .csv and .md attachments and rejects unsupported or oversized files client-side', async () => {
    expect(isSupportedAttachmentFile({ name: 'statement.csv', size: 1024 })).toBe(true)
    expect(isSupportedAttachmentFile({ name: 'notes.MD', size: 512 })).toBe(true)
    expect(isSupportedAttachmentFile({ name: 'report.pdf', size: 512 })).toBe(false)
    expect(isSupportedAttachmentFile({ name: 'huge.csv', size: MAX_ATTACHMENT_BYTES + 1 })).toBe(false)

    upload
      .mockResolvedValueOnce({ filename: 'statement.csv', path: '/generated/statement' })
      .mockResolvedValueOnce({ filename: 'notes.md', path: '/generated/notes' })

    const mixed = [
      { name: 'statement.csv', size: 1200 },
      { name: 'notes.md', size: 300 },
      { name: 'unsupported.pdf', size: 500 },
    ] as File[]

    const settled = await settleAttachmentUploads(mixed)
    expect(upload).toHaveBeenCalledTimes(2)
    expect(settled).toEqual({
      files: [
        { name: 'statement.csv', path: '/generated/statement' },
        { name: 'notes.md', path: '/generated/notes' },
      ],
      failed: true,
    })
  })

  it('exposes .csv and .md in the file input accept list and attach button hint', () => {
    const output = renderToStaticMarkup(
      <ChatInput
        drafts={createChatDrafts()}
        conversationId={null}
        mode="input"
        disabled={false}
        enableAttachments
        onSend={vi.fn()}
        onRequestChanges={vi.fn()}
      />,
    )
    expect(output).toContain(`accept="${ACCEPTED_ATTACHMENT_ACCEPT}"`)
    expect(output).toContain('.csv')
    expect(output).toContain('.md')
    expect(output).toContain('CSV')
    expect(output).toContain('MD')
  })

  it('handles complete failure without propagating private errors', async () => {
    upload.mockRejectedValue(new Error('private server detail'))
    expect(await settleAttachmentUploads(files)).toEqual({ files: [], failed: true })
  })

  it('retains successful uploads when another selected file fails, and supports retry', async () => {
    upload.mockResolvedValueOnce({ filename: 'first.txt', path: '/generated/first' })
      .mockRejectedValueOnce(new Error('failed'))
    expect(await settleAttachmentUploads(files)).toEqual({
      files: [{ name: 'first.txt', path: '/generated/first' }], failed: true,
    })
    upload.mockResolvedValueOnce({ filename: 'second.txt', path: '/generated/second' })
    expect(await settleAttachmentUploads([files[1]])).toEqual({
      files: [{ name: 'second.txt', path: '/generated/second' }], failed: false,
    })
  })

  it('waits for every selected file before returning successful paths', async () => {
    let finish!: (value: Awaited<ReturnType<typeof uploadFile>>) => void
    upload.mockResolvedValueOnce({ filename: 'first.txt', path: '/generated/first' })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    let settled = false
    const result = settleAttachmentUploads(files).then((value) => { settled = true; return value })
    await Promise.resolve()
    expect(settled).toBe(false)
    finish({ filename: 'second.txt', path: '/generated/second' })
    expect((await result).files).toHaveLength(2)
  })
})

describe('approval action labels', () => {
  it.each([
    ['close_account', 1, 'Close Account'],
    ['account_close_preview', 1, 'Close Account'],
    ['open_account', 1, 'Open Account'],
    ['delete_transaction', 1, 'Delete Transaction'],
    ['commit_transaction', 1, 'Commit Transaction'],
    ['close_account', 3, 'Confirm group (3)'],
    ['change_set', 1, 'Approve and publish'],
  ])('labels %s with %i proposals accurately', (actionType, count, label) => {
    const actions = Array.from({ length: Number(count) }, (_, index) => ({
      id: 'action-' + index, workflow_id: 'workflow', action_type: String(actionType), state: 'active', summary: 'Preview',
    }))
    const message: Message = { id: 'review', role: 'agent', content: 'Please review',
      pendingAction: actions[0], pendingActions: actions, requireUserInput: true }
    const output = renderToStaticMarkup(
      <OpenApproval.Provider value={{ ids: ['workflow'], selected: 'workflow', busy: false,
        decision: { message, disabled: false, commit: vi.fn(), discard: vi.fn() } }}>
        <TimelineEntry message={message} />
      </OpenApproval.Provider>,
    )
    expect(output).toContain(label)
    expect(output.match(/review-composer__commit/g)).toHaveLength(1)
    expect(output.match(/inline-review__reject/g)).toHaveLength(1)
    expect(output).not.toContain('textarea')
  })
})
