import ReactMarkdown, { type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'

type Element = NonNullable<ExtraProps['node']>
const currencies = new Set((Intl as { supportedValuesOf?: (key: 'currency') => string[] }).supportedValuesOf?.('currency'))

function elements(node: Element) {
  return node.children.filter((child): child is Element => child.type === 'element')
}

// Add visual comparisons only to an unambiguous single-currency GFM table.
// Keep the amount text verbatim. Numbers are used only for decorative widths.
function categoryTable(table: Element) {
  const [head, body] = elements(table)
  if (head?.tagName !== 'thead' || body?.tagName !== 'tbody') return null
  const cells = (row: Element) => elements(row).map(cell => {
    const [text] = cell.children
    return cell.children.length === 1 && text.type === 'text' ? text.value : ''
  })
  const [heading] = elements(head)
  if (!heading) return null
  const headers = cells(heading)
  if (headers.length !== 2 || !/^(?:分类|类别|支出分类|category|expense category)$/i.test(headers[0])
    || !/^(?:金额|支出金额|amount|spending)$/i.test(headers[1])) return null

  const rows = elements(body)
  if (rows.length < 2 || rows.length > 50) return null
  const entries = []
  let currency: string | undefined
  let max = 0
  for (const row of rows) {
    const [category, amount, extra] = cells(row)
    if (!category || extra !== undefined || /^(?:合计|总计|小计|total|subtotal|grand total)$/i.test(category)) return null
    const match = /^(\d{1,12}(?:\.\d{1,6})?) ([A-Z]{3})$/.exec(amount)
    if (!match || !currencies.has(match[2]) || (currency && currency !== match[2])) return null
    currency = match[2]
    const value = Number(match[1])
    max = Math.max(max, value)
    entries.push({ category, amount, value })
  }
  if (!max) return null
  return <table className="category-table">
    <thead><tr>{headers.map(text => <th key={text} scope="col">{text}</th>)}</tr></thead>
    <tbody>{entries.map(({ category, amount, value }, i) => <tr key={i}>
      <th scope="row">{category}</th>
      <td><div>
        <span aria-hidden="true"><span style={{ width: `${value / max * 100}%` }} /></span>
        <bdi>{amount}</bdi>
      </div></td>
    </tr>)}</tbody>
  </table>
}

export function MarkdownText({ content, compareCategories }: { content: string; compareCategories?: boolean }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        table({ node, children, ...props }) {
          const comparison = compareCategories && node && categoryTable(node)
          return comparison || (
            <div className="md-table-scroll">
              <table className="md-table" {...props}>{children}</table>
            </div>
          )
        },
        pre({ node: _, children, ...props }) {
          return <pre className="code-block" {...props}>{children}</pre>
        },
        code({ node: _, className, children, ...props }) {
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
      <MarkdownText content={content} compareCategories />
    </div>
  )
}
