import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { uploadFile } from '../src/api/uploads'
import {
  ACCEPTED_ATTACHMENT_ACCEPT,
  ChatInput,
  MAX_ATTACHMENT_BYTES,
  isSupportedAttachmentFile,
  settleAttachmentUploads,
} from '../src/components/ChatInput'

vi.mock('../src/api/uploads', () => ({ uploadFile: vi.fn() }))
const upload = vi.mocked(uploadFile)
const files = [{ name: 'first.txt' }, { name: 'second.txt' }] as File[]

beforeEach(() => { upload.mockReset() })

describe('attachment upload settlement', () => {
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
        mode="input"
        disabled={false}
        enableAttachments
        onSend={vi.fn()}
        onCommit={vi.fn()}
        onRequestChanges={vi.fn()}
        onDiscard={vi.fn()}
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
    ['close_account', 3, 'Confirm all'],
    ['change_set', 1, 'Confirm all'],
  ])('labels %s with %i proposals accurately', (actionType, count, label) => {
    const output = renderToStaticMarkup(<ChatInput mode="commit" disabled={false}
      pendingProposalActionType={actionType} pendingProposalCount={count}
      onSend={vi.fn()} onCommit={vi.fn()} onRequestChanges={vi.fn()} onDiscard={vi.fn()} />)
    expect(output).toContain(label)
  })
})
