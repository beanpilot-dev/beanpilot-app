import { BookOpen, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { publicApiBase } from '../api/http'
import { grantFor, type GuideMode } from '../api/guide'
import type { LedgerGuide } from '../hooks/useLedgerGuide'
import { t } from '../i18n'
import { Dialog } from './Dialog'

export function GuideChoices({ guide, busy, onClose }: { guide: LedgerGuide; busy: boolean; onClose: () => void }) {
  const { data, mode, saving } = guide
  const [picked, setPicked] = useState<GuideMode>(mode)
  if (!data || data.state === 'unsupported') return null
  const available = !!grantFor(data, 'session') && guide.compatible
  return <section className="guide-scope">
    <h3><BookOpen size={17} aria-hidden="true" />{t('guide.use')}</h3>
    {available ? <>
      <p><bdi>{typeof window !== 'undefined' && new URL(publicApiBase(), window.location.href).host}</bdi> · {t('guide.scopeHelp')} {t('guide.echo')}</p>
      <fieldset disabled={busy || saving} aria-label={t('guide.use')}>
        {(['off', 'session', 'always'] as const).map(item =>
          <label key={item}><input type="radio" name="guide-mode" value={item}
            checked={picked === item} onChange={() => setPicked(item)} />{t(`guide.${item}`)}</label>)}
      </fieldset>
    </> : <p>{t(data.state === 'absent' ? 'guide.empty' : 'guide.unavailable')}</p>}
    {data.remembered && <p>{t('guide.revokeHelp')}</p>}
    {guide.failed && <p role="alert" className="model-error">{t('guide.error')}</p>}
    <div className="ui-dialog__actions">
      <button className="workspace-button" type="button" disabled={saving} onClick={onClose}>{t('nav.close')}</button>
      {(available || data.remembered) && <button type="button" className="workspace-button workspace-button--primary"
        disabled={busy || saving || (available && picked === mode)}
        onClick={async () => { if (await guide.choose(available ? picked : 'off')) onClose() }}>
        {saving ? t('auth.pleaseWait') : t(available ? 'guide.confirm' : 'guide.revoke')}
      </button>}
    </div>
  </section>
}

export function GuideIndicator({ guide }: { guide?: LedgerGuide }) {
  if (!guide || guide.mode === 'off') return null
  return <span className="guide-badge"><BookOpen size={14} aria-hidden="true" />{t('guide.active')}</span>
}

export function BuiltinGuideControl({ guide, busy }: { guide: LedgerGuide; busy: boolean }) {
  const [open, setOpen] = useState(false)
  const { data } = guide
  if (!data || data.state === 'unsupported' || !data.model || !data.domain) return null
  return <div className="model-controls">
    <button className="model-link" type="button" onClick={() => setOpen(true)} aria-haspopup="dialog">
      <ShieldCheck size={15} aria-hidden="true" />{data.domain} · {t('model.turnScope')} <GuideIndicator guide={guide} />
    </button>
    {open && <Dialog labelledBy="guide-title" onClose={() => setOpen(false)} busy={guide.saving}>
      <h2 id="guide-title">{t('model.turnScope')}</h2>
      <strong>{data.model} · {data.domain}</strong>
      <p>{t('model.payload')} {t('model.title')}</p>
      <GuideChoices key={data.model_id} guide={guide} busy={busy} onClose={() => setOpen(false)} />
    </Dialog>}
  </div>
}
