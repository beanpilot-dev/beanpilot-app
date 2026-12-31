import { Check, Copy, Eye, EyeOff } from 'lucide-react'
import { useEffect, useState } from 'react'
import { t } from '../i18n'

export function CredentialField({ label, value, secret = false }: { label: string; value: string; secret?: boolean }) {
  const [notice, setNotice] = useState<'copied' | 'manual'>()
  const [revealed, setRevealed] = useState(false)
  const hidden = secret && !revealed
  useEffect(() => {
    setNotice(undefined)
    setRevealed(false)
  }, [value])

  return <div className="mcp-access__credential">
    <div>
      <span>{label}</span>
      {hidden ? <code aria-hidden="true">•••• •••• •••• ••••</code>
        : <code tabIndex={0} onFocus={event => {
          const range = event.currentTarget.ownerDocument.createRange()
          range.selectNodeContents(event.currentTarget)
          const selection = event.currentTarget.ownerDocument.defaultView?.getSelection()
          selection?.removeAllRanges()
          selection?.addRange(range)
        }}>{value}</code>}
    </div>
    {secret && <button type="button" className="icon-btn"
      aria-label={t(hidden ? 'mcpSetup.show' : 'mcpSetup.hide')}
      title={t(hidden ? 'mcpSetup.show' : 'mcpSetup.hide')} onClick={() => setRevealed(!revealed)}>
      {hidden ? <Eye size={17} aria-hidden="true" /> : <EyeOff size={17} aria-hidden="true" />}
    </button>}
    <button type="button" className="icon-btn" title={t('mcpSetup.copy')} aria-label={`${t('mcpSetup.copy')} · ${label}`}
      onClick={async event => {
        try {
          const clipboard = event.currentTarget.ownerDocument.defaultView?.navigator.clipboard
          if (!clipboard?.writeText) { setNotice('manual'); return }
          await clipboard.writeText(value)
          setNotice('copied')
        } catch { setNotice('manual') }
      }}>
      {notice === 'copied' ? <Check size={17} aria-hidden="true" /> : <Copy size={17} aria-hidden="true" />}
    </button>
    <small role="status" className={notice === 'manual' ? undefined : 'visually-hidden'}>
      {notice && t(notice === 'copied' ? 'mcpSetup.copied' : hidden ? 'mcpSetup.revealManual' : 'mcpSetup.manual')}
    </small>
  </div>
}
