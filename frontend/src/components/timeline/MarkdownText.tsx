import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

export function MarkdownText({ content }: { content: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        table({ children, ...props }) {
          return (
            <div className="md-table-scroll">
              <table className="md-table" {...props}>{children}</table>
            </div>
          )
        },
        pre({ children, ...props }) {
          return <pre className="code-block" {...props}>{children}</pre>
        },
        code({ className, children, ...props }) {
          return <code className={className} {...props}>{children}</code>
        },
      }}
    >
      {content}
    </ReactMarkdown>
  )
}

export function MessageText({ content }: { content: string }) {
  if (!content.trim()) return null
  return (
    <div className="tl-entry__text">
      <MarkdownText content={content} />
    </div>
  )
}
