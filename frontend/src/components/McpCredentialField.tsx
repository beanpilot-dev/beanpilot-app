import { useEffect, useState } from 'react'
import { t } from '../i18n'

export function CredentialField({ label, value }: { label: string; value: string }) {
  const [notice, setNotice] = useState('')
  useEffect(() => { setNotice('') }, [value])
  return <div className="mcp-access__credential"><span>{label}</span><div><code tabIndex={0} onFocus={event => { const range = event.currentTarget.ownerDocument.createRange(); range.selectNodeContents(event.currentTarget); const selection = event.currentTarget.ownerDocument.defaultView?.getSelection(); selection?.removeAllRanges(); selection?.addRange(range) }}>{value}</code>
    <button type="button" className="workspace-button" onClick={event => {
      const clipboard = event.currentTarget.ownerDocument.defaultView?.navigator.clipboard
      if (!clipboard?.writeText) { setNotice(t('mcpSetup.manual')); return }
      void clipboard.writeText(value).then(() => setNotice(t('mcpSetup.copied'))).catch(() => setNotice(t('mcpSetup.manual')))
    }}>{t('mcpSetup.copy')}</button></div><small role="status" aria-live="polite">{notice || '\u00a0'}</small></div>
}

