import { GuideChoices, GuideIndicator } from './GuideScope'
import type { LedgerGuide } from '../hooks/useLedgerGuide'
import { ChevronDown, Cloud, KeyRound, Settings2, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { changeModel, type ModelChoice, type ModelSettings } from '../api/models'
import { useModelMutation } from '../hooks/useModels'
import { t } from '../i18n'
import { Dialog } from './Dialog'
import { ModelDisclosure, sourceName } from './ModelDisclosure'

interface Props {
  guide?: LedgerGuide
  conversationId: string | null
  settings: ModelSettings | null
  error?: string
  busy: boolean
  attachments: boolean
  onRefresh: () => void
  onManage?: () => void
}

type Panel = { view: 'pick' } | { view: 'scope' | 'switch'; choice: ModelChoice }

function ModelDialog({ guide, panel, settings, conversationId, attachments, busy, onRefresh, onManage, onSwitch, onClose }:
  Props & { panel: Panel; settings: ModelSettings; onSwitch: (choice: ModelChoice) => void; onClose: () => void }) {
  const mutation = useModelMutation()
  const showGuide = panel.view === 'scope' && !!guide?.data && guide.data.state !== 'unsupported'
  const select = (choice: ModelChoice) => {
    if (!conversationId || busy || !choice.available) return
    void mutation.run(async signal => {
      await changeModel('switch', settings.csrf_token, {
        conversation_id: conversationId, id: choice.id, revision: settings.revision, confirm: true,
      }, signal)
    }, () => { onClose(); onRefresh() })
  }

  return <Dialog labelledBy="model-picker-title" busy={mutation.busy || guide?.saving} onClose={onClose}>
    <h2 id="model-picker-title">{panel.view === 'pick' ? t('model.conversation')
      : panel.view === 'switch' ? t('model.switchTitle') : t('model.turnScope')}</h2>
    {panel.view === 'pick' ? <>
      {conversationId
        ? settings.choices.map(item => <button key={item.id} type="button" className="model-option"
            data-model-action="switch" disabled={busy || !item.available || item.id === settings.selected?.id}
            onClick={() => onSwitch(item)}>
            <strong>{item.model} · {sourceName(item)}</strong>
            <span>{item.domain}</span>
          </button>)
        : <p>{t('model.defaultImpact')}</p>}
      {onManage && <button type="button" className="model-link" onClick={() => { onClose(); onManage() }}>
        <Settings2 size={16} />{t('model.settings')}
      </button>}
    </> : <>
      <strong>{panel.choice.model} · {sourceName(panel.choice)}</strong>
      <ModelDisclosure target={panel.choice} attachments={attachments} personal={panel.choice.source === 'personal'} />
      {showGuide && guide && <GuideChoices key={guide.data?.digest} guide={guide} busy={busy} onClose={onClose} />}
      {panel.view === 'switch' && <p>{t('model.switchImpact')}</p>}
    </>}
    {mutation.error && <p role="alert" className="model-error">{mutation.error}</p>}
    {!showGuide && <div className="ui-dialog__actions">
      <button type="button" className="workspace-button" disabled={mutation.busy || guide?.saving} onClick={onClose}>
        {panel.view === 'switch' ? t('conversation.cancel') : t('nav.close')}
      </button>
      {panel.view === 'switch' && <button type="button" className="workspace-button workspace-button--primary"
        data-model-action="confirm" disabled={busy || mutation.busy} onClick={() => select(panel.choice)}>
        {t('model.confirmSwitch')}
      </button>}
    </div>}
  </Dialog>
}

export function ModelControls(props: Props) {
  const { conversationId, settings, error, busy, onRefresh, onManage } = props
  const [panel, setPanel] = useState<Panel | null>(null)
  const current = conversationId ? settings?.selected : settings?.choices.find(item => item.id === settings.default_id)
  const Icon = current?.source === 'personal' ? KeyRound : Cloud
  return <div className="model-controls">
    {(settings?.publication_pending || error || (settings && !current?.available)) && <div role="alert" className="model-controls__warning">
      <span>{settings?.publication_pending ? t('model.publicationPending') : error || t('model.blocked')}</span>
      <button type="button" className="model-link" onClick={onRefresh} disabled={busy}>{t('model.refresh')}</button>
      {onManage && <button type="button" className="model-link" onClick={onManage}>{t('model.settings')}</button>}
    </div>}
    {settings ? <div className="model-card__row">
      <button className="model-picker" type="button" data-model-action="pick" disabled={busy}
        aria-haspopup="dialog" onClick={() => setPanel({ view: 'pick' })}>
        <Icon size={15} aria-hidden="true" />
        <span>{current ? current.model + ' · ' + sourceName(current) : t('model.pick')}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {current && <button type="button" className="model-link" data-model-action="scope"
        aria-haspopup="dialog" onClick={() => setPanel({ view: 'scope', choice: current })}>
        <ShieldCheck size={15} aria-hidden="true" /> {current.domain} · {t('model.turnScope')} <GuideIndicator guide={props.guide} />
      </button>}
    </div> : !error && <span role="status">{t('app.loading')}</span>}
    {panel && settings && <ModelDialog {...props} settings={settings} panel={panel}
      onSwitch={choice => setPanel({ view: 'switch', choice })} onClose={() => setPanel(null)} />}
  </div>
}
