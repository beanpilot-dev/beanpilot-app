import { CheckCircle2 } from 'lucide-react'
import { t } from '../../i18n'
import { MarkdownText } from './MarkdownText'

export function ReviewFooter({ validation, note, controls }: {
  validation?: string | null
  note?: string | null
  controls?: React.ReactNode
}) {
  const passed = validation === 'bean-check passed' || validation === t('mcpApproval.validated')
  return <footer className="review-artifact__footer">
    {passed ? <span className="review-artifact__check" title={t('mcpApproval.applyNote')}>
      <CheckCircle2 size={15} aria-hidden="true" />{t('mcpApproval.validated')}
    </span> : <span>{validation || t('mcpApproval.validationUnknown')}</span>}
    {controls ?? <span>{note || t('agent.confirmWillCommit')}</span>}
  </footer>
}

export function isDiffContent(content: string | undefined): boolean {
  if (content === undefined) return false
  return content.includes('@@ -') && content.includes('@@')
}

function splitDiff(content: string) {
  // A sealed Git diff can contain literal Markdown fences inside a directive.
  const source = content.match(/^```(?:diff)?\n([\s\S]*)\n```\s*$/)?.[1] ?? content
  return source.split(/(?=^diff --git )/m).map((part) => {
    const lines = part.replace(/\n$/, '').split('\n')
    const hunk = lines.findIndex(line => line.startsWith('@@'))
    const header = hunk > 0 ? lines.splice(0, hunk) : []
    const path = ['+++ ', '--- '].map(prefix =>
      header.find(line => line.startsWith(prefix))?.slice(4).split('\t')[0],
    ).find(value => value && value !== '/dev/null')
    return { header, lines, path: path?.replace(/^[ab]\//, '') }
  })
}

export function DiffBlock({
  content,
  title,
  validation,
  footerNote,
  controls,
}: {
  content: string
  title?: string | null
  validation?: string | null
  footerNote?: string | null
  controls?: React.ReactNode
}) {
  const files = splitDiff(content)
  return (
    <article className="review-artifact">
      <header className="review-artifact__header">
        <div>
          <span className="review-artifact__eyebrow">{t('agent.previewReady')}</span>
          {title && <code>{title}</code>}
        </div>
      </header>
      {files.map(({ header, lines, path }, fileIndex) => (
        <div className="diff-block" key={fileIndex}>
          {header.length > 0 && (
            <details className="diff-block__header" open={!path}>
              <summary>{path ?? t('diff.fileFallback')}</summary>
              <pre>{header.join('\n')}</pre>
            </details>
          )}
          <div className="diff-block__lines">
            {lines.map((line, index) => {
              const prefix = line[0]
              const kind = prefix === '+' ? 'add' : prefix === '-' ? 'remove' : prefix === ' ' ? 'ctx' : 'hunk'
              return (
                <div key={index} className={`diff-line diff-line--${kind}`}>
                  <span className="diff-line__pfx">{kind === 'add' || kind === 'remove' ? prefix : ''}</span>
                  <span className="diff-line__content">{kind === 'hunk' ? line : line.slice(1)}</span>
                </div>
              )
            })}
          </div>
        </div>
      ))}
      {(validation || footerNote || controls) && <ReviewFooter validation={validation} note={footerNote} controls={controls} />}
    </article>
  )
}

export function PlainPreviewBlock({
  content,
  summary,
  title,
  validation,
  footerNote,
  controls,
}: {
  content: string
  summary?: string | null
  title?: string | null
  validation?: string | null
  footerNote?: string | null
  controls?: React.ReactNode
}) {
  return (
    <article className="review-artifact">
      <header className="review-artifact__header">
        <div>
          <span className="review-artifact__eyebrow">{t('agent.previewReady')}</span>
          {title && <code>{title}</code>}
        </div>
      </header>
      <div className="review-artifact__summary">
        {summary && <MarkdownText content={summary} />}
        <pre className="code-block review-artifact__preview-code"><code>{content}</code></pre>
      </div>
      <ReviewFooter validation={validation} note={footerNote} controls={controls} />
    </article>
  )
}
