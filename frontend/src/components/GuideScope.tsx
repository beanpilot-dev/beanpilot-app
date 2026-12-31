import { Cloud, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import type { LedgerGuide } from '../hooks/useLedgerGuide'
import { t } from '../i18n'
import { Dialog } from './Dialog'

export function BuiltinGuideControl({ guide }: { guide: LedgerGuide }) {
  const [open, setOpen] = useState(false)
  const { data } = guide
  if (!data || data.state === 'unsupported' || !data.model || !data.domain) return null
  return <div className="model-controls">
    <div className="model-controls__row">
      <div className="model-picker" title={data.model}>
        <Cloud size={15} aria-hidden="true" /><span>{data.model}</span>
      </div>
      <button className="model-link" type="button" onClick={() => setOpen(true)} aria-haspopup="dialog">
        <ShieldCheck size={15} aria-hidden="true" /><span>{data.domain} · {t('chat.scope')}</span>
      </button>
    </div>
    {open && <Dialog labelledBy="guide-title" onClose={() => setOpen(false)}>
      <h2 id="guide-title">{t('model.turnScope')}</h2>
      <strong>{data.model} · {data.domain}</strong>
      <p>{t('model.payload')} {t('model.title')}</p>
      <div className="ui-dialog__actions">
        <button type="button" className="workspace-button" onClick={() => setOpen(false)}>{t('nav.close')}</button>
      </div>
    </Dialog>}
  </div>
}
