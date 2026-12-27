import { CheckCircle2 } from 'lucide-react'
import { t } from '../../i18n'
import { MarkdownText } from './MarkdownText'

export function isDiffContent(content: string | undefined): boolean {
  if (content === undefined) return false
  return content.includes('@@ -') && content.includes('@@')
}

function splitDiff(content: string): { header: string[]; lines: string[] } {
  const fenced = content.match(/```(?:diff)?\n([\s\S]*?)```/)
  const source = fenced?.[1] ?? content
  const lines = source.trim().split('\n')
  const hunkIdx = lines.findIndex((line) => line.startsWith('@@'))
  if (hunkIdx > 0) {
    return { header: lines.slice(0, hunkIdx), lines: lines.slice(hunkIdx) }
  }
  return { header: [], lines }
}

export function DiffBlock({
  content,
  title,
  validation,
  footerNote,
}: {
  content: string
  title?: string | null
  validation?: string | null
  footerNote?: string | null
}) {
  const { header, lines } = splitDiff(content)
  const fileLabel = title ?? header.find((line) => line.startsWith('+++') || line.startsWith('---')) ?? header[0] ?? t('diff.fileFallback')

  return (
    <article className="review-artifact">
      <header className="review-artifact__header">
        <div>
          <span className="review-artifact__eyebrow">{t('agent.previewReady')}</span>
          <code>{fileLabel.replace(/^[+-]{3}\s*/, '')}</code>
        </div>
      </header>
      <div className="diff-block">
        {header.length > 0 && (
          <div className="diff-block__header">
            {header.map((line, index) => (
              <span key={`${line}-${index}`}>{line}</span>
            ))}
          </div>
        )}
        <div className="diff-block__lines">
          {lines.map((line, index) => {
            const prefix = line[0]
            if (prefix === '+') {
              return (
                <div key={`${line}-${index}`} className="diff-line diff-line--add">
                  <span className="diff-line__pfx">+</span>
                  <span className="diff-line__content">{line.slice(1)}</span>
                </div>
              )
            }
            if (prefix === '-') {
              return (
                <div key={`${line}-${index}`} className="diff-line diff-line--remove">
                  <span className="diff-line__pfx">-</span>
                  <span className="diff-line__content">{line.slice(1)}</span>
                </div>
              )
            }
            if (prefix === ' ') {
              return (
                <div key={`${line}-${index}`} className="diff-line diff-line--ctx">
                  <span className="diff-line__pfx"></span>
                  <span className="diff-line__content">{line.slice(1)}</span>
                </div>
              )
            }
            return (
              <div key={`${line}-${index}`} className="diff-line diff-line--hunk">
                <span className="diff-line__pfx"></span>
                <span className="diff-line__content">{line}</span>
              </div>
            )
          })}
        </div>
      </div>
      <footer className="review-artifact__footer">
        <span><CheckCircle2 size={15} />{validation || t('agent.beanCheckPassed')}</span>
        <span>{footerNote || t('agent.confirmWillCommit')}</span>
      </footer>
    </article>
  )
}

export function PlainPreviewBlock({
  content,
  summary,
  title,
  validation,
  footerNote,
}: {
  content: string
  summary?: string | null
  title?: string | null
  validation?: string | null
  footerNote?: string | null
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
      <footer className="review-artifact__footer">
        <span><CheckCircle2 size={15} />{validation || t('agent.beanCheckPassed')}</span>
        <span>{footerNote || t('agent.confirmWillCommit')}</span>
      </footer>
    </article>
  )
}
